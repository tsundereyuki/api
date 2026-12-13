import {
  LyricsProviderSkip,
  type LyricsAttribution,
  type LyricsLine,
  type LyricsProvider,
  type LyricsQuery,
  type LyricsSyllable,
} from "../../types/lyrics"
import { fetchWithTimeout, linesToLrc, linesToPlain } from "./utils"

/** Spicy Lyrics API v1 (https://developers.spicylyrics.org/docs). Needs a server secret key (sl_sk_...) in SPICYLYRICS_API_KEY. */
const SPICY_BASE = (process.env.SPICYLYRICS_API_URL || "https://api.spicylyrics.org").replace(/\/$/, "")

const SOURCE_NAMES: Record<string, string> = { spicy_lyrics: "Spicy Lyrics", apple_music: "Apple Music" }

function getKey(): string {
  return process.env.SPICYLYRICS_API_KEY || ""
}

async function spicyGet(path: string): Promise<{ status: number; body: any; code: string | null }> {
  const res = await fetchWithTimeout(`${SPICY_BASE}${path}`, {
    headers: { Authorization: `Bearer ${getKey()}`, Accept: "application/json" },
  })
  const json: any = await res.json().catch(() => null)
  const code = json?.Body?.error?.code ?? json?.Body?.code ?? json?.error?.code ?? json?.code ?? null
  if (res.status === 401 || res.status === 403) throw new Error(`Spicy Lyrics rejected the key (status ${res.status})`)
  if (res.status === 429) throw new Error("Spicy Lyrics rate limit reached")
  if (res.status >= 500) {
    const retry = res.headers.get("retry-after")
    throw new Error(`Spicy Lyrics is unavailable (status ${res.status}${retry ? `, retry after ${retry}s` : ""})`)
  }
  return { status: res.status, body: json?.Body ?? null, code: code ? String(code) : null }
}

/**
 * Search returns a match tier per result. Only "exact" is safe to take automatically, since
 * another version of a song has different timings; with no artist nothing can be exact, so
 * "likely" is accepted then.
 */
async function findTrack(query: LyricsQuery): Promise<any | null> {
  const params = new URLSearchParams({ title: query.songName, limit: "5" })
  if (query.artist) params.set("artist", query.artist)
  if (query.album) params.set("album", query.album)
  if (query.duration) params.set("duration", String(query.duration))
  const { status, body } = await spicyGet(`/v1/tracks/search?${params}`)
  if (status !== 200) throw new Error(`Spicy Lyrics search responded with status ${status}`)
  const top = body?.results?.[0]
  const trusted = query.artist ? ["exact"] : ["exact", "likely"]
  return top && trusted.includes(top.tier) ? top : null
}

const seconds = (t: unknown) => Math.round((Number(t) || 0) * 1000)

function toSyllables(list: unknown): LyricsSyllable[] {
  return (Array.isArray(list) ? list : []).map((s: any) => ({
    text: String(s?.Text ?? ""),
    startTime: seconds(s?.StartTime),
    endTime: seconds(s?.EndTime),
    isPartOfWord: Boolean(s?.IsPartOfWord),
  }))
}

function syllablesToText(syllables: LyricsSyllable[]): string {
  return syllables
    .map((s, i) => (i < syllables.length - 1 && !s.isPartOfWord ? `${s.text} ` : s.text))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
}

/** Converts a Spicy Lyrics lyrics body. StartTime and EndTime are in seconds. */
export function parseSpicyLyrics(data: any): { type: "syllable" | "line" | "static"; lines: LyricsLine[] } | null {
  if (!data || typeof data !== "object") return null
  const extras = (c: any) => (c?.OppositeAligned ? { oppositeAligned: true } : {})

  if (data.Type === "Static") {
    const lines = (data.Lines ?? []).map((l: any) => ({ startTime: null, endTime: null, text: String(l?.Text ?? "") }))
    return lines.length ? { type: "static", lines } : null
  }

  if (data.Type === "Line") {
    const lines: LyricsLine[] = (data.Content ?? [])
      .filter((c: any) => !c?.Type || c.Type === "Vocal")
      .map((c: any) => ({
        startTime: seconds(c.StartTime ?? c.Lead?.StartTime),
        endTime: (c.EndTime ?? c.Lead?.EndTime) !== undefined ? seconds(c.EndTime ?? c.Lead?.EndTime) : null,
        text: String(c.Text ?? c.Lead?.Text ?? ""),
        ...extras(c),
      }))
    return lines.length ? { type: "line", lines } : null
  }

  if (data.Type === "Syllable") {
    const lines: LyricsLine[] = (data.Content ?? []).map((c: any) => {
      const syllables = toSyllables(c?.Lead?.Syllables)
      const background = (c?.Background ?? []).flatMap((b: any) => toSyllables(b?.Syllables))
      return {
        startTime: c?.Lead?.StartTime !== undefined ? seconds(c.Lead.StartTime) : syllables[0]?.startTime ?? 0,
        endTime: c?.Lead?.EndTime !== undefined ? seconds(c.Lead.EndTime) : syllables[syllables.length - 1]?.endTime ?? null,
        text: syllablesToText(syllables),
        syllables,
        ...(background.length ? { background } : {}),
        ...extras(c),
      }
    })
    return lines.length ? { type: "syllable", lines } : null
  }

  return null
}

function contributor(p: any) {
  return p?.username ? { username: String(p.username), url: p.url ? String(p.url) : null } : undefined
}

/** Spicy Lyrics' terms require showing the source, plus uploader and maker for community syncs. */
export function spicyAttribution(body: any): LyricsAttribution {
  const source = String(body?.source ?? "unknown")
  const attribution: LyricsAttribution = {
    provider: SOURCE_NAMES[source] ?? "Unknown source",
    url: source === "spicy_lyrics" ? "https://spicylyrics.org" : null,
  }
  if (source === "spicy_lyrics") {
    const uploader = contributor(body?.UploadAttribution?.Uploader)
    const maker = contributor(body?.UploadAttribution?.Maker)
    if (uploader) attribution.uploader = uploader
    if (maker) attribution.maker = maker
  }
  return attribution
}

export const spicyLyricsProvider: LyricsProvider = async (query) => {
  if (!getKey()) throw new LyricsProviderSkip("SPICYLYRICS_API_KEY is not set")

  const found = query.spotifyId ? null : await findTrack(query)
  const id = query.spotifyId || found?.id
  if (!id) return null

  const { status, body, code } = await spicyGet(`/v1/lyrics/${encodeURIComponent(id)}`)
  if (status === 404) return null
  if (status === 400) throw new Error(`Spicy Lyrics rejected the request${code ? ` (${code})` : ""}`)
  if (status !== 200) throw new Error(`Spicy Lyrics responded with status ${status}`)

  const parsed = parseSpicyLyrics(body)
  if (!parsed) return null

  const spotifyId = String(body?.id ?? id)
  const synced = parsed.type !== "static"
  return {
    provider: "spicylyrics",
    track: {
      title: found?.title ?? query.songName,
      artist: Array.isArray(found?.artists) ? found.artists.join(", ") : query.artist ?? null,
      album: found?.album ?? query.album ?? null,
      duration: found?.duration ?? query.duration ?? null,
      spotifyId,
      isrc: body?.ids?.isrc ?? null,
    },
    type: parsed.type,
    synced,
    instrumental: false,
    lines: parsed.lines,
    lrc: synced ? linesToLrc(parsed.lines) : null,
    plain: linesToPlain(parsed.lines),
    source: `https://open.spotify.com/track/${spotifyId}`,
    attribution: spicyAttribution(body),
  }
}
