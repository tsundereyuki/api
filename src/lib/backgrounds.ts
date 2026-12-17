import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { cleanTitle } from "./bgdl/match"
import { createLogger } from "./logger"

/**
 * Background videos and the background_use.json selection file.
 *
 * Layout (BACKGROUND_DATA_DIR, default ./data; .mp4 is served too when there is no .webm).
 * {song} has feature credits removed: "Song (feat. A & B)" is stored as "Song".
 *   data/{song} - {artist}.webm
 *   data/pjsk/2dmv/{song} - {artist}.webm
 *   data/pjsk/3dmv/{song} - {artist}.webm
 *   data/background_use.json         your selection, never written by the API (BACKGROUND_USE_FILE overrides)
 *   data/background_auto.json        the downloader's selection (BACKGROUND_AUTO_FILE overrides)
 *   data/additional_allowed_channel.json   extra YouTube channels you trust (src/lib/bgdl/allowed-channels.ts)
 *
 * The API and the background downloader (src/lib/bgdl) both use these file-name rules,
 * checked against test/fixtures/background-filenames.json.
 */

const log = createLogger("Background")

export const PJSK_MV_TYPES = ["2dmv", "3dmv"] as const
export type PjskMvType = (typeof PJSK_MV_TYPES)[number]

export const BACKGROUND_EXTENSION = ".webm"
/** File types /v3/background serves, in lookup order: the downloader's WebM first, then MP4 added by hand. */
export const SERVED_BACKGROUND_TYPES = { ".webm": "video/webm", ".mp4": "video/mp4" } as const
export type ServedExtension = keyof typeof SERVED_BACKGROUND_TYPES
export const SERVED_EXTENSIONS = Object.keys(SERVED_BACKGROUND_TYPES) as ServedExtension[]
/** Longest file stem in UTF-8 bytes, leaving room for ".webm" and temporary suffixes. */
export const MAX_STEM_BYTES = 240
/** Longest accepted song or artist value, in characters, before normalization. */
export const MAX_FIELD_LENGTH = 500

// Same replacements yt-dlp uses for characters that are invalid in file names.
const REPLACEMENTS: Record<string, string> = {
  "/": "\u29f8",
  "\\": "\u29f9",
  ":": "\uff1a",
  "*": "\uff0a",
  "?": "\uff1f",
  '"': "\uff02",
  "<": "\uff1c",
  ">": "\uff1e",
  "|": "\uff5c",
}
const INVALID_CHARS = /[/\\:*?"<>|]/g
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const WHITESPACE = /[ \t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g

export class BackgroundNameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BackgroundNameError"
  }
}

/** Normalizes one song or artist value for use in a file name. */
export function normalizeNamePart(value: string): string {
  return value
    .normalize("NFC")
    .replace(CONTROL_CHARS, " ")
    .replace(INVALID_CHARS, (c) => REPLACEMENTS[c]!)
    .replace(WHITESPACE, " ")
    .trim()
}

/** Joins Spotify artist names the way the downloader and Spotify routes do. */
export function joinArtists(names: string[]): string {
  return names.map((n) => n.trim()).filter(Boolean).join(", ")
}

function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  if (encoder.encode(text).length <= maxBytes) return text
  const chars = Array.from(text)
  let bytes = 0
  let out = ""
  for (const ch of chars) {
    const size = encoder.encode(ch).length
    if (bytes + size > maxBytes) break
    bytes += size
    out += ch
  }
  return out.trimEnd()
}

/**
 * "{song} - {artist}" without the extension. Feature credits are removed from the song
 * ("Song (feat. A & B)", "Song【feat. A】", "Song - feat. A" -> "Song"). Throws
 * BackgroundNameError when a part is empty.
 */
export function backgroundStem(song: string, artist: string): string {
  const s = normalizeNamePart(cleanTitle(normalizeNamePart(song)))
  const a = normalizeNamePart(artist)
  if (!s) throw new BackgroundNameError("song name is empty")
  if (!a) throw new BackgroundNameError("artist is empty")
  return truncateUtf8(`${s} - ${a}`, MAX_STEM_BYTES)
}

export function backgroundFileName(song: string, artist: string): string {
  return backgroundStem(song, artist) + BACKGROUND_EXTENSION
}

export function getBackgroundDataDir(): string {
  return resolve(process.env.BACKGROUND_DATA_DIR || "./data")
}

/** Your hand-written selection. The API only reads it; it is never overwritten. */
export function getBackgroundUseFile(): string {
  return resolve(process.env.BACKGROUND_USE_FILE || join(getBackgroundDataDir(), "background_use.json"))
}

