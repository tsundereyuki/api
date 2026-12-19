import type { LyricsLine, LyricsProvider, LyricsQuery, LyricsSyllable } from "../../types/lyrics"
import { BROWSER_UA, pickCandidates, stripCredits, type Candidate } from "./chinese-services"
import { decryptQrc } from "./qrc-decrypt"
import { fetchWithTimeout, linesToLrc, linesToPlain, parseLrc } from "./utils"

/**
 * QQ Music (y.qq.com). No key; requests need a y.qq.com Referer.
 *   GET c.y.qq.com/soso/fcgi-bin/client_search_cp?w=&format=json&n=  → data.song.list[] { songmid, songname, interval (s), singer[], albumname }
 *   POST u.y.qq.com/cgi-bin/musicu.fcg  music.musichallSong.PlayLyricInfo.GetPlayLyricInfo { songID, qrc: 1 }
 *     → lyric: word-timed QRC, hex-encoded and encrypted (see qrc-decrypt.ts), when qrc is 1
 *   GET c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=&format=json&nobase64=1 → lyric (LRC)
 * QRC is preferred; LRC is the fallback.
 */
const QQ_BASE = (process.env.QQMUSIC_API_URL || "https://c.y.qq.com").replace(/\/$/, "")
const QQ_MUSICU_URL = process.env.QQMUSIC_MUSICU_URL || "https://u.y.qq.com/cgi-bin/musicu.fcg"
const MAX_TRIES = 3

async function get(path: string, params: Record<string, string>): Promise<any> {
  const res = await fetchWithTimeout(`${QQ_BASE}/${path}?${new URLSearchParams({ ...params, format: "json" })}`, {
    headers: { Referer: "https://y.qq.com/", "User-Agent": BROWSER_UA, Accept: "application/json" },
  })
  if (!res.ok) throw new Error(`QQ Music responded with status ${res.status}`)
  return res.json()
}

interface QqHit {
  mid: string
  songId: number | null
}

/**
 * QRC: an XML wrapper whose LyricContent attribute holds lines like
 * "[27672,2784]I've (27672,200)been (27872,144)tryna (28016,176)" — each word's absolute start and
 * length follow its text.
 */
export function parseQrc(qrc: string): LyricsLine[] {
  const attr = /LyricContent="([\s\S]*?)"\s*\/>/.exec(qrc)?.[1]
  const content = attr === undefined ? qrc : decodeEntities(attr)
  const lines: LyricsLine[] = []
  for (const row of content.split(/\r?\n/)) {
    const head = /^\[(\d+),(\d+)\]/.exec(row)
    if (!head) continue
    const start = Number(head[1])
    const syllables: LyricsSyllable[] = []
    let spaced = true
    let text = ""
    for (const m of row.slice(head[0].length).matchAll(/([\s\S]*?)\((\d+),(\d+)\)/g)) {
      const raw = m[1] ?? ""
      text += raw
      const word = raw.trim()
      if (!word) {
        if (raw) spaced = true
        continue
      }
      // A word that follows the last one without a space continues it.
      const prev = syllables[syllables.length - 1]
      if (prev && !spaced && !/^\s/.test(raw)) prev.isPartOfWord = true
      syllables.push({ text: word, startTime: Number(m[2]), endTime: Number(m[2]) + Number(m[3]), isPartOfWord: false })
      spaced = /\s$/.test(raw)
    }
    if (!syllables.length) continue
    lines.push({ startTime: start, endTime: start + Number(head[2]), text: text.replace(/\s+/g, " ").trim(), syllables })
  }
  return lines
}

async function qrcLines(songId: number, query: LyricsQuery): Promise<LyricsLine[]> {
  const res = await fetchWithTimeout(QQ_MUSICU_URL, {
    method: "POST",
    headers: { Referer: "https://y.qq.com/", "User-Agent": BROWSER_UA, "Content-Type": "application/json" },
    body: JSON.stringify({
      comm: { ct: "19", cv: "1859", uin: "0" },
      req: {
        module: "music.musichallSong.PlayLyricInfo",
        method: "GetPlayLyricInfo",
        param: { songID: songId, qrc: 1, crypt: 1, trans: 0, roma: 0 },
      },
    }),
  })
  if (!res.ok) return []
  const data: any = (await res.json())?.req
  if (data?.code !== 0 || data.data?.qrc !== 1 || typeof data.data.lyric !== "string" || !data.data.lyric) return []
  return stripCredits(parseQrc(decryptQrc(data.data.lyric)), query)
}

async function lrcLines(mid: string, query: LyricsQuery): Promise<LyricsLine[]> {
  const data = await get("lyric/fcgi-bin/fcg_query_lyric_new.fcg", { songmid: mid, nobase64: "1", g_tk: "5381" })
  if (data?.retcode !== 0 || typeof data.lyric !== "string") return []
  const parsed = parseLrc(decodeEntities(data.lyric))
  return parsed.synced ? stripCredits(parsed.lines, query) : []
}

export const qqMusicProvider: LyricsProvider = async (query) => {
  if (!query.songName) return null
  const lead = query.artist?.split(/\s+(?:feat\.?|ft\.?)\s+/i)[0]
  const search = await get("soso/fcgi-bin/client_search_cp", {
    w: [query.songName, lead].filter(Boolean).join(" "),
    p: "1",
    n: "10",
  })
  if (search?.code !== undefined && search.code !== 0) throw new Error(`QQ Music search answered code ${search.code}`)
  const hits: Candidate<QqHit>[] = (search?.data?.song?.list ?? []).map((s: any) => ({
    id: { mid: s.songmid, songId: typeof s.songid === "number" ? s.songid : null },
    title: s.songname ?? "",
    artists: (s.singer ?? []).map((a: any) => a?.name ?? "").filter(Boolean),
    album: s.albumname || null,
    duration: s.interval || null,
  }))

  for (const hit of pickCandidates(hits.filter((h) => h.id.mid), query).slice(0, MAX_TRIES)) {
    // A QRC that fails to fetch or decrypt falls back to LRC.
    let lines = hit.id.songId ? await qrcLines(hit.id.songId, query).catch(() => []) : []
    const type = lines.length ? "syllable" : "line"
    if (!lines.length) lines = await lrcLines(hit.id.mid, query)
    if (!lines.length) continue

    const page = `https://y.qq.com/n/ryqq/songDetail/${hit.id.mid}`
    return {
      provider: "qqmusic",
      track: {
        title: hit.title,
        artist: hit.artists.join(", ") || null,
        album: hit.album,
        duration: hit.duration,
      },
      type,
      synced: true,
      instrumental: false,
      lines,
      lrc: linesToLrc(lines),
      plain: linesToPlain(lines),
      source: page,
      attribution: { provider: "QQ Music", url: page },
    }
  }
  return null
}

/** QQ Music escapes some characters in LRC as HTML entities (&apos; &#32; …). */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    const k = e.toLowerCase()
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16))
    if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)))
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[k] ?? m
  })
}
