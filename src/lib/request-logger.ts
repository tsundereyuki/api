import { Elysia } from "elysia"
import { createLogger, isSecretKey } from "./logger"

const log = createLogger("HTTP")
const started = new WeakMap<Request, number>()

/** Query string with secret-looking values (code, token, key…) replaced. */
export function safeQuery(url: URL): string {
  if (!url.search) return ""
  const parts: string[] = []
  for (const [k, v] of url.searchParams) {
    const value = isSecretKey(k) ? "[redacted]" : v.length > 200 ? `${v.slice(0, 200)}…` : v
    parts.push(`${k}=${value}`)
  }
  return parts.join("&")
}

function statusOf(response: unknown, setStatus: unknown): number {
  if (response instanceof Response) return response.status
  if (typeof setStatus === "number") return setStatus
  return 200
}

/**
 * Logs every request on completion: method, path, query (redacted), status and duration.
 * 5xx is logged as error, 4xx as warn, the rest as info. Range requests are noted.
 * No headers other than Range are logged.
 */
export const requestLogger = new Elysia({ name: "request-logger" })
  .onRequest(({ request }) => {
    started.set(request, performance.now())
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      log.debug("WebSocket upgrade", { path: new URL(request.url).pathname })
    }
  })
  .onAfterResponse("global", (ctx) => {
    const { request, set } = ctx
    const url = new URL(request.url)
    const start = started.get(request)
    const ms = start === undefined ? undefined : Math.round((performance.now() - start) * 10) / 10
    const response = (ctx as { responseValue?: unknown }).responseValue
    const status = statusOf(response, set.status)
    const fields: Record<string, unknown> = { status, ms }
    const query = safeQuery(url)
    if (query) fields.query = query
    const range = request.headers.get("range")
    if (range) fields.range = range
    const message = `${request.method} ${url.pathname}`
    if (status >= 500) log.error(message, fields)
    else if (status >= 400) log.warn(message, fields)
    else log.info(message, fields)
  })
  .onError("global", ({ request, error }) => {
    const url = new URL(request.url)
    // Elysia 2 puts the machine-readable code on the error itself ("not-found", "validation", ...).
    const code = (error as { code?: unknown } | null)?.code
    if (code === "not-found" || code === "validation") return
    log.error(`Unhandled error on ${request.method} ${url.pathname}`, {
      code,
      error: error instanceof Error ? error.message : String(error),
    })
    if (error instanceof Error && error.stack) console.error(error.stack)
  })
