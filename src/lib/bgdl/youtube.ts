/**
 * YouTube Data API v3. Every request goes through one client that:
 *   - caches responses (successes and empty results, with different lifetimes)
 *   - shares one request between identical concurrent searches
 *   - runs requests one at a time, at least YOUTUBE_MIN_INTERVAL_MS apart
 *   - retries HTTP 429 / rateLimitExceeded with exponential backoff and jitter,
 *     honouring Retry-After, at most YOUTUBE_MAX_RETRIES times
 *   - waits for the next minute on a per-minute quota (e.g. "Search queries per minute"),
 *     which Google also reports as quotaExceeded
 *   - stops all requests until the daily reset (midnight Pacific) on the daily quota,
 *     and for a cool-down after rate-limit retries run out
 * The key is sent in the X-Goog-Api-Key header, so it never appears in URLs, errors or logs.
 */
import { readFile } from "node:fs/promises"
import { createLogger } from "../logger"
import { detectScript } from "../lyrics/utils"
import { normalizeForMatch, type Video } from "./match"

/** YouTube relevanceLanguage for the query's script, so Thai or Japanese titles rank native uploads first. */
export function relevanceLanguage(query: string): string | null {
  const script = detectScript(query)
  return ({ thai: "th", japanese: "ja", korean: "ko", chinese: "zh-Hans" } as Record<string, string>)[script] ?? null
}

const log = createLogger("YouTube")
const API_BASE = "https://www.googleapis.com/youtube/v3"

export class YouTubeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "YouTubeError"
  }
}

/** Requests are blocked: daily quota used up, or rate limited after all retries. */
export class YouTubeQuotaError extends YouTubeError {
  constructor(
    message: string,
    public readonly kind: "quota" | "rate_limit",
    public readonly until: number,
  ) {
    super(message)
    this.name = "YouTubeQuotaError"
  }
}

export interface YouTubeClientOptions {
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
  apiKey?: () => string
  minIntervalMs?: number
  maxRetries?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  rateLimitCooldownMs?: number
  cacheTtlMs?: number
  negativeCacheTtlMs?: number
}

const envNumber = (name: string, fallback: number) => {
  const n = Number(process.env[name])
  return process.env[name] && Number.isFinite(n) && n >= 0 ? n : fallback
}

/** Next midnight in America/Los_Angeles, when the YouTube Data API quota resets. */
export function nextQuotaReset(now: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(now))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0) % 24
  const elapsed = ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000
  return now - elapsed + 24 * 3600 * 1000 + 60_000 // one minute of slack
}

function retryAfterMs(header: string | null, now: number): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(header)
  return Number.isNaN(date) ? null : Math.max(0, date - now)
}

interface CacheEntry {
  expires: number
  value: any
}

export class YouTubeClient {
  private readonly fetchFn: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly random: () => number
  private readonly key: () => string
  private readonly opts: Required<Omit<YouTubeClientOptions, "fetch" | "sleep" | "now" | "random" | "apiKey">>
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<any>>()
  private queue: Promise<void> = Promise.resolve()
  private lastRequestAt = 0
  private blocked: { kind: "quota" | "rate_limit"; until: number; reason: string } | null = null
  /** Only searches are blocked: "Search queries per day" is a separate, much smaller quota. */
  private searchBlocked: { until: number; reason: string } | null = null
  /** HTTP requests actually sent (retries included), cache hits and misses. */
  readonly stats = { requests: 0, cacheHits: 0, cacheMisses: 0, retries: 0 }

  constructor(options: YouTubeClientOptions = {}) {
    this.fetchFn = options.fetch ?? fetch
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.key = options.apiKey ?? (() => process.env.YOUTUBE_API_KEY || "")
    this.opts = {
      minIntervalMs: options.minIntervalMs ?? envNumber("YOUTUBE_MIN_INTERVAL_MS", 1000),
      maxRetries: options.maxRetries ?? envNumber("YOUTUBE_MAX_RETRIES", 3),
      baseBackoffMs: options.baseBackoffMs ?? 2000,
      maxBackoffMs: options.maxBackoffMs ?? 60_000,
      rateLimitCooldownMs: options.rateLimitCooldownMs ?? 10 * 60_000,
      cacheTtlMs: options.cacheTtlMs ?? envNumber("YOUTUBE_CACHE_TTL_HOURS", 24) * 3600_000,
      negativeCacheTtlMs: options.negativeCacheTtlMs ?? envNumber("YOUTUBE_NEGATIVE_CACHE_TTL_HOURS", 6) * 3600_000,
    }
  }

  /**
   * When requests are blocked by quota or rate limiting: the reason and until when.
   * scope "search" also reports the search-only daily quota.
   */
  blockedUntil(scope: "all" | "search" = "all"): { kind: "quota" | "rate_limit"; until: number } | null {
    if (this.blocked && this.blocked.until <= this.now()) this.blocked = null
    if (this.searchBlocked && this.searchBlocked.until <= this.now()) this.searchBlocked = null
    if (this.blocked) return { kind: this.blocked.kind, until: this.blocked.until }
    if (scope === "search" && this.searchBlocked) return { kind: "quota", until: this.searchBlocked.until }
    return null
  }

