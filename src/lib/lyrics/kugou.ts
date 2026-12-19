import { inflateSync } from "node:zlib"
import type { LyricsLine, LyricsProvider } from "../../types/lyrics"
import { BROWSER_UA, pickCandidates, stripCredits, type Candidate } from "./chinese-services"
import { parseYrc } from "./netease"
import { fetchWithTimeout, linesToLrc, linesToPlain, parseLrc } from "./utils"

/**
 * KuGou Music. No key.
 *   GET mobileservice.kugou.com/api/v3/search/song?keyword=   → data.info[] { hash, songname, singername, duration (s), album_name }
 *   GET krcs.kugou.com/search?ver=1&man=yes&client=mobi&hash=&duration= → candidates[] { id, accesskey }
 *   GET lyrics.kugou.com/download?ver=1&client=pc&id=&accesskey=&fmt=krc|lrc&charset=utf8 → content (base64)
 * KRC (word timed) is preferred; LRC is the fallback.
 */
const SEARCH_BASE = (process.env.KUGOU_SEARCH_URL || "https://mobileservice.kugou.com").replace(/\/$/, "")
const KRCS_BASE = (process.env.KUGOU_KRCS_URL || "https://krcs.kugou.com").replace(/\/$/, "")
const LYRICS_BASE = (process.env.KUGOU_LYRICS_URL || "https://lyrics.kugou.com").replace(/\/$/, "")
const MAX_TRIES = 3

// KRC files are "krc1" + zlib data XORed with this fixed key.
const KRC_KEY = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69]

async function getJson(url: string): Promise<any> {
  const res = await fetchWithTimeout(url, { headers: { "User-Agent": BROWSER_UA, Accept: "application/json" } })
  if (!res.ok) throw new Error(`KuGou responded with status ${res.status}`)
  return res.json()
}

/** Decrypts a base64 KRC download to its text. */
export function decodeKrc(base64: string): string {
  const bytes = Buffer.from(base64, "base64")
  if (bytes.subarray(0, 4).toString("latin1") !== "krc1") throw new Error("Not a KRC file")
  const data = Buffer.from(bytes.subarray(4).map((b, i) => b ^ KRC_KEY[i % KRC_KEY.length]!))
  return inflateSync(data).toString("utf8")
}

/**
 * "[27672,2784]<0,200,0>I've <200,144,0>been …": like NetEase's YRC, but each word's start is an
 * offset from its line's start, in angle brackets. Rewritten to YRC and parsed the same way.
 */
export function parseKrc(krc: string): LyricsLine[] {
  const yrc = krc
    .split(/\r?\n/)
    .map((row) => {
      const head = /^\[(\d+),(\d+)\]/.exec(row)
      if (!head) return ""
      const start = Number(head[1])
      return row.replace(/<(\d+),(\d+),(-?\d+)>/g, (_, o: string, d: string, x: string) => `(${start + Number(o)},${d},${x})`)
    })
    .join("\n")
  return parseYrc(yrc)
}

async function download(id: string, accesskey: string, fmt: "krc" | "lrc"): Promise<string | null> {
  const params = new URLSearchParams({ ver: "1", client: "pc", id, accesskey, fmt, charset: "utf8" })
  const data = await getJson(`${LYRICS_BASE}/download?${params}`)
  return data?.status === 200 && typeof data.content === "string" && data.content ? data.content : null
}

async function linesFor(hit: Candidate<string>, query: Parameters<LyricsProvider>[0]) {
  const params = new URLSearchParams({ ver: "1", man: "yes", client: "mobi", keyword: "", hash: hit.id })
  if (hit.duration) params.set("duration", String(Math.round(hit.duration * 1000)))
  const found = await getJson(`${KRCS_BASE}/search?${params}`)
  const best = (found?.candidates ?? []).find((c: any) => c?.id && c?.accesskey)
  if (!best) return null

  const krc = await download(String(best.id), best.accesskey, "krc").catch(() => null)
  if (krc) {
    try {
      const lines = stripCredits(parseKrc(decodeKrc(krc)), query)
      if (lines.length) return { lines, type: "syllable" as const }
    } catch {
      // A KRC that does not decode falls back to LRC.
    }
  }
  const lrc = await download(String(best.id), best.accesskey, "lrc")
  if (!lrc) return null
  const parsed = parseLrc(Buffer.from(lrc, "base64").toString("utf8"))
  const lines = parsed.synced ? stripCredits(parsed.lines, query) : []
  return lines.length ? { lines, type: "line" as const } : null
}

export const kugouProvider: LyricsProvider = async (query) => {
  if (!query.songName) return null
  const lead = query.artist?.split(/\s+(?:feat\.?|ft\.?)\s+/i)[0]
  const params = new URLSearchParams({
    format: "json",
    keyword: [query.songName, lead].filter(Boolean).join(" "),
    page: "1",
    pagesize: "10",
    showtype: "1",
  })
  // KuGou reads "+" literally, so spaces must be sent as %20.
  const search = await getJson(`${SEARCH_BASE}/api/v3/search/song?${params.toString().replace(/\+/g, "%20")}`)
  if (search?.status !== 1) throw new Error(`KuGou search answered status ${search?.status}`)
  const hits: Candidate<string>[] = (search?.data?.info ?? []).map((s: any) => ({
    id: s.hash,
    title: s.songname ?? "",
    // KuGou joins several singers with "、".
    artists: String(s.singername ?? "").split("、").map((a) => a.trim()).filter(Boolean),
    album: s.album_name || null,
    duration: s.duration || null,
  }))

  for (const hit of pickCandidates(hits.filter((h) => h.id), query).slice(0, MAX_TRIES)) {
    const found = await linesFor(hit, query)
    if (!found) continue
    const page = `https://www.kugou.com/song/#hash=${hit.id}`
    return {
      provider: "kugou",
      track: {
        title: hit.title,
        artist: hit.artists.join(", ") || null,
        album: hit.album,
        duration: hit.duration,
      },
      type: found.type,
      synced: true,
      instrumental: false,
      lines: found.lines,
      lrc: linesToLrc(found.lines),
      plain: linesToPlain(found.lines),
      source: page,
      attribution: { provider: "KuGou Music", url: page },
    }
  }
  return null
}
