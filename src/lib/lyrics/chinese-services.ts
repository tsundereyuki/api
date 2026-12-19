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

// "作词 : Ayase", "词：Ayase", "合声编写：…", "Lyrics by：…" — credits all three services put at the top:
// a short label naming a role, then a colon.
const CREDIT_LABEL = /^\s*([^:：]{1,12}?)\s*[:：]/
const CREDIT_ROLE =
  /词|詞|曲|编|編|制作|製作|监|監|混|母带|母帶|声|聲|吉他|贝斯|貝斯|鼓|乐|樂|录|錄|出品|发行|發行|助理|工程|统筹|統籌|策划|企划|版权|版權|op\b|sp\b|lyric|compos|writ|arrang|produc|mix|master|record|engineer|vocal|guitar|bass|drum|string|piano|keyboard|program/i

function isCredit(text: string): boolean {
  const label = CREDIT_LABEL.exec(text)?.[1]
  return !!label && CREDIT_ROLE.test(label)
}

/**
 * Drops the credit lines and the "Title - Artist" line both services lead with, so the lyrics
 * start at the first sung line.
 */
export function stripCredits(lines: LyricsLine[], query: LyricsQuery): LyricsLine[] {
  // Credits only lead the lyrics: stop looking once a sung line has gone by, so a lyric with a colon stays.
  let sung = false
  const kept = lines.filter((l) => {
    if (!l.text.trim()) return false
    if (!sung && isCredit(l.text)) return false
    // The "Title - Artist" line may sit among the credits.
    if (!/ - /.test(l.text)) sung = true
    return true
  })
  const first = kept[0]
  if (first && / - /.test(first.text)) {
    const [a, b] = first.text.split(" - ", 2)
    const isArtist = (x?: string) => !query.artist || textMatches(x, query.artist) || artistIn(query.artist, x ?? "")
    // "Title - Artist" (NetEase, QQ Music) or "Artist - Title" (KuGou).
    if ((textMatches(a, query.songName) && isArtist(b)) || (textMatches(b, query.songName) && isArtist(a))) kept.shift()
  }
  // The last line now runs until whatever followed it; keep end times pointing at a kept line.
  return kept.map((l, i) => {
    const next = kept[i + 1]
    return l.syllables || !next || l.endTime === null ? l : { ...l, endTime: next.startTime }
  })
}
