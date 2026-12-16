/**
 * Project SEKAI detection, title cleaning, and YouTube result matching.
 *
 * Selection never trusts YouTube's ranking alone: a result is only usable when its title
 * contains one of the requested song's titles, and Project SEKAI MVs must also come from
 * an allow-listed official channel.
 */

export const PJSK_UNITS: Record<string, string[]> = {
  "Leo/need": ["leo/need", "leoneed"],
  "MORE MORE JUMP!": ["more more jump!", "more more jump", "モアモアジャンプ"],
  "Vivid BAD SQUAD": ["vivid bad squad", "ビビッドバッドスクワッド"],
  "ワンダーランズ×ショウタイム": ["ワンダーランズ×ショウタイム", "wonderlands×showtime", "wonderlands x showtime", "wonderlandsxshowtime"],
  "25時、ナイトコードで。": ["25時、ナイトコードで。", "25時ナイトコードで", "25-ji, nightcord de.", "25ji nightcord de", "nightcord at 25:00"],
}

/** Unit characters. Virtual singers alone do not mark a song as Project SEKAI. */
export const PJSK_CHARACTERS: Record<string, string> = {
  "Hoshino Ichika": "星乃一歌", "Tenma Saki": "天馬咲希", "Mochizuki Honami": "望月穂波",
  "Hinomori Shiho": "日野森志歩", "Hanasato Minori": "花里みのり", "Kiritani Haruka": "桐谷遥",
  "Momoi Airi": "桃井愛莉", "Hinomori Shizuku": "日野森雫", "Azusawa Kohane": "小豆沢こはね",
  "Shiraishi An": "白石杏", "Shinonome Akito": "東雲彰人", "Aoyagi Toya": "青柳冬弥",
  "Tenma Tsukasa": "天馬司", "Otori Emu": "鳳えむ", "Kusanagi Nene": "草薙寧々",
  "Kamishiro Rui": "神代類", "Yoisaki Kanade": "宵崎奏", "Asahina Mafuyu": "朝比奈まふゆ",
  "Shinonome Ena": "東雲絵名", "Akiyama Mizuki": "暁山瑞希",
}

const OPEN = "\\(\\[（［【"
const CLOSE = "\\)\\]）］】"
const FEAT_GROUP = new RegExp(`\\s*[${OPEN}]\\s*(?:feat\\.?|ft\\.?|featuring|with|cv[.:：]?)\\s+([^${CLOSE}]*)[${CLOSE}]`, "giu")
const FEAT_TAIL = /\s+[-–—]?\s*(?:feat\.?|ft\.?|featuring)\s+(.+)$/iu
const VERSION_GROUP = new RegExp(`\\s*[${OPEN}][^${CLOSE}]*(?:ver\\.?|version|game\\s*size|sekai)[^${CLOSE}]*[${CLOSE}]`, "giu")
const VERSION_TAIL = /\s+[-–—]\s*[^-–—]*(?:ver\.?|version)\s*$/iu
const CREDIT_SPLIT = /\s*(?:&|,|、|＆|\band\b|×)\s*/u

const MARK_2D = /2\s*d\s*mv|2d\s*music\s*video/i
const MARK_3D = /3\s*d\s*mv|3d\s*music\s*video/i
/** Uploads that are never a usable background, matched as whole words in the normalized title. */
const REJECT_WORDS = [
  "short", "shorts", "live", "ライブ", "trailer", "teaser", "preview", "告知", "予告", "cm", "game size", "inst",
  "instrumental", "off vocal", "cover", "歌ってみた", "踊ってみた", "karaoke", "reaction", "nightcore", "sped up",
  "slowed", "8d", "remix", "medley",
]
const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/u
const TOPIC_SUFFIX = /\s*-\s*topic$/i

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