/** The downloader's automatic selection for the current song (separate, so it never replaces yours). */
export function getBackgroundAutoFile(): string {
  return resolve(process.env.BACKGROUND_AUTO_FILE || join(getBackgroundDataDir(), "background_auto.json"))
}

/** Directory for a background type: the data dir itself or data/pjsk/{type}. */
export function backgroundDir(pjsk: PjskMvType | null, dataDir = getBackgroundDataDir()): string {
  return pjsk ? join(dataDir, "pjsk", pjsk) : dataDir
}

/** Absolute path where the background for this song should be. Never leaves backgroundDir. */
export function backgroundPath(song: string, artist: string, pjsk: PjskMvType | null, dataDir = getBackgroundDataDir()): string {
  const dir = resolve(backgroundDir(pjsk, dataDir))
  const file = resolve(dir, backgroundFileName(song, artist))
  if (!file.startsWith(dir + sep)) throw new BackgroundNameError("invalid file name")
  return file
}

export function parsePjskType(raw: string | null | undefined): PjskMvType | null | undefined {
  if (raw === null || raw === undefined) return null
  const v = raw.trim().toLowerCase()
  if (v === "") return null
  return (PJSK_MV_TYPES as readonly string[]).includes(v) ? (v as PjskMvType) : undefined
}

export interface BackgroundFile {
  path: string
  name: string
  size: number
  mtimeMs: number
  contentType: string
}

/**
 * Looks up a background file. Returns null when it does not exist, is not a regular file,
 * is empty, or resolves (through symlinks) outside the data directory.
 */
export async function findBackground(song: string, artist: string, pjsk: PjskMvType | null): Promise<BackgroundFile | null> {
  const dataDir = getBackgroundDataDir()
  const webm = backgroundPath(song, artist, pjsk, dataDir)
  for (const ext of SERVED_EXTENSIONS) {
    const found = await findFile(webm.slice(0, -BACKGROUND_EXTENSION.length) + ext, dataDir, SERVED_BACKGROUND_TYPES[ext])
    if (found) return found
  }
  const loose = await findLooseMatch(song, artist, pjsk, dataDir)
  if (loose) return loose
  log.info("Background not found", { song, artist, pjsk: pjsk ?? "none", file: webm.slice(webm.lastIndexOf(sep) + 1) })
  return null
}

/** A file stem compared without slashes, case or spacing: "D⧸N⧸A - X" and "DNA - x" are equal. */
export function looseStem(stem: string): string {
  return stem
    .normalize("NFKC")
    .replace(/[/\\\u29f8\u29f9\uff0f\uff3c]/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim()
}

/**
 * Callers may drop slashes from a title ("D/N/A" sent as "DNA"), while the file keeps them
 * as "⧸". When the exact name is missing, look for a file whose stem matches loosely.
 */
async function findLooseMatch(song: string, artist: string, pjsk: PjskMvType | null, dataDir: string): Promise<BackgroundFile | null> {
  let wanted: string
  try {
    wanted = looseStem(backgroundStem(song, artist))
  } catch {
    return null
  }
  const dir = resolve(backgroundDir(pjsk, dataDir))
  const names = await readdir(dir).catch(() => [] as string[])
  for (const ext of SERVED_EXTENSIONS) {
    const name = names.find((n) => n.endsWith(ext) && looseStem(n.slice(0, -ext.length)) === wanted)
    if (!name) continue
    const found = await findFile(join(dir, name), dataDir, SERVED_BACKGROUND_TYPES[ext])
    if (found) {
      log.info("Background found by loose name match", { song, artist, file: name })
      return found
    }
  }
  return (await findByArtists(song, artist, names, dir, dataDir)) ?? findNearTitle(song, artist, names, dir, dataDir)
}

/**
 * Whether two titles are one letter apart: one changed, added or dropped. A digit never
 * counts as that letter, so "Part 1" stays apart from "Part 2".
 */
export function oneLetterApart(a: string, b: string): boolean {
  const x = [...a]
  const y = [...b]
  if (Math.abs(x.length - y.length) > 1) return false
  let start = 0
  while (start < x.length && start < y.length && x[start] === y[start]) start++
  let endX = x.length
  let endY = y.length
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--
    endY--
  }
  const changed = [...x.slice(start, endX), ...y.slice(start, endY)]
  if (changed.length === 0 || endX - start > 1 || endY - start > 1) return false
  return !changed.some((c) => /\p{N}/u.test(c))
}

/** The shortest title (in characters) a one-letter difference is accepted for. */
const NEAR_TITLE_MIN = 4

/**
 * The same song spelled a little differently, as happens with Thai titles: Spotify has
 * "ล็อกเป้า" where the file has "ล็อคเป้า". The file must credit exactly the requested
 * artists, its title must be one letter off (see oneLetterApart), and it must be the only
 * such file; anything less certain finds nothing.
 */
