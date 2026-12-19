import type { LyricsProvider } from "../../types/lyrics"
import { BROWSER_UA, pickCandidates, stripCredits, type Candidate } from "./chinese-services"
import { fetchWithTimeout, linesToLrc, linesToPlain, parseLrc } from "./utils"

/**
 * QQ Music (y.qq.com). No key; requests need a y.qq.com Referer.
 *   GET c.y.qq.com/soso/fcgi-bin/client_search_cp?w=&format=json&n=  → data.song.list[] { songmid, songname, interval (s), singer[], albumname }
 *   GET c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=&format=json&nobase64=1 → lyric (LRC)
 * QQ Music's word-timed QRC is only served encrypted, so this provider gives line-timed LRC.
 */
const QQ_BASE = (process.env.QQMUSIC_API_URL || "https://c.y.qq.com").replace(/\/$/, "")
const MAX_TRIES = 3

async function get(path: string, params: Record<string, string>): Promise<any> {
  const res = await fetchWithTimeout(`${QQ_BASE}/${path}?${new URLSearchParams({ ...params, format: "json" })}`, {
    headers: { Referer: "https://y.qq.com/", "User-Agent": BROWSER_UA, Accept: "application/json" },
  })
  if (!res.ok) throw new Error(`QQ Music responded with status ${res.status}`)
  return res.json()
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
  const hits: Candidate<string>[] = (search?.data?.song?.list ?? []).map((s: any) => ({
    id: s.songmid,
    title: s.songname ?? "",
    artists: (s.singer ?? []).map((a: any) => a?.name ?? "").filter(Boolean),
    album: s.albumname || null,
    duration: s.interval || null,
  }))

  for (const hit of pickCandidates(hits.filter((h) => h.id), query).slice(0, MAX_TRIES)) {
    const data = await get("lyric/fcgi-bin/fcg_query_lyric_new.fcg", { songmid: hit.id, nobase64: "1", g_tk: "5381" })
    if (data?.retcode !== 0 || typeof data.lyric !== "string") continue
    const parsed = parseLrc(decodeEntities(data.lyric))
    if (!parsed.synced) continue
    const lines = stripCredits(parsed.lines, query)
    if (!lines.length) continue

    const page = `https://y.qq.com/n/ryqq/songDetail/${hit.id}`
    return {
      provider: "qqmusic",
      track: {
        title: hit.title,
        artist: hit.artists.join(", ") || null,
        album: hit.album,
        duration: hit.duration,
      },
      type: "line",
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
