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
  // Fan-made uploads.
  "fan made", "fanmade", "fan mv", "fan video", "fan animation", "fan edit", "amv", "mmd", "tribute", "parody",
  "弾いてみた", "叩いてみた", "描いてみた", "手描き", "歌わせていただきました", "covered",
  // Concert recordings.
  "tour", "arena", "dome", "concert", "festival",
  // Fan subtitle and translation uploads.
  "字幕", "中字", "sub", "subs", "subbed", "subtitles", "thaisub", "แปลไทย", "カラオケ",
]
// Scripts written without spaces between words (Japanese, Chinese, Korean titles, Thai, Lao,
// Khmer, Myanmar): a term is matched anywhere, not only between spaces.
const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u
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
  /** Whether YouTube marks the channel verified; undefined when the source does not say (Data API). */
  verified?: boolean
  /** The MV type known from where the video was listed (an official 2DMV or 3DMV playlist). */
  mv?: "2dmv" | "3dmv"
}

export const videoUrl = (v: Video) => `https://www.youtube.com/watch?v=${v.id}`

/** Words that describe the upload rather than the song; ignored when scoring titles. */
const GENERIC_TERMS = [
  "official music video", "official video", "official mv", "music video", "lyric video", "full version", "full ver",
  "2dmv", "3dmv", "2d mv", "3d mv", "mv", "pv", "official", "full", "lyrics", "audio", "video", "hd", "4k",
  "project sekai", "プロセカ", "プロジェクトセカイ", "カラフルステージ", "書き下ろし楽曲", "初音ミク", "hatsune miku",
  "鏡音リン", "鏡音レン", "巡音ルカ", "meiko", "kaito", "sekai ver",
].map(normalizeForMatch)

/** Accept a title at this similarity or above. */
export const MATCH_THRESHOLD = 0.8
/** Stop searching once a result scores this high. */
export const CONFIDENT_SCORE = 0.95

const SEGMENT_SPLIT = /[【】\[\]()（）「」『』〈〉《》\/／|｜]|\s[-–—~～]\s|\s×\s/u
const compact = (s: string) => s.replace(/ /g, "")

function removeTerm(text: string, term: string): string {
  if (!term) return text
  if (CJK.test(term)) return text.split(term).join(" ")
  return ` ${text} `.split(` ${term} `).join("  ").trim()
}

function levenshtein(a: string, b: string): number {
  const x = Array.from(a)
  const y = Array.from(b)
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i)
  for (let i = 1; i <= x.length; i++) {
    const cur = [i]
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[y.length]!
}

function segmentScore(segment: string, candidate: string): number {
  const s = compact(segment)
  const c = compact(candidate)
  if (!s || !c) return 0
  if (s === c) return 1
  // The candidate inside a longer segment: score by how much of the segment it covers,
  // so "Hibana -Reloaded-" does not pass for "Hibana".
  if (contains(segment, candidate)) return Array.from(c).length / Array.from(s).length
  // Near-exact spellings ("Daybreak Front-Line"), never shorter titles inside longer ones.
  const len = Math.max(Array.from(s).length, Array.from(c).length)
  return len >= 4 ? 1 - levenshtein(s, c) / len : 0
}

export interface TitleScore {
  score: number
  segment: string
  candidate: string
}

/**
 * How well a video title matches the song: the best score of any title segment
 * (split at brackets, slashes and " - ") against any candidate title, after removing
 * MV labels and `ignore` terms (artists, units, characters). 1 = exact.
 */
export function titleScore(videoTitle: string, candidates: string[], ignore: string[] = []): TitleScore {
  const raw = decodeEntities(videoTitle).normalize("NFKC")
  const ignored = [...ignore.map(normalizeForMatch), ...GENERIC_TERMS]
    .filter((t) => t && !candidates.includes(t))
    .sort((a, b) => b.length - a.length)
  const segments = [raw, ...raw.split(SEGMENT_SPLIT)]
    .map((seg) => ignored.reduce((acc, term) => removeTerm(acc, term), normalizeForMatch(seg)))
    .map((seg) => seg.split(" ").filter(Boolean).join(" "))
    .filter(Boolean)
  let best: TitleScore = { score: 0, segment: "", candidate: "" }
  for (const segment of segments) {
    for (const candidate of candidates) {
      const score = segmentScore(segment, candidate)
      if (score > best.score) best = { score, segment, candidate }
    }
  }
  return best
}

export function titleMatches(videoTitle: string, candidates: string[], ignore: string[] = []): boolean {
  return titleScore(videoTitle, candidates, ignore).score >= MATCH_THRESHOLD
}

// A concert recording names its date and venue: "2023.12.01@Central Harbourfront".
const DATE_AT_VENUE = /\d{4}[./-]\d{1,2}[./-]\d{1,2}\s*[@＠]/