  clearCache(): void {
    this.cache.clear()
  }

  private assertNotBlocked(endpoint: string): void {
    const b = this.blockedUntil(endpoint === "search" ? "search" : "all")
    if (b) {
      const when = new Date(b.until).toISOString()
      throw new YouTubeQuotaError(
        b.kind === "quota" ? `YouTube daily quota exhausted; requests paused until ${when}` : `YouTube rate limited; requests paused until ${when}`,
        b.kind,
        b.until,
      )
    }
  }

  /** Cached, de-duplicated, throttled GET. `cacheKey` identifies equivalent requests. */
  async get(endpoint: string, params: Record<string, string>, cacheKey: string, isEmpty: (data: any) => boolean = () => false): Promise<any> {
    const hit = this.cache.get(cacheKey)
    if (hit && hit.expires > this.now()) {
      this.stats.cacheHits++
      log.info("YouTube cache hit", { key: cacheKey, requests: this.stats.requests })
      return hit.value
    }
    const pending = this.inFlight.get(cacheKey)
    if (pending) {
      this.stats.cacheHits++
      log.info("YouTube request shared with an identical one in flight", { key: cacheKey })
      return pending
    }
    this.stats.cacheMisses++
    log.debug("YouTube cache miss", { key: cacheKey })
    const promise = this.enqueue(() => this.request(endpoint, params)).then((data) => {
      const ttl = isEmpty(data) ? this.opts.negativeCacheTtlMs : this.opts.cacheTtlMs
      this.cache.set(cacheKey, { expires: this.now() + ttl, value: data })
      return data
    })
    this.inFlight.set(cacheKey, promise)
    try {
      return await promise
    } finally {
      this.inFlight.delete(cacheKey)
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async request(endpoint: string, params: Record<string, string>): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      this.assertNotBlocked(endpoint)
      const key = this.key()
      if (!key) throw new YouTubeError("Set YOUTUBE_API_KEY in .env")
      const wait = this.lastRequestAt + this.opts.minIntervalMs - this.now()
      if (wait > 0) await this.sleep(wait)
      this.lastRequestAt = this.now()
      this.stats.requests++

      let res: Response
      try {
        res = await this.fetchFn(`${API_BASE}/${endpoint}?${new URLSearchParams(params)}`, {
          headers: { "X-Goog-Api-Key": key, Accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        })
      } catch (err: any) {
        throw new YouTubeError(`YouTube request failed: ${err?.name || "network error"}`)
      }
      log.debug("YouTube API request", { endpoint, status: res.status, attempt, requests: this.stats.requests })
      if (res.ok) return res.json()

      let reason = ""
      let message = ""
      try {
        const error = (await res.json())?.error
        reason = error?.errors?.[0]?.reason || ""
        message = String(error?.message || error?.errors?.[0]?.message || "")
      } catch {}
      // "Search queries per minute" and "Queries per minute" also come back as
      // quotaExceeded; only a daily limit should pause requests until the reset.
      const perMinute = reason === "quotaExceeded" && /per\s+minute/i.test(message)
      if (!perMinute && (reason === "quotaExceeded" || reason === "dailyLimitExceeded")) {
        const until = nextQuotaReset(this.now())
        if (endpoint === "search" && /search\s+queries/i.test(message)) {
          // Only the search quota (100 a day by default) is used up: other requests still work.
          this.searchBlocked = { until, reason }
          log.error("YouTube daily search quota exhausted; no more searches until the reset", { until: new Date(until).toISOString() })
          throw new YouTubeQuotaError(`YouTube daily search quota exhausted (${reason})`, "quota", until)
        }
        this.blocked = { kind: "quota", until, reason }
        log.error("YouTube daily quota exhausted; no more requests until the reset", { until: new Date(until).toISOString(), requests: this.stats.requests })
        throw new YouTubeQuotaError(`YouTube daily quota exhausted (${reason})`, "quota", until)
      }
      const rateLimited = perMinute || res.status === 429 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded"
      if (!rateLimited) throw new YouTubeError(`YouTube ${endpoint} failed (HTTP ${res.status}${reason ? `, ${reason}` : ""})`)

      if (attempt >= this.opts.maxRetries) {
        const until = this.now() + this.opts.rateLimitCooldownMs
        this.blocked = { kind: "rate_limit", until, reason: reason || "HTTP 429" }
        log.error("YouTube still rate limited after retries; pausing requests", { retries: attempt, until: new Date(until).toISOString() })
        throw new YouTubeQuotaError(`YouTube rate limited (HTTP ${res.status}${reason ? `, ${reason}` : ""}) after ${attempt} retries`, "rate_limit", until)
      }
      const backoff = Math.min(this.opts.maxBackoffMs, this.opts.baseBackoffMs * 2 ** attempt)
      const retryAfter = retryAfterMs(res.headers.get("retry-after"), this.now())
      const delay = perMinute
        ? (retryAfter ?? 60_000 - (this.now() % 60_000)) + 1000 * this.random() // the minute window resets
        : Math.min(this.opts.maxBackoffMs, retryAfter ?? backoff * (0.5 + this.random()))
      this.stats.retries++
      log.warn(perMinute ? "YouTube per-minute quota used up; retrying next minute" : "YouTube rate limited; retrying", { status: res.status, reason, attempt: attempt + 1, maxRetries: this.opts.maxRetries, delayMs: Math.round(delay) })
      await this.sleep(delay)
    }
  }

  async search(query: string, channelId: string | null, maxResults = 25): Promise<Video[]> {
    const params: Record<string, string> = { part: "snippet", type: "video", q: query, maxResults: String(maxResults), safeSearch: "none" }
    if (channelId) params.channelId = channelId
    const language = relevanceLanguage(query)
    if (language) params.relevanceLanguage = language
    // The response does not depend on the MV type, so 2DMV and 3DMV share identical queries.
    const cacheKey = `search|${normalizeForMatch(query)}|${channelId ?? "any"}|${maxResults}`
    log.info("YouTube search", { q: query, channel: channelId ?? "any" })
    const data = await this.get("search", params, cacheKey, (d) => !d?.items?.length)
    const videos: Video[] = []
    for (const item of data?.items ?? []) {
      const id = item?.id?.videoId
      if (!id) continue
      videos.push({ id, title: item.snippet?.title ?? "", channelId: item.snippet?.channelId ?? "", channelTitle: item.snippet?.channelTitle ?? "" })
    }
    log.info("YouTube search results", { q: query, count: videos.length, apiRequests: this.stats.requests, cacheHits: this.stats.cacheHits })
    return videos
  }

  /**
   * One page (up to 50) of a channel's uploads, newest first: playlistItems costs 1 unit from
   * "Queries per day" instead of 100 and no search quota. Not cached here (see uploads.ts).
   */
  async uploadsPage(channelId: string, pageToken?: string): Promise<{ videos: Video[]; next: string | null; total: number | null }> {
    if (!/^UC[\w-]{22}$/.test(channelId)) throw new YouTubeError(`not a channel id: ${channelId}`)
    const params: Record<string, string> = { part: "snippet", playlistId: `UU${channelId.slice(2)}`, maxResults: "50" }
    if (pageToken) params.pageToken = pageToken
    const data = await this.enqueue(() => this.request("playlistItems", params))
    const videos: Video[] = []
    for (const item of data?.items ?? []) {
      const sn = item?.snippet
      const id = sn?.resourceId?.videoId
      const title = sn?.title
      // Removed videos stay in the playlist as "Private video" / "Deleted video" without an owner.
      if (typeof id !== "string" || typeof title !== "string" || !sn?.videoOwnerChannelId) continue
      videos.push({ id, title, channelId: sn.videoOwnerChannelId, channelTitle: sn.videoOwnerChannelTitle ?? sn.channelTitle ?? "" })
    }
    return { videos, next: typeof data?.nextPageToken === "string" ? data.nextPageToken : null, total: data?.pageInfo?.totalResults ?? null }
  }

  async channelIdForHandle(handle: string): Promise<string | null> {
    const data = await this.get("channels", { part: "id", forHandle: handle }, `channel|${handle.toLowerCase()}`)
    return data?.items?.[0]?.id ?? null
  }
}

/** The process-wide client, so the cache and limits are shared by every caller. */
export const youtube = new YouTubeClient()

export async function searchYouTube(query: string, channelId: string | null, maxResults = 25): Promise<Video[]> {
  return youtube.search(query, channelId, maxResults)
}

/**
 * Channel IDs trusted for Project SEKAI MVs: entries of the config file ("id", or "handle"
 * resolved through the API) plus PJSK_OFFICIAL_CHANNEL_IDS.
 */
export async function loadOfficialChannels(file: string, resolveHandles = true): Promise<string[]> {
  const ids = new Set((process.env.PJSK_OFFICIAL_CHANNEL_IDS || "").split(",").map((s) => s.trim()).filter(Boolean))
  let config: any = {}
  try {
    config = JSON.parse(await readFile(file, "utf8"))
  } catch (err: any) {
    if (err?.code === "ENOENT") log.warn("Official channel list not found")
    else throw new YouTubeError(`official_channels.json is not valid JSON: ${err?.message}`)
  }
  for (const entry of Array.isArray(config.pjsk) ? config.pjsk : []) {
    if (entry?.id) ids.add(String(entry.id).trim())
    else if (entry?.handle && resolveHandles) {
      try {
        const id = await youtube.channelIdForHandle(String(entry.handle))
        if (id) ids.add(id)
        else log.warn("Channel handle does not exist", { handle: entry.handle })
      } catch (err: any) {
        log.warn("Could not resolve channel handle", { handle: entry.handle, error: err?.message })
      }
    }
  }
  log.debug("Official Project SEKAI channels", { ids: [...ids].sort() })
  return [...ids].sort()
}