async function findNearTitle(song: string, artist: string, names: string[], dir: string, dataDir: string): Promise<BackgroundFile | null> {
  const title = looseStem(normalizeNamePart(cleanTitle(normalizeNamePart(song))))
  const wanted = new Set(looseArtists(normalizeNamePart(artist)))
  if ([...title].length < NEAR_TITLE_MIN || wanted.size === 0) return null
  const sameArtists = (part: string) => {
    const theirs = looseArtists(part)
    return theirs.length === wanted.size && theirs.every((a) => wanted.has(a))
  }
  const matches = new Map<string, { name: string; ext: ServedExtension }>()
  for (const name of names) {
    const ext = SERVED_EXTENSIONS.find((e) => name.endsWith(e))
    if (!ext || name.startsWith(".")) continue
    const stem = looseStem(name.slice(0, -ext.length))
    // Titles may contain " - " themselves: try every split.
    for (let at = stem.indexOf(" - "); at !== -1; at = stem.indexOf(" - ", at + 1)) {
      const theirTitle = stem.slice(0, at)
      if (!sameArtists(stem.slice(at + 3)) || !oneLetterApart(title, theirTitle)) continue
      const best = matches.get(stem)
      if (!best || SERVED_EXTENSIONS.indexOf(ext) < SERVED_EXTENSIONS.indexOf(best.ext)) matches.set(stem, { name, ext })
      break
    }
  }
  if (matches.size !== 1) {
    if (matches.size > 1) log.info("Several backgrounds are one letter off; using none", { song, artist, files: [...matches.values()].map((m) => m.name) })
    return null
  }
  const [only] = matches.values()
  const found = await findFile(join(dir, only.name), dataDir, SERVED_BACKGROUND_TYPES[only.ext])
  if (found) log.info("Background found with the title spelled a little differently", { song, artist, file: only.name })
  return found
}

const looseArtists = (artists: string): string[] =>
  artists
    .split(/\s*[,、，]\s*/u)
    .map((a) => looseStem(a))
    .filter(Boolean)

/**
 * The same song with the artists written differently: another order, one artist more or
 * less, or another case ("Hug me - Algorhythm Project, Karu" for "Karu, Algorhythm Project").
 * The song must match; the file must credit at least one requested artist. The file sharing
 * the most artists wins, then .webm over .mp4.
 */
async function findByArtists(song: string, artist: string, names: string[], dir: string, dataDir: string): Promise<BackgroundFile | null> {
  const songPart = normalizeNamePart(cleanTitle(normalizeNamePart(song)))
  const prefix = looseStem(songPart) + " - "
  const wanted = new Set(looseArtists(normalizeNamePart(artist)))
  if (prefix === " - " || wanted.size === 0) return null
  let best: { name: string; ext: ServedExtension; shared: number; extra: number } | null = null
  for (const name of names) {
    const ext = SERVED_EXTENSIONS.find((e) => name.endsWith(e))
    if (!ext) continue
    const stem = looseStem(name.slice(0, -ext.length))
    if (!stem.startsWith(prefix)) continue
    const theirs = looseArtists(stem.slice(prefix.length))
    const shared = theirs.filter((a) => wanted.has(a)).length
    if (shared === 0) continue
    const extra = theirs.length - shared
    const better =
      !best ||
      shared > best.shared ||
      (shared === best.shared && (extra < best.extra || (extra === best.extra && SERVED_EXTENSIONS.indexOf(ext) < SERVED_EXTENSIONS.indexOf(best.ext))))
    if (better) best = { name, ext, shared, extra }
  }
  if (!best) return null
  const found = await findFile(join(dir, best.name), dataDir, SERVED_BACKGROUND_TYPES[best.ext])
  if (found) log.info("Background found with the artists written differently", { song, artist, file: best.name })
  return found
}

/**
 * A background by its folder and exact file name, as /v3/background/file links to it.
 * Null for a name that isn't a plain served file name, or a file findBackground would refuse.
 */
export async function findBackgroundByName(pjsk: PjskMvType | null, name: string): Promise<BackgroundFile | null> {
  const ext = SERVED_EXTENSIONS.find((e) => name.endsWith(e))
  if (!ext || name.length <= ext.length || name.startsWith(".") || /[/\\\u0000]/.test(name)) return null
  const dataDir = getBackgroundDataDir()
  const dir = resolve(backgroundDir(pjsk, dataDir))
  const file = resolve(dir, name)
  if (!file.startsWith(dir + sep) || file.slice(dir.length + 1) !== name) return null
  return findFile(file, dataDir, SERVED_BACKGROUND_TYPES[ext])
}