export function isRejected(videoTitle: string, candidates: string[] = []): boolean {
  if (DATE_AT_VENUE.test(videoTitle.normalize("NFKC"))) return true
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
  score?: number
}

export interface Evaluation {
  video: Video
  score: number
  official: boolean
  mv: "2dmv" | "3dmv" | "unmarked" | "both"
  accepted: boolean
  reason: string
}

type Note = (evaluation: Evaluation) => void

function mvType(title: string): Evaluation["mv"] {
  const [has2, has3] = mvMarkers(title)
  return has2 && has3 ? "both" : has2 ? "2dmv" : has3 ? "3dmv" : "unmarked"
}

/**
 * Ranks official uploads whose title matches the song.
 * 2DMV: marked 2DMV first, then uploads with no MV marker (some 2DMVs, like DAYBREAK
 * FRONTLINE's, carry none), best title score first. 3DMV: only uploads marked 3DMV.
 * A 3DMV is never taken for a 2DMV or the other way round.
 */
/** Rhythm-game difficulty names: a title with one is gameplay footage, not an MV. */
const DIFFICULTY = /(?<![\p{L}\p{N}])(?:easy|normal|hard|expert|master|append)(?![\p{L}\p{N}])/iu

/** A Project SEKAI gameplay video ("[MASTER 32]", "Expert", "append"), ignoring the song's own title. */
export function isGameplay(videoTitle: string, candidates: string[] = []): boolean {
  let t = normalizeForMatch(videoTitle)
  for (const c of [...candidates].sort((a, b) => b.length - a.length)) if (c && t.includes(c)) t = t.replace(c, " ")
  return DIFFICULTY.test(t)
}

/** "Another vocal" versions: the same song sung by other characters. */
const ANOTHER = /アナザー|another\s*(?:vocal|ver)/i

export function selectPjskMv(
  results: Video[],
  want: "2dmv" | "3dmv",
  candidates: string[],
  officialChannelIds: Iterable<string>,
  note?: Note,
  ignore: string[] = [],
): Choice {
  const official = new Set(officialChannelIds)
  if (official.size === 0) return { video: null, reason: "no official Project SEKAI channels are configured" }
  const accepted: Evaluation[] = []
  for (const video of results) {
    const { score } = titleScore(video.title, candidates, ignore)
    const ev: Evaluation = { video, score, official: official.has(video.channelId), mv: video.mv ?? mvType(video.title), accepted: false, reason: "" }
    if (!ev.official) ev.reason = "not an official channel"
    else if (score < MATCH_THRESHOLD) ev.reason = `song title does not match (score ${score.toFixed(2)})`
    else if (isRejected(video.title, candidates)) ev.reason = "not a full MV (live/short/trailer/…)"
    else if (isGameplay(video.title, candidates)) ev.reason = "gameplay video (difficulty in the title)"
    else if (ev.mv === "both") ev.reason = "marked both 2DMV and 3DMV"
    else if (want === "3dmv" && ev.mv !== "3dmv") ev.reason = ev.mv === "2dmv" ? "is a 2DMV" : "no 3DMV marker"
    else if (want === "2dmv" && ev.mv === "3dmv") ev.reason = "is a 3DMV"
    else {
      ev.accepted = true
      ev.reason = ev.mv === "unmarked" ? "official, title matches, no MV marker (unmarked 2DMV)" : `official, title matches, marked ${want.toUpperCase()}`
      accepted.push(ev)
    }
    note?.(ev)
  }
  // Explicitly marked uploads first (best title score); otherwise, for 2DMVs, the first
  // unmarked official upload in YouTube's order: unmarked 2DMVs come up as the top result.
  // The same song is often listed more than once (another unit's version, "Another ver."
  // with other singers): on equal scores, a version that matches the track wins.
  const wantsAnother = candidates.some((c) => ANOTHER.test(c))
  const credits = ignore.map(normalizeForMatch).filter((t) => t.length >= 2)
  const fit = (e: Evaluation) => {
    const t = normalizeForMatch(e.video.title)
    const another = ANOTHER.test(e.video.title.normalize("NFKC")) === wantsAnother ? 0 : 1
    // Yes or no, not a count: the global titles also name the producer, and JP should keep winning ties.
    return { another, credited: credits.some((c) => t.includes(c)) ? 1 : 0 }
  }
  const byFit = (a: Evaluation, b: Evaluation) => {
    if (b.score !== a.score) return b.score - a.score
    const fa = fit(a)
    const fb = fit(b)
    return fa.another - fb.another || fb.credited - fa.credited
  }
  const marked = accepted.filter((e) => e.mv === want).sort(byFit)
  const best = marked[0] ?? accepted.filter((e) => e.mv === "unmarked").sort(byFit)[0]
  if (best) return { video: best.video, reason: best.reason, score: best.score }
  return { video: null, reason: `no official ${want.toUpperCase()} whose title matches the song` }
}

