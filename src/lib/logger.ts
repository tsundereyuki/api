/**
 * Small console logger with timestamps and levels, readable in Docker output.
 *
 *   LOG_LEVEL=debug|info|warn|error   minimum level (default info)
 *   VERBOSE_LOGGING=true              shorthand for LOG_LEVEL=debug
 *
 * Errors and warnings are always printed unless LOG_LEVEL raises the floor past them.
 * Values whose key looks secret (token, secret, key, password, authorization, code…)
 * are redacted before printing.
 */

export type LogLevel = "debug" | "info" | "warn" | "error"

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|apikey|^key$|authorization|auth|cookie|session|^code$|signature|^sig$|credential)/i

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key)
}

function configuredLevel(): LogLevel {
  const verbose = (process.env.VERBOSE_LOGGING || "").trim().toLowerCase()
  if (["1", "true", "yes", "on"].includes(verbose)) return "debug"
  const raw = (process.env.LOG_LEVEL || "").trim().toLowerCase()
  return raw in LEVELS ? (raw as LogLevel) : "info"
}

export function isLevelEnabled(level: LogLevel): boolean {
  return LEVELS[level] >= LEVELS[configuredLevel()]
}

const MAX_VALUE_LENGTH = 300

function formatValue(value: unknown): string {
  let text: string
  if (value instanceof Error) text = value.message
  else if (typeof value === "string") text = value
  else {
    try {
      text = JSON.stringify(value) ?? String(value)
    } catch {
      text = String(value)
    }
  }
  if (text.length > MAX_VALUE_LENGTH) text = `${text.slice(0, MAX_VALUE_LENGTH)}…(${text.length} chars)`
  return /[\s"=]/.test(text) || text === "" ? JSON.stringify(text) : text
}

/** Copies a record, replacing values whose key looks secret with "[redacted]". */
export function redact(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields)) out[k] = isSecretKey(k) ? "[redacted]" : v
  return out
}

function write(level: LogLevel, scope: string, message: string, fields?: Record<string, unknown>): void {
  if (!isLevelEnabled(level)) return
  let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`
  if (fields) {
    for (const [k, v] of Object.entries(redact(fields))) {
      if (v === undefined) continue
      line += ` ${k}=${formatValue(v)}`
    }
  }
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.log(line)
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

export function createLogger(scope: string): Logger {
  return {
    debug: (m, f) => write("debug", scope, m, f),
    info: (m, f) => write("info", scope, m, f),
    warn: (m, f) => write("warn", scope, m, f),
    error: (m, f) => write("error", scope, m, f),
  }
}
