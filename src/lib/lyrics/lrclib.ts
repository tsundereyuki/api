import type { LyricsProvider, LyricsQuery } from "../../types/lyrics"
import type { LyricsScript } from "../../types/lyrics"
import { parseLyricsfile } from "./lyricsfile"
import { detectScript, fetchWithTimeout, linesToPlain, parseLrc, textMatches, USER_AGENT } from "./utils"

const LRCLIB_BASE = process.env.LRCLIB_API_URL || "https://lrclib.net/api"

interface LrclibRecord {
  id: number
  trackName: string
  artistName: string
  albumName: string | null
  duration: number | null
  instrumental: boolean
  plainLyrics: string | null
  syncedLyrics: string | null
  /** Lyricsfile YAML; has word timing when hasWordSync is true. */
  lyricsfile?: string | null
  hasWordSync?: boolean
}

const ATTRIBUTION = { provider: "LRCLIB", url: "https://lrclib.net" }

async function lrclibGet(path: string, params: Record<string, string | undefined>): Promise<any> {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v)
  const res = await fetchWithTimeout(`${LRCLIB_BASE}${path}?${qs.toString()}`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`LRCLIB responded with status ${res.status}`)
  return res.json()
}

const CJK = new Set<LyricsScript>(["japanese", "chinese"])

/** Non-Latin scripts used in the title or artist, e.g. "japanese" for 米津玄師. */
function queryScripts(query: LyricsQuery): LyricsScript[] {
  return [query.songName, query.artist ?? ""]
    .filter(Boolean)
    .map(detectScript)
    .filter((sc) => sc !== "latin")
}

function scriptsCompatible(a: LyricsScript, b: LyricsScript): boolean {
  return a === b || (CJK.has(a) && CJK.has(b))
}

/**
 * False when the synced and plain lyrics are in different scripts, e.g. a Thai
 * song whose synced lyrics were uploaded from its Japanese version.
 */
export function lyricsConsistent(record: Pick<LrclibRecord, "plainLyrics" | "syncedLyrics">): boolean {
  if (!record.syncedLyrics || !record.plainLyrics) return true
  const synced = detectScript(record.syncedLyrics.replace(/\[[^\]]*\]/g, ""))
  const plain = detectScript(record.plainLyrics)
  return scriptsCompatible(synced, plain)
}

function score(record: LrclibRecord, query: LyricsQuery): number {
  let s = 0
  if (!lyricsConsistent(record)) s -= 8
  // An instrumental/karaoke upload of a vocal track is a different recording.
  const variant = /instrumental|karaoke|off ?vocal|inst\.?\)/i
  if (variant.test(record.trackName) && !variant.test(query.songName)) s -= 3
  const expected = queryScripts(query)
  const lyrics = record.syncedLyrics || record.plainLyrics
  if (expected.length && lyrics) {
    // Penalize, e.g., a translated or romanized upload of a Japanese song.
    const actual = detectScript(lyrics.replace(/\[[^\]]*\]/g, ""))
    s += expected.some((e) => scriptsCompatible(e, actual)) ? 2 : -3
  }
  if (textMatches(record.trackName, query.songName)) s += 4
  if (query.artist && textMatches(record.artistName, query.artist)) s += 4
  if (query.album && textMatches(record.albumName, query.album)) s += 1
  if (query.duration && record.duration) {
    const diff = Math.abs(record.duration - query.duration)
    if (diff <= 2) s += 3
    else if (diff > 10) s -= 3
  }
  if (record.syncedLyrics) s += 2
  else if (record.plainLyrics) s += 1
  if (record.hasWordSync) s += 1
  return s
}

function pickBest(records: LrclibRecord[], query: LyricsQuery): LrclibRecord | null {
  const usable = records.filter(
    (r) => (r.syncedLyrics || r.plainLyrics || r.instrumental) && textMatches(r.trackName, query.songName),
  )
  const candidates = query.artist ? usable.filter((r) => textMatches(r.artistName, query.artist)) : usable
  if (candidates.length === 0) return null
  return candidates.reduce((best, r) => (score(r, query) > score(best, query) ? r : best))
}

export const lrclibProvider: LyricsProvider = async (query) => {
  const [exact, structured] = await Promise.all([
    query.artist
      ? (lrclibGet("/get", {
          track_name: query.songName,
          artist_name: query.artist,
          album_name: query.album,
          duration: query.duration ? String(Math.round(query.duration)) : undefined,
        }) as Promise<LrclibRecord | null>)
      : Promise.resolve(null),
    lrclibGet("/search", { track_name: query.songName, artist_name: query.artist }) as Promise<LrclibRecord[] | null>,
  ])

  // The exact match is not always the best upload (it may be unsynced or translated), so rank it with the rest.
  let record = pickBest([...(exact && !Array.isArray(exact) ? [exact] : []), ...(Array.isArray(structured) ? structured : [])], query)

  if (!record) {
    const free: LrclibRecord[] =
      [await lrclibGet("/search", { q: [query.songName, query.artist].filter(Boolean).join(" ") })].flat().filter(Boolean)
    record = pickBest(free, query)
  }

  if (!record) return null
  // Synced lyrics that contradict the plain ones are not trusted; keep the plain text.
  if (!lyricsConsistent(record)) record = { ...record, syncedLyrics: null, lyricsfile: null, hasWordSync: false }

  const track = {
    title: record.trackName,
    artist: record.artistName || null,
    album: record.albumName || null,
    duration: record.duration ?? null,
  }
  const source = `https://lrclib.net/api/get/${record.id}`
  const common = { provider: "lrclib" as const, track, source, attribution: ATTRIBUTION }

  if (record.instrumental && !record.syncedLyrics && !record.plainLyrics) {
    return { ...common, type: "static", synced: false, instrumental: true, lines: [], lrc: null, plain: "" }
  }

  if (record.hasWordSync && record.lyricsfile) {
    try {
      const parsed = parseLyricsfile(record.lyricsfile)
      if (parsed.type === "syllable") {
        return {
          ...common,
          track: { ...track, language: parsed.metadata.language },
          type: "syllable",
          synced: true,
          instrumental: false,
          lines: parsed.lines,
          lrc: record.syncedLyrics?.trim() || parsed.lrc,
          plain: record.plainLyrics?.trim() || parsed.plain,
        }
      }
    } catch {
      // Fall back to the LRC fields below.
    }
  }

  if (record.syncedLyrics) {
    const parsed = parseLrc(record.syncedLyrics)
    if (parsed.synced) {
      return {
        ...common,
        type: "line",
        synced: true,
        instrumental: false,
        lines: parsed.lines,
        lrc: record.syncedLyrics.trim(),
        plain: record.plainLyrics?.trim() || linesToPlain(parsed.lines),
      }
    }
  }

  const plain = (record.plainLyrics ?? "").trim()
  return {
    ...common,
    type: "static",
    synced: false,
    instrumental: false,
    lines: plain.split(/\r?\n/).map((text) => ({ startTime: null, endTime: null, text })),
    lrc: null,
    plain,
  }
}