async function findFile(candidate: string, dataDir: string, contentType: string): Promise<BackgroundFile | null> {
  const name = candidate.slice(candidate.lastIndexOf(sep) + 1)
  log.debug("Looking up background", { file: name })
  let real: string
  let realRoot: string
  try {
    real = await realpath(candidate)
    realRoot = await realpath(dataDir)
  } catch {
    return null
  }
  if (!real.startsWith(realRoot + sep)) {
    log.warn("Background resolves outside the data directory; refusing", { file: name })
    return null
  }
  const info = await stat(real).catch(() => null)
  if (!info || !info.isFile() || info.size === 0) {
    log.info("Background not found (not a non-empty file)", { file: name })
    return null
  }
  log.debug("Background found", { file: name, size: info.size })
  return { path: real, name, size: info.size, mtimeMs: info.mtimeMs, contentType }
}

// ---------------------------------------------------------------------------
// background_use.json

export interface BackgroundUse {
  song: string
  artists: string
  pjsk_mvtype: PjskMvType | "" | null
  /** Seconds to skip at the start of the video (e.g. an intro); 0 when not set. */
  offset: number
}

/** Longest accepted offset, in seconds. */
export const MAX_OFFSET_SECONDS = 3600

export type BackgroundUseResult =
  | { ok: true; data: BackgroundUse; entries: BackgroundUse[] }
  | { ok: false; reason: "missing" | "unreadable" | "malformed" | "invalid"; detail: string }

/** Validates parsed JSON. Returns an error message, or null when valid. */
export function validateBackgroundUse(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "must be a JSON object"
  const v = value as Record<string, unknown>
  if (typeof v.song !== "string") return "'song' must be a string"
  if (typeof v.artists !== "string") return "'artists' must be a string"
  if (!(v.pjsk_mvtype === undefined || v.pjsk_mvtype === null || v.pjsk_mvtype === "" || v.pjsk_mvtype === "2dmv" || v.pjsk_mvtype === "3dmv")) {
    return "'pjsk_mvtype' must be \"2dmv\", \"3dmv\", \"\" or null"
  }
  if (
    !(v.offset === undefined || v.offset === null) &&
    (typeof v.offset !== "number" || !Number.isFinite(v.offset) || v.offset < 0 || v.offset > MAX_OFFSET_SECONDS)
  ) {
    return `'offset' must be a number of seconds from 0 to ${MAX_OFFSET_SECONDS}`
  }
  const hasSong = v.song.trim() !== ""
  const hasArtists = v.artists.trim() !== ""
  if (hasSong !== hasArtists) return "'song' and 'artists' must both be set, or both be empty"
  return null
}

const RETRY_DELAY_MS = 50

async function readOnce(file: string): Promise<BackgroundUseResult> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (err: any) {
    if (err?.code === "ENOENT") return { ok: false, reason: "missing", detail: "file does not exist" }
    return { ok: false, reason: "unreadable", detail: err?.code || "read failed" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\ufeff/, ""))
  } catch (err: any) {
    return { ok: false, reason: "malformed", detail: err?.message || "invalid JSON" }
  }
  // One object, or a list of them: one entry per song.
  const items = Array.isArray(parsed) ? parsed : [parsed]
  if (items.length === 0) return { ok: false, reason: "invalid", detail: "the list is empty" }
  const entries: BackgroundUse[] = []
  for (const [index, item] of items.entries()) {
    const problem = validateBackgroundUse(item)
    if (problem) return { ok: false, reason: "invalid", detail: Array.isArray(parsed) ? `entry ${index + 1}: ${problem}` : problem }
    const v = item as Record<string, unknown>
    entries.push({
      song: v.song as string,
      artists: v.artists as string,
      pjsk_mvtype: (v.pjsk_mvtype ?? null) as BackgroundUse["pjsk_mvtype"],
      offset: (v.offset as number | null | undefined) ?? 0,
    })
  }
  return { ok: true, data: entries[0]!, entries }
}

/**
 * Reads background_use.json from disk on every call (no in-memory cache).
 * A file that fails to parse is read once more after a short pause, since an editor
 * that writes in place can be caught mid-write; atomic replacement never shows partial data.
 */
export async function readBackgroundUse(file = getBackgroundUseFile()): Promise<BackgroundUseResult> {
  let result = await readOnce(file)
  if (!result.ok && (result.reason === "malformed" || result.reason === "invalid")) {
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
    result = await readOnce(file)
  }
  if (result.ok) log.debug("Read background_use.json", { ...result.data })
  else if (result.reason === "missing") log.warn("background_use.json does not exist")
  else log.warn("background_use.json could not be used", { reason: result.reason, detail: result.detail })
  return result
}