/** Channel-name endings that do not change whose channel it is ("Artist - Topic", "ArtistVEVO", "Artist Official"). */
const CHANNEL_SUFFIX = /(?:\s*-\s*topic|vevo|\s+official(?:\s+youtube)?(?:\s+channel)?|\s*公式(?:チャンネル)?|\s*オフィシャル(?:チャンネル)?|\s+channel|\s*チャンネル)\s*$/iu

/** Separators between names in a shared channel name: "Ayase / YOASOBI", "A × B", "A & B". */
const CHANNEL_NAME_SPLIT = /\s*[/／|｜×・,、&＆]\s*|\s+(?:x|and)\s+/iu

/**
 * True when the channel is one of the artists' own: its name, or one part of a shared name
 * ("Ayase / YOASOBI"), without endings like " - Topic", "VEVO" or "Official", equals a
 * credited artist. Uploads by anyone else (fans, re-uploaders, cover singers) are not the artist's.
 */
export function isArtistChannel(channelTitle: string, artists: string[], verified?: boolean): boolean {
  // A source that reports verification (yt-dlp): unverified channels are never the artist's,
  // even when named after them (fan re-upload channels often are).
  if (verified === false) return false
  const strip = (name: string) => {
    let n = name.trim()
    for (let i = 0; i < 3; i++) n = n.replace(CHANNEL_SUFFIX, "").trim()
    return compact(normalizeForMatch(n))
  }
  const full = decodeEntities(channelTitle).normalize("NFKC")
  const names = new Set([strip(full), ...strip(full) ? full.split(CHANNEL_NAME_SPLIT).map(strip) : []].filter(Boolean))
  const wanted = artists.map((a) => compact(normalizeForMatch(a))).filter(Boolean)
  if (wanted.some((a) => names.has(a))) return true
  // A verified channel may add the name in another script: "Kenshi Yonezu 米津玄師".
  const whole = strip(full)
  return verified === true && wanted.some((a) => Array.from(a).length >= 3 && whole.includes(a))
}

const MV_LABEL = /official\s*(?:music\s*)?video|music\s*video|\bm\/?v\b|\bpv\b/i

/**
 * Best result whose title matches the song, uploaded by one of the artists' own channels, or by
 * a channel in `allowed` (additional_allowed_channel.json) when its title also credits an
 * artist. Covers and fan-made uploads are never used. On equal scores: the artist's own
 * channel, then an allowed channel, then the artist's auto-generated "- Topic" channel
 * (official audio, usually a still image).
 */
export function selectNormalMv(results: Video[], candidates: string[], artists: string[], note?: Note, allowed: Iterable<string> = []): Choice {
  const allowedIds = new Set(allowed)
  const artistNorms = artists.map(normalizeForMatch).filter(Boolean)
  const credited = (title: string) => {
    const t = normalizeForMatch(title)
    return artistNorms.some((a) => contains(t, a) || compact(t).includes(compact(a)))
  }
  let best: { ev: Evaluation; rank: number } | null = null
  for (const video of results) {
    const { score } = titleScore(video.title, candidates, artists)
    const ev: Evaluation = { video, score, official: false, mv: "unmarked", accepted: false, reason: "" }
    const own = isArtistChannel(video.channelTitle, artists, video.verified)
    let rank = -1
    if (score < MATCH_THRESHOLD) ev.reason = `song title does not match (score ${score.toFixed(2)})`
    else if (isRejected(video.title, candidates)) ev.reason = "not a full MV (live/cover/fan-made/remix/…)"
    else if (own) {
      rank = TOPIC_SUFFIX.test(video.channelTitle) ? 2 : 0
      ev.reason = "title matches, uploaded by the artist"
    } else if (allowedIds.has(video.channelId)) {
      if (credited(video.title)) {
        rank = 1
        ev.reason = "title and artist match, uploaded by an allowed channel"
      } else ev.reason = "allowed channel, but the title does not credit the artist"
    } else ev.reason = video.verified === false ? "channel is not verified (fan upload or cover)" : "not the artist's own channel (fan upload or cover)"
    if (rank >= 0) {
      ev.official = true
      ev.accepted = true
      // Equal scores: artist > allowed > Topic, then an upload labelled as the MV, then YouTube's order.
      const labelled = MV_LABEL.test(video.title)
      const better =
        !best ||
        ev.score > best.ev.score ||
        (ev.score === best.ev.score && (rank < best.rank || (rank === best.rank && labelled && !MV_LABEL.test(best.ev.video.title))))
      if (better) best = { ev, rank }
    }
    note?.(ev)
  }
  return best
    ? { video: best.ev.video, reason: best.ev.reason, score: best.ev.score }
    : { video: null, reason: "no upload by the artist (or an allowed channel) whose title matches the song" }
}