/** NFKC, lower-cased, punctuation turned into single spaces. */
export function normalizeForMatch(text: string): string {
  return decodeEntities(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .split(/\s+/u)
    .filter(Boolean)
    .join(" ")
}

const squash = (s: string) => s.split(/\s+/u).filter(Boolean).join(" ")

/** Removes feature credits: "Song (feat. Hoshino Ichika & Tenma Saki)" -> "Song". */
export function cleanTitle(title: string): string {
  return squash(title.replace(FEAT_GROUP, "").replace(FEAT_TAIL, "")) || title.trim()
}

export function stripVersion(title: string): string {
  return squash(title.replace(VERSION_GROUP, "").replace(VERSION_TAIL, "")) || title.trim()
}

export function featureCredits(title: string): string[] {
  const names: string[] = []
  for (const m of title.matchAll(FEAT_GROUP)) names.push(...m[1]!.split(CREDIT_SPLIT))
  const tail = FEAT_TAIL.exec(title)
  if (tail) names.push(...tail[1]!.split(CREDIT_SPLIT))
  return names.map((n) => n.trim()).filter(Boolean)
}

function contains(haystack: string, needle: string): boolean {
  if (!needle) return false
  if (CJK.test(needle)) return haystack.replace(/ /g, "").includes(needle.replace(/ /g, ""))
  return ` ${haystack} `.includes(` ${needle} `)
}

export interface PjskInfo {
  isPjsk: boolean
  units: string[]
  characters: string[]
}

/** A song is Project SEKAI when a unit, or a unit character, is credited. */
export function detectPjsk(title: string, artists: string[]): PjskInfo {
  const units: string[] = []
  for (const [unit, variants] of Object.entries(PJSK_UNITS)) {
    const norms = variants.map(normalizeForMatch).filter(Boolean)
    for (const artist of artists) {
      const a = normalizeForMatch(artist)
      if (a && norms.some((v) => a === v || contains(a, v)) && !units.includes(unit)) units.push(unit)
    }
  }
  const credited = [...artists, ...featureCredits(title)].map(normalizeForMatch)
  const characters: string[] = []
  for (const [romaji, kanji] of Object.entries(PJSK_CHARACTERS)) {
    const forms = [romaji, romaji.split(" ").reverse().join(" "), kanji].map(normalizeForMatch)
    if (credited.some((n) => forms.some((f) => n === f || contains(n, f))) && !characters.includes(romaji)) characters.push(romaji)
  }
  return { isPjsk: units.length > 0 || characters.length > 0, units, characters }
}

/** Normalized titles a matching video must contain, from the Spotify title and aliases. */
export function titleCandidates(spotifyTitle: string, aliases: string[] = []): string[] {
  const out: string[] = []
  for (const t of [spotifyTitle, ...aliases]) {
    if (!t) continue
    for (const form of [cleanTitle(t), stripVersion(cleanTitle(t))]) {
      const n = normalizeForMatch(form)
      // One-character titles are too ambiguous to match safely.
      if (n.replace(/ /g, "").length >= 2 && !out.includes(n)) out.push(n)
    }
  }
  return out
}

export interface Video {
  id: string
  title: string
  channelId: string
  channelTitle: string
}

export const videoUrl = (v: Video) => `https://www.youtube.com/watch?v=${v.id}`

export function titleMatches(videoTitle: string, candidates: string[]): boolean {
  const t = normalizeForMatch(videoTitle)
  return candidates.some((c) => contains(t, c))
}

export function isRejected(videoTitle: string, candidates: string[] = []): boolean {
  let t = normalizeForMatch(videoTitle)
  const own = candidates.find((c) => c && t.includes(c))
  if (own) t = t.replace(own, " ")
  return REJECT_WORDS.some((w) => contains(t, normalizeForMatch(w)))
}

export function mvMarkers(videoTitle: string): [has2d: boolean, has3d: boolean] {
  const t = decodeEntities(videoTitle).normalize("NFKC")
  return [MARK_2D.test(t), MARK_3D.test(t)]
}

export interface Choice {
  video: Video | null
  reason: string
}

type Note = (message: string, v: Video) => void

/**
 * 2DMV: an explicitly marked 2DMV first; otherwise the first matching official upload
 * with no MV marker (some 2DMVs, like DAYBREAK FRONTLINE's, carry none).
 * 3DMV: only an explicitly marked 3DMV.
 */
export function selectPjskMv(results: Video[], mvType: "2dmv" | "3dmv", candidates: string[], officialChannelIds: Iterable<string>, note?: Note): Choice {
  const official = new Set(officialChannelIds)
  if (official.size === 0) return { video: null, reason: "no official Project SEKAI channels are configured" }
  const usable: Video[] = []
  for (const v of results) {
    if (!official.has(v.channelId)) note?.("skip: not an official channel", v)
    else if (!titleMatches(v.title, candidates)) note?.("skip: title is a different song", v)
    else if (isRejected(v.title, candidates)) note?.("skip: not a full MV (live/short/trailer/…)", v)
    else usable.push(v)
  }
  if (mvType === "3dmv") {
    const v = usable.find((x) => {
      const [has2, has3] = mvMarkers(x.title)
      return has3 && !has2
    })
    return v ? { video: v, reason: "official, title matches, marked 3DMV" } : { video: null, reason: "no official 3DMV whose title matches the song" }
  }
  const marked = usable.find((x) => {
    const [has2, has3] = mvMarkers(x.title)
    return has2 && !has3
  })
  if (marked) return { video: marked, reason: "official, title matches, marked 2DMV" }
  const unmarked = usable.find((x) => {
    const [has2, has3] = mvMarkers(x.title)
    return !has2 && !has3
  })
  if (unmarked) return { video: unmarked, reason: "official, title matches, no MV marker (unmarked 2DMV)" }
  return { video: null, reason: "no official 2DMV whose title matches the song" }
}

/** First result whose title matches the song and that credits an artist in its title or channel. */
export function selectNormalMv(results: Video[], candidates: string[], artists: string[], note?: Note): Choice {
  const artistNorms = artists.map(normalizeForMatch).filter(Boolean)
  for (const v of results) {
    if (!titleMatches(v.title, candidates)) {
      note?.("skip: title is a different song", v)
      continue
    }
    if (isRejected(v.title, candidates)) {
      note?.("skip: not a full MV (live/cover/remix/…)", v)
      continue
    }
    const where = normalizeForMatch(`${v.title} ${v.channelTitle.replace(TOPIC_SUFFIX, "")}`)
    const compact = where.replace(/ /g, "")
    if (!artistNorms.some((a) => contains(where, a) || compact.includes(a.replace(/ /g, "")))) {
      note?.("skip: artist not credited", v)
      continue
    }
    return { video: v, reason: "title and artist match" }
  }
  return { video: null, reason: "no result matches both the song title and artist" }
}
