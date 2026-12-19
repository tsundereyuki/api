import type { LyricsLine, LyricsProvider, LyricsSyllable } from "../../types/lyrics"
import { BROWSER_UA, pickCandidates, stripCredits, type Candidate } from "./chinese-services"
import { fetchWithTimeout, linesToLrc, linesToPlain, parseLrc } from "./utils"

/**
 * NetEase Cloud Music (music.163.com). No key.
 *   GET /api/search/get?s=&type=1&limit=   → result.songs[] { id, name, duration (ms), artists[], album }
 *   GET /api/song/lyric/v1?id=&lv=1&yv=1   → yrc.lyric (word timed), lrc.lyric (line timed)
 * YRC is preferred; LRC is the fallback.
 */
const NETEASE_BASE = (process.env.NETEASE_API_URL || "https://music.163.com/api").replace(/\/$/, "")
const MAX_TRIES = 3

async function get(path: string, params: Record<string, string>): Promise<any> {
  const res = await fetchWithTimeout(`${NETEASE_BASE}/${path}?${new URLSearchParams(params)}`, {
    headers: { Referer: "https://music.163.com", "User-Agent": BROWSER_UA, Accept: "application/json" },
  })
  if (!res.ok) throw new Error(`NetEase responded with status ${res.status}`)
  const body: any = await res.json()
  if (body?.code !== 200) throw new Error(`NetEase answered code ${body?.code}`)
  return body
}

/**
 * "[43060,3600](43060,120,0)To (43180,330,0)seize …": a line's start and length in ms, then each
 * piece's start and length before its text. Lines that are JSON ({"t":0,"c":[…]}) are credits.
 */
export function parseYrc(yrc: string): LyricsLine[] {
  const lines: LyricsLine[] = []
  for (const row of yrc.split(/\r?\n/)) {
    const head = /^\[(\d+),(\d+)\]/.exec(row)
    if (!head) continue
    const start = Number(head[1])
    const end = start + Number(head[2])
    const pieces = [...row.slice(head[0].length).matchAll(/\((\d+),(\d+),-?\d+\)([^(]*)/g)]
    const syllables: LyricsSyllable[] = []
    let spaced = true
    for (const p of pieces) {
      const raw = p[3] ?? ""
      const text = raw.trim()
      if (!text) {
        spaced = true
        continue
      }
      // A piece that follows the last one without a space continues its word.
      const prev = syllables[syllables.length - 1]
      if (prev && !spaced && !/^\s/.test(raw)) prev.isPartOfWord = true
      syllables.push({ text, startTime: Number(p[1]), endTime: Number(p[1]) + Number(p[2]), isPartOfWord: false })
      spaced = /\s$/.test(raw)
    }
    if (!syllables.length) continue
    const text = pieces.map((p) => p[3] ?? "").join("").replace(/\s+/g, " ").trim()
    lines.push({ startTime: start, endTime: end, text, syllables })
  }
  return lines
}

export const neteaseProvider: LyricsProvider = async (query) => {
  if (!query.songName) return null
  const lead = query.artist?.split(/\s+(?:feat\.?|ft\.?)\s+/i)[0]
  const search = await get("search/get", { s: [query.songName, lead].filter(Boolean).join(" "), type: "1", limit: "10" })
  const hits: Candidate<number>[] = (search?.result?.songs ?? []).map((s: any) => ({
    id: s.id,
    title: s.name ?? "",
    artists: (s.artists ?? []).map((a: any) => a?.name ?? "").filter(Boolean),
    album: s.album?.name ?? null,
    duration: s.duration ? s.duration / 1000 : null,
  }))

  for (const hit of pickCandidates(hits, query).slice(0, MAX_TRIES)) {
    const data = await get("song/lyric/v1", { id: String(hit.id), lv: "1", yv: "1", tv: "-1" })
    const instrumental = data?.pureMusic === true || data?.nolyric === true
    let lines: LyricsLine[] = []
    let type: "syllable" | "line" = "line"
    if (typeof data?.yrc?.lyric === "string") {
      lines = stripCredits(parseYrc(data.yrc.lyric), query)
      if (lines.length) type = "syllable"
    }
    if (!lines.length && typeof data?.lrc?.lyric === "string") {
      const parsed = parseLrc(data.lrc.lyric)
      if (parsed.synced) lines = stripCredits(parsed.lines, query)
    }
    if (!lines.length && !instrumental) continue

    const page = `https://music.163.com/#/song?id=${hit.id}`
    return {
      provider: "netease",
      track: {
        title: hit.title,
        artist: hit.artists.join(", ") || null,
        album: hit.album,
        duration: hit.duration,
      },
      type: lines.length ? type : "static",
      synced: lines.length > 0,
      instrumental: instrumental && !lines.length,
      lines,
      lrc: linesToLrc(lines),
      plain: linesToPlain(lines),
      source: page,
      attribution: { provider: "NetEase Cloud Music", url: page },
    }
  }
  return null
}
