import type { LyricsLine, LyricsQuery } from "../../types/lyrics"
import { normalizeText, textMatches } from "./utils"

/** Shared helpers for the NetEase Cloud Music and QQ Music providers. */

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

/** A search hit is only taken when its length is this close to the track's (seconds). */
export const LENGTH_SLACK = 4

export interface Candidate<Id> {
  id: Id
  title: string
  artists: string[]
  album: string | null
  /** Seconds. */
  duration: number | null
}

/**
 * Hits whose title and one credited artist match the query and whose length fits, best first:
 * an exact title before a variant ("- From THE FIRST TAKE", "(Live)"), then the closest length.
 */
export function pickCandidates<Id>(hits: Candidate<Id>[], query: LyricsQuery): Candidate<Id>[] {
  const want = normalizeText(query.songName)
  return hits
    .filter((h) => textMatches(h.title, query.songName))
    .filter((h) => !query.artist || h.artists.some((a) => textMatches(a, query.artist) || artistIn(query.artist!, a)))
    .filter((h) => !query.duration || !h.duration || Math.abs(h.duration - query.duration) <= LENGTH_SLACK)
    .map((h) => ({
      h,
      exact: normalizeText(h.title) === want ? 0 : 1,
      off: query.duration && h.duration ? Math.abs(h.duration - query.duration) : 0,
      album: textMatches(h.album, query.album) ? 0 : 1,
    }))
    .sort((a, b) => a.exact - b.exact || a.album - b.album || a.off - b.off)
    .map((x) => x.h)
}

/** "YOASOBI, Ikura" or "A feat. B" against one credited name. */
function artistIn(queryArtist: string, credited: string): boolean {
  return queryArtist
    .split(/\s*(?:,|&|、|\/|\bfeat\.?|\bft\.?|\bx\b)\s*/i)
    .some((part) => part && textMatches(part, credited))
}

// "作词 : Ayase", "词：Ayase", "Composer: …", "制作人: …" — credits both services put at the top.
const CREDIT = /^\s*(作?词|作?曲|编曲|編曲|制作人|製作人|监制|監製|混音|母带|和声|合声|吉他|贝斯|鼓|弦乐|录音|出品|发行|OP|SP|lyricist|lyrics|composer|composed by|written by|arranger|arranged by|producer|produced by|mix(ing)?|master(ing)?)\s*(by)?\s*[:：]/i

/**
 * Drops the credit lines and the "Title - Artist" line both services lead with, so the lyrics
 * start at the first sung line.
 */
export function stripCredits(lines: LyricsLine[], query: LyricsQuery): LyricsLine[] {
  const kept = lines.filter((l) => l.text.trim() && !CREDIT.test(l.text))
  const first = kept[0]
  if (first && / - /.test(first.text)) {
    const [title, artist] = first.text.split(" - ", 2)
    if (textMatches(title, query.songName) && (!query.artist || textMatches(artist, query.artist) || artistIn(query.artist, artist ?? ""))) {
      kept.shift()
    }
  }
  // The last line now runs until whatever followed it; keep end times pointing at a kept line.
  return kept.map((l, i) => {
    const next = kept[i + 1]
    return l.syllables || !next || l.endTime === null ? l : { ...l, endTime: next.startTime }
  })
}
