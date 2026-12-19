import { readdir, readFile, stat } from "node:fs/promises"
import { basename, extname, join, resolve } from "node:path"
import * as YAML from "js-yaml"
import { LyricsProviderSkip, type LyricsLine, type LyricsProvider, type LyricsQuery, type LyricsSyncType } from "../../types/lyrics"
import { isLyricsfile, parseLyricsfile } from "./lyricsfile"
import { linesToLrc, linesToPlain, normalizeText, parseLrc, textMatches } from "./utils"

/**
 * Custom lyrics live in LYRICS_DIR (default ./lyrics), searched recursively.
 *
 * .lrc        metadata from [ti:], [ar:], [al:], [length:] tags, or from an
 *             "Artist - Title.lrc" file name when the tags are missing.
 * .yaml/.yml  Lyricsfile format (https://lrclib.net/lyricsfile), the same files
 *             LRCLIB and lrc.red serve. metadata.aliases and metadata.artist_aliases
 *             are an optional extension for matching other spellings.
 */

interface CustomEntry {
  file: string
  title: string
  artist: string | null
  album: string | null
  duration: number | null
  language: string | null
  titles: string[]
  artists: string[]
  type: LyricsSyncType
  lines: LyricsLine[]
  lrc: string | null
  plain: string
  synced: boolean
  instrumental: boolean
}

const SCAN_TTL_MS = 60_000
let index: { dir: string; entries: CustomEntry[]; scannedAt: number } | null = null

export function getLyricsDir(): string {
  return resolve(process.env.LYRICS_DIR || "./lyrics")
}

export function clearCustomLyricsIndex(): void {
  index = null
}

async function listFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 5) return []
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out: string[] = []
  for (const name of names) {
    if (name.startsWith(".")) continue
    const full = join(dir, name)
    const info = await stat(full).catch(() => null)
    if (!info) continue
    if (info.isDirectory()) out.push(...(await listFiles(full, depth + 1)))
    else if (/\.(lrc|ya?ml)$/i.test(name)) out.push(full)
  }
  return out
}

/** "Artist - Title" from the file name; ".lyricsfile" before the extension is ignored. */
function fromFileName(file: string): { title: string; artist: string | null } {
  const name = basename(file, extname(file)).replace(/\.lyricsfile$/i, "")
  const sep = name.indexOf(" - ")
  if (sep > 0) return { artist: name.slice(0, sep).trim(), title: name.slice(sep + 3).trim() }
  return { artist: null, title: name.trim() }
}

function lrcLengthSeconds(value: string | undefined): number | null {
  if (!value) return null
  const parts = value.trim().split(":").map(Number)
  if (parts.some((p) => Number.isNaN(p))) return null
  return parts.reduce((acc, p) => acc * 60 + p, 0) || null
}

function parseLrcFile(file: string, text: string): CustomEntry {
  const parsed = parseLrc(text)
  const fallback = fromFileName(file)
  const title = parsed.tags.ti || fallback.title
  const artist = parsed.tags.ar || fallback.artist
  return {
    file,
    title,
    artist,
    album: parsed.tags.al || null,
    duration: lrcLengthSeconds(parsed.tags.length),
    language: parsed.tags.la || parsed.tags.lang || null,
    titles: [title, fallback.title],
    artists: [artist, fallback.artist].filter((a): a is string => Boolean(a)),
    type: parsed.synced ? "line" : "static",
    lines: parsed.lines,
    lrc: parsed.synced ? linesToLrc(parsed.lines) : null,
    plain: linesToPlain(parsed.lines),
    synced: parsed.synced,
    instrumental: false,
  }
}

function parseYamlFile(file: string, text: string): CustomEntry[] {
  // A file normally holds one Lyricsfile; several can be separated with "---".
  const docs = YAML.loadAll(text).filter(isLyricsfile)
  if (docs.length === 0) throw new Error("not a Lyricsfile (expected metadata and lines)")
  const fallback = fromFileName(file)
  return docs.map((doc) => {
    const parsed = parseLyricsfile(doc)
    const m = parsed.metadata
    const title = m.title ?? fallback.title
    const artist = m.artist ?? fallback.artist
    return {
      file,
      title,
      artist,
      album: m.album,
      duration: m.duration,
      language: m.language,
      titles: [title, ...m.aliases],
      artists: [artist, ...m.artistAliases].filter((a): a is string => Boolean(a)),
      type: parsed.type,
      lines: parsed.lines,
      lrc: parsed.lrc,
      plain: parsed.plain,
      synced: parsed.synced,
      instrumental: parsed.instrumental,
    }
  })
}

async function loadIndex(): Promise<CustomEntry[]> {
  const dir = getLyricsDir()
  if (index && index.dir === dir && Date.now() - index.scannedAt < SCAN_TTL_MS) return index.entries

  const entries: CustomEntry[] = []
  for (const file of await listFiles(dir)) {
    try {
      const text = await readFile(file, "utf8")
      if (/\.lrc$/i.test(file)) entries.push(parseLrcFile(file, text))
      else entries.push(...parseYamlFile(file, text))
    } catch (err: any) {
      console.warn(`[Lyrics] Skipping custom lyrics file ${file}: ${err?.message || err}`)
    }
  }
  index = { dir, entries, scannedAt: Date.now() }
  return entries
}

function matchScore(entry: CustomEntry, query: LyricsQuery): number {
  const q = normalizeText(query.songName)
  const exact = entry.titles.some((t) => normalizeText(t) === q)
  if (!exact && !entry.titles.some((t) => textMatches(t, query.songName))) return -1
  let score = exact ? 10 : 5
  if (query.artist) {
    if (!entry.artists.some((a) => textMatches(a, query.artist))) return -1
    score += 5
  }
  if (query.album && textMatches(entry.album, query.album)) score += 1
  if (query.duration && entry.duration && Math.abs(entry.duration - query.duration) <= 2) score += 2
  if (entry.synced) score += 1
  return score
}

export const customProvider: LyricsProvider = async (query) => {
  const entries = await loadIndex()
  if (entries.length === 0) throw new LyricsProviderSkip(`No custom .lrc or .yaml files in ${getLyricsDir()}`)

  let best: CustomEntry | null = null
  let bestScore = -1
  for (const entry of entries) {
    const s = matchScore(entry, query)
    if (s > bestScore) {
      best = entry
      bestScore = s
    }
  }
  if (!best || bestScore < 0 || (!best.lines.length && !best.instrumental)) return null

  return {
    provider: "custom",
    track: {
      title: best.title,
      artist: best.artist,
      album: best.album,
      duration: best.duration,
      language: best.language,
    },
    type: best.type,
    synced: best.synced,
    instrumental: best.instrumental,
    lines: best.lines,
    lrc: best.lrc,
    plain: best.plain,
    source: basename(best.file),
    attribution: { provider: "Custom", url: null },
  }
}
