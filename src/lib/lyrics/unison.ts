import type { LyricsProvider, LyricsQuery } from "../../types/lyrics"
import { parseTtml } from "./ttml"
import { fetchWithTimeout, linesToLrc, linesToPlain, parseLrc, textMatches } from "./utils"

/**
 * Unison (https://unison.boidu.dev), the community lyrics store behind Better Lyrics.
 * Reads need no key. GET /lyrics?song=&artist=[&album=][&duration=] answers with the best
 * scored entry, whose format is "ttml", "lrc" or "plain". TTML (word timed, with duets and
 * background vocals) is preferred; LRC is taken when no TTML is found; plain text is ignored.
 */
const UNISON_BASE = (process.env.UNISON_API_URL || "https://unison.boidu.dev").replace(/\/$/, "")
const LENGTH_SLACK = 4

async function lookup(query: LyricsQuery, narrow: boolean): Promise<any | null> {
  const params = new URLSearchParams({ song: query.songName, artist: query.artist ?? "" })
  if (narrow && query.album) params.set("album", query.album)
  if (narrow && query.duration) params.set("duration", String(Math.round(query.duration)))
  const res = await fetchWithTimeout(`${UNISON_BASE}/lyrics?${params}`, {
    headers: { Accept: "application/json", "User-Agent": "yuki-api/1.0" },
  })
  if (res.status === 404) return null
  if (res.status === 429) throw new Error("Unison rate limit reached")
  if (!res.ok) throw new Error(`Unison responded with status ${res.status}`)
  const body: any = await res.json()
  const data = body?.success ? body.data : null
  if (!data || data.hidden || typeof data.lyrics !== "string") return null
  if (data.format !== "ttml" && data.format !== "lrc") return null
  if (!textMatches(data.song, query.songName)) return null
  const length = Number(data.duration)
  if (query.duration && length > 0 && Math.abs(length - query.duration) > LENGTH_SLACK) return null
  return data
}

export const unisonProvider: LyricsProvider = async (query) => {
  if (!query.songName || !query.artist) return null

  // Narrowed by album and length first; an album written differently can hide a match, so retry without.
  const first = await lookup(query, true)
  let data = first
  if (!data || data.format !== "ttml") {
    const loose = query.album || query.duration ? await lookup(query, false) : null
    if (loose && (!data || loose.format === "ttml")) data = loose
  }
  if (!data) return null

  let lines
  let type: "syllable" | "line" | "static"
  let language: string | null = data.language ?? null
  if (data.format === "ttml") {
    const parsed = parseTtml(data.lyrics)
    lines = parsed.lines
    type = parsed.wordTimed ? "syllable" : "line"
    language ??= parsed.language
  } else {
    const parsed = parseLrc(data.lyrics)
    lines = parsed.lines
    type = parsed.synced ? "line" : "static"
  }
  if (!lines.length) return null
  const synced = type !== "static"

  return {
    provider: "unison",
    track: {
      title: data.song ?? query.songName,
      artist: data.artist ?? query.artist ?? null,
      album: data.album ?? query.album ?? null,
      duration: Number(data.duration) > 0 ? Number(data.duration) : (query.duration ?? null),
      language,
    },
    type,
    synced,
    instrumental: false,
    lines,
    lrc: synced ? linesToLrc(lines) : null,
    plain: linesToPlain(lines),
    source: UNISON_BASE,
    attribution: {
      provider: "Unison",
      url: UNISON_BASE,
      ...(data.submitter?.displayName ? { maker: { username: data.submitter.displayName, url: null } } : {}),
    },
  }
}
