import type { LyricsProvider, LyricsQuery } from "../../types/lyrics"
import { parseLyricsfile } from "./lyricsfile"
import { fetchWithTimeout, textMatches } from "./utils"

const LRCRED_BASE = (process.env.LRCRED_API_URL || "https://lrc.red").replace(/\/$/, "")

/**
 * lrc.red asks clients to identify themselves in the User-Agent with a way to reach them
 * (LRC_RED_CONTACT_EMAIL), and to link back to lrc.red wherever its lyrics are shown.
 */
export function lrcRedUserAgent(): string {
  const email = process.env.LRC_RED_CONTACT_EMAIL?.trim()
  return email ? `yuki-api/1.0 (${email})` : "yuki-api/1.0"
}

function headers(): Record<string, string> {
  return { "User-Agent": lrcRedUserAgent(), Accept: "application/json, text/yaml" }
}

interface LrcRedHit {
  isrc: string
  title: string
  artist: string
  album?: string
  duration?: number
}

function score(hit: LrcRedHit, query: LyricsQuery): number {
  let s = 0
  if (textMatches(hit.album, query.album)) s += 1
  if (query.duration && hit.duration) {
    const diff = Math.abs(hit.duration - query.duration)
    s += diff <= 2 ? 3 : diff > 10 ? -3 : 0
  }
  return s
}

async function search(q: string): Promise<LrcRedHit[]> {
  const res = await fetchWithTimeout(`${LRCRED_BASE}/search.json?${new URLSearchParams({ q })}`, { headers: headers() })
  if (res.status === 429) throw new Error("lrc.red rate limit reached")
  if (!res.ok) throw new Error(`lrc.red search responded with status ${res.status}`)
  const data: any = await res.json()
  return Array.isArray(data?.hits) ? data.hits : []
}

export const lrcRedProvider: LyricsProvider = async (query) => {
  const matches = (hits: LrcRedHit[]) =>
    hits.filter(
      (h) => h?.isrc && textMatches(h.title, query.songName) && (!query.artist || textMatches(h.artist, query.artist)),
    )

  let candidates = matches(await search([query.songName, query.artist].filter(Boolean).join(" ")))
  // Free-text search can miss when the artist is written in another script; retry with the title alone.
  if (candidates.length === 0 && query.artist) candidates = matches(await search(query.songName))
  if (candidates.length === 0) return null

  const hit = candidates.reduce((best, h) => (score(h, query) > score(best, query) ? h : best))
  const id = encodeURIComponent(hit.isrc)
  const res = await fetchWithTimeout(`${LRCRED_BASE}/s/${id}.lyricsfile.yaml`, { headers: headers() })
  if (res.status === 404) return null
  if (res.status === 429) throw new Error("lrc.red rate limit reached")
  if (!res.ok) throw new Error(`lrc.red responded with status ${res.status}`)

  const parsed = parseLyricsfile(await res.text())
  if (!parsed.lines.length && !parsed.instrumental) return null

  const page = `${LRCRED_BASE}/s/${id}`
  return {
    provider: "lrcred",
    track: {
      title: parsed.metadata.title ?? hit.title,
      artist: parsed.metadata.artist ?? hit.artist ?? null,
      album: parsed.metadata.album ?? hit.album ?? null,
      duration: parsed.metadata.duration ?? hit.duration ?? null,
      isrc: hit.isrc,
      language: parsed.metadata.language,
    },
    type: parsed.type,
    synced: parsed.synced,
    instrumental: parsed.instrumental,
    lines: parsed.lines,
    lrc: parsed.lrc,
    plain: parsed.plain,
    source: page,
    attribution: { provider: "lrc.red", url: page },
  }
}
