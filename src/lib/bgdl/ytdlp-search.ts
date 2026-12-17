/**
 * YouTube search through yt-dlp ("ytsearch"), which uses no YouTube Data API quota. Used for
 * normal songs, so the 100 "Search queries per day" are left for when yt-dlp fails.
 *
 * yt-dlp reads YouTube's own search page, so it can break when YouTube changes it, until
 * yt-dlp is updated; the API search is the backup. Results are cached for a day per query.
 */
import { spawn } from "node:child_process"
import { createLogger } from "../logger"
import { normalizeForMatch, type Video } from "./match"

const log = createLogger("YtDlpSearch")
const CACHE_TTL_MS = 24 * 3600_000
const TIMEOUT_MS = 60_000

export class YtDlpSearchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "YtDlpSearchError"
  }
}

/** Videos from `yt-dlp --flat-playlist --dump-single-json "ytsearchN:…"` output. */
export function parseYtDlpSearch(json: unknown): Video[] {
  const entries = (json as any)?.entries
  if (!Array.isArray(entries)) throw new YtDlpSearchError("yt-dlp returned no search results list")
  const out: Video[] = []
  for (const e of entries) {
    if (typeof e?.id !== "string" || typeof e?.title !== "string") continue
    // Live streams and upcoming premieres are never a usable background.
    if (e.live_status === "is_live" || e.live_status === "is_upcoming") continue
    out.push({
      id: e.id,
      title: e.title,
      channelId: typeof e.channel_id === "string" ? e.channel_id : "",
      channelTitle: String(e.channel ?? e.uploader ?? ""),
      verified: e.channel_is_verified === true,
    })
  }
  return out
}

export type RunFn = (args: string[]) => Promise<string>

function runYtDlp(args: string[]): Promise<string> {
  const bin = process.env.YT_DLP_PATH || "yt-dlp"
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new YtDlpSearchError(`yt-dlp search timed out after ${TIMEOUT_MS / 1000}s`))
    }, TIMEOUT_MS)
    child.stdout.on("data", (c: Buffer) => (out += c.toString()))
    child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)))
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(new YtDlpSearchError(e.code === "ENOENT" ? "yt-dlp not found (set YT_DLP_PATH or install yt-dlp)" : e.message))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new YtDlpSearchError(`yt-dlp search exited with code ${code}: ${err.trim().split("\n").pop() ?? ""}`))
    })
  })
}

export class YtDlpSearch {
  private readonly cache = new Map<string, { expires: number; videos: Video[] }>()

  constructor(
    private readonly run: RunFn = runYtDlp,
    private readonly now: () => number = Date.now,
  ) {}

  async search(query: string, maxResults = 20): Promise<Video[]> {
    const key = `${normalizeForMatch(query)}|${maxResults}`
    const hit = this.cache.get(key)
    if (hit && hit.expires > this.now()) return hit.videos
    log.info("yt-dlp search", { q: query })
    const raw = await this.run(["--flat-playlist", "--dump-single-json", "--no-warnings", "--ignore-config", "--", `ytsearch${maxResults}:${query}`])
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      throw new YtDlpSearchError("yt-dlp search output is not JSON")
    }
    const videos = parseYtDlpSearch(json)
    this.cache.set(key, { expires: this.now() + CACHE_TTL_MS, videos })
    return videos
  }
}

export const ytdlpSearch = new YtDlpSearch()
