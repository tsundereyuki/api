import {
  LYRICS_PROVIDER_ORDER,
  LyricsProviderSkip,
  type LyricsAttempt,
  type LyricsLine,
  type LyricsProvider,
  type LyricsProviderName,
  type LyricsQuery,
  type LyricsResult,
} from "../../types/lyrics"
import { customProvider } from "./custom"
import { lrclibProvider } from "./lrclib"
import { lrcRedProvider } from "./lrcred"
import { musixmatchProvider } from "./musixmatch"
import { spicyLyricsProvider } from "./spicylyrics"
import { unisonProvider } from "./unison"
import { neteaseProvider } from "./netease"
import { qqMusicProvider } from "./qqmusic"
import { kugouProvider } from "./kugou"
import { detectScript, formatLrcTimestamp, normalizeText } from "./utils"

export const lyricsProviders: Record<LyricsProviderName, LyricsProvider> = {
  unison: unisonProvider,
  lrclib: lrclibProvider,
  lrcred: lrcRedProvider,
  spicylyrics: spicyLyricsProvider,
  musixmatch: musixmatchProvider,
  custom: customProvider,
  netease: neteaseProvider,
  qqmusic: qqMusicProvider,
  kugou: kugouProvider,
}

/** Adds the LRC time tag ("[mm:ss.xx]") to each line, placed before the text. */
export function withTimestamps(lines: LyricsLine[]): LyricsLine[] {
  return lines.map(({ startTime, endTime, text, ...rest }) => ({
    startTime,
    endTime,
    timestamp: startTime === null ? null : `[${formatLrcTimestamp(startTime)}]`,
    text,
    ...rest,
  }))
}

export interface LyricsSearchOutcome {
  result: LyricsResult | null
  attempts: LyricsAttempt[]
  cached: boolean
}

const CACHE_TTL_MS = 60 * 60 * 1000
const MISS_TTL_MS = 5 * 60 * 1000
const MAX_CACHE_ENTRIES = 500
const cache = new Map<string, { value: Omit<LyricsSearchOutcome, "cached">; expiresAt: number }>()

export function clearLyricsCache(): void {
  cache.clear()
}

function cacheKey(query: LyricsQuery, providers: LyricsProviderName[]): string {
  return JSON.stringify([
    normalizeText(query.songName),
    normalizeText(query.artist),
    normalizeText(query.album),
    query.duration ? Math.round(query.duration) : null,
    query.spotifyId ?? null,
    providers,
  ])
}

/** Default search order: LYRICS_PROVIDERS (comma-separated) when set, else LYRICS_PROVIDER_ORDER. */
export function getDefaultProviders(): LyricsProviderName[] {
  const configured = (process.env.LYRICS_PROVIDERS ?? "")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p): p is LyricsProviderName => LYRICS_PROVIDER_ORDER.includes(p as LyricsProviderName))
  return configured.length ? [...new Set(configured)] : LYRICS_PROVIDER_ORDER
}

/** Tries each provider in order and returns the first lyrics found. */
export async function searchLyrics(
  query: LyricsQuery,
  providers: LyricsProviderName[] = getDefaultProviders(),
  options: { skipCache?: boolean } = {},
): Promise<LyricsSearchOutcome> {
  const key = cacheKey(query, providers)
  if (!options.skipCache) {
    const hit = cache.get(key)
    if (hit && hit.expiresAt > Date.now()) return { ...hit.value, cached: true }
  }

  const attempts: LyricsAttempt[] = []
  let result: LyricsResult | null = null

  for (const name of providers) {
    try {
      const found = await lyricsProviders[name](query)
      if (found) {
        result = { ...found, lines: withTimestamps(found.lines), script: detectScript(found.plain || found.track.title) }
        attempts.push({ provider: name, status: "found" })
        break
      }
      attempts.push({ provider: name, status: "not_found" })
    } catch (err: any) {
      if (err instanceof LyricsProviderSkip) attempts.push({ provider: name, status: "skipped", message: err.message })
      else attempts.push({ provider: name, status: "error", message: err?.message || String(err) })
    }
  }

  // Do not cache a miss caused only by provider errors; a retry may succeed.
  const onlyErrors = !result && attempts.some((a) => a.status === "error")
  if (!onlyErrors) {
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string)
    cache.set(key, { value: { result, attempts }, expiresAt: Date.now() + (result ? CACHE_TTL_MS : MISS_TTL_MS) })
  }

  return { result, attempts, cached: false }
}
