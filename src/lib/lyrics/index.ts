import {
  LYRICS_PICK_MODES,
  LYRICS_PROVIDER_ORDER,
  type LyricsPickMode,
  type LyricsSyncType,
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

function cacheKey(query: LyricsQuery, providers: LyricsProviderName[], pick: LyricsPickMode): string {
  return JSON.stringify([
    normalizeText(query.songName),
    normalizeText(query.artist),
    normalizeText(query.album),
    query.duration ? Math.round(query.duration) : null,
    query.spotifyId ?? null,
    providers,
    pick,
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

/** Default pick mode: LYRICS_PICK ("best" or "first") when set, else "best". */
export function getDefaultPick(): LyricsPickMode {
  const configured = process.env.LYRICS_PICK?.trim().toLowerCase()
  return LYRICS_PICK_MODES.includes(configured as LyricsPickMode) ? (configured as LyricsPickMode) : "best"
}

type Found = Omit<LyricsResult, "script">

/** Higher is better: word-timed, then line-timed, then unsynced text, then an instrumental marker. */
const SYNC_RANK: Record<LyricsSyncType, number> = { syllable: 3, line: 2, static: 1 }
function rank(found: Found): number {
  if (!found.lines.length) return 0
  return SYNC_RANK[found.type] ?? 0
}

async function ask(name: LyricsProviderName, query: LyricsQuery): Promise<{ attempt: LyricsAttempt; found: Found | null }> {
  try {
    const found = await lyricsProviders[name](query)
    if (found) return { attempt: { provider: name, status: "found", type: found.type }, found }
    return { attempt: { provider: name, status: "not_found" }, found: null }
  } catch (err: any) {
    if (err instanceof LyricsProviderSkip) return { attempt: { provider: name, status: "skipped", message: err.message }, found: null }
    return { attempt: { provider: name, status: "error", message: err?.message || String(err) }, found: null }
  }
}

/**
 * Finds lyrics with the given providers. With pick "best" (the default), custom files still win
 * outright when they have the song; otherwise every other provider is asked at once and the best
 * timed lyrics are returned. With pick "first", providers are tried in order and the first wins.
 */
export async function searchLyrics(
  query: LyricsQuery,
  providers: LyricsProviderName[] = getDefaultProviders(),
  options: { skipCache?: boolean; pick?: LyricsPickMode } = {},
): Promise<LyricsSearchOutcome> {
  const pick = options.pick ?? getDefaultPick()
  const key = cacheKey(query, providers, pick)
  if (!options.skipCache) {
    const hit = cache.get(key)
    if (hit && hit.expiresAt > Date.now()) return { ...hit.value, cached: true }
  }

  const attempts: LyricsAttempt[] = []
  let chosen: Found | null = null

  if (pick === "first") {
    for (const name of providers) {
      const { attempt, found } = await ask(name, query)
      attempts.push(attempt)
      if (found) {
        attempt.selected = true
        chosen = found
        break
      }
    }
  } else {
    // Your own files are the answer when they have the song; the online providers are not asked.
    let rest = providers
    if (providers.includes("custom")) {
      const { attempt, found } = await ask("custom", query)
      if (found) {
        attempt.selected = true
        chosen = found
      }
      attempts.push(attempt)
      rest = providers.filter((p) => p !== "custom")
    }
    if (!chosen) {
      const answers = await Promise.all(rest.map((name) => ask(name, query)))
      let best = -1
      let bestRank = -1
      answers.forEach(({ found }, i) => {
        if (found && rank(found) > bestRank) {
          best = i
          bestRank = rank(found)
        }
      })
      if (best >= 0) {
        answers[best]!.attempt.selected = true
        chosen = answers[best]!.found
      }
      // Attempts keep the provider order, custom first.
      const order = (name: LyricsProviderName) => providers.indexOf(name)
      attempts.push(...answers.map((a) => a.attempt))
      attempts.sort((a, b) => order(a.provider) - order(b.provider))
    }
  }

  const result: LyricsResult | null = chosen
    ? { ...chosen, lines: withTimestamps(chosen.lines), script: detectScript(chosen.plain || chosen.track.title) }
    : null

  // Do not cache a miss caused only by provider errors; a retry may succeed.
  const onlyErrors = !result && attempts.some((a) => a.status === "error")
  if (!onlyErrors) {
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string)
    cache.set(key, { value: { result, attempts }, expiresAt: Date.now() + (result ? CACHE_TTL_MS : MISS_TTL_MS) })
  }

  return { result, attempts, cached: false }
}
