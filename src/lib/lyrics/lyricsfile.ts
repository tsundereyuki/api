import * as YAML from "js-yaml"
import type { LyricsLine, LyricsSyllable, LyricsSyncType } from "../../types/lyrics"
import { linesToLrc, linesToPlain } from "./utils"

/**
 * Lyricsfile: the YAML lyrics format used by LRCLIB (https://lrclib.net/lyricsfile) and lrc.red.
 *
 *   version: '1.0'
 *   metadata:
 *     title, artist, album, duration_ms, language, instrumental
 *   lines:
 *     - text: line text
 *       start_ms: 789          # optional; without it the lyrics are unsynced
 *       end_ms: 5392
 *       words:                 # optional word timing; a word keeps its trailing space
 *         - { text: "Hello ", start_ms: 789, end_ms: 1200 }
 *   plain: |                   # optional plain-text copy
 *     ...
 *
 * Times are integer milliseconds.
 */

export interface LyricsfileMetadata {
  title: string | null
  artist: string | null
  album: string | null
  /** Seconds. */
  duration: number | null
  language: string | null
  instrumental: boolean
  /** Not part of the format: extra titles to match in custom files (romanized, 繁體/简体, …). */
  aliases: string[]
  artistAliases: string[]
}

export interface ParsedLyricsfile {
  metadata: LyricsfileMetadata
  type: LyricsSyncType
  synced: boolean
  instrumental: boolean
  lines: LyricsLine[]
  lrc: string | null
  plain: string
}

const str = (v: unknown): string | null => (v === undefined || v === null || v === "" ? null : String(v))
const ms = (v: unknown): number | null => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)))
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined).map(String) : typeof v === "string" && v ? [v] : []

export function isLyricsfile(doc: unknown): boolean {
  return Boolean(doc && typeof doc === "object" && ("lines" in doc || "metadata" in doc || "plain" in doc))
}

function parseWords(words: unknown, lineEnd: number | null): LyricsSyllable[] {
  if (!Array.isArray(words)) return []
  const raw = words.filter((w) => w && typeof w === "object") as any[]
  return raw
    .map((w, i) => {
      const text = String(w.text ?? "")
      const start = ms(w.start_ms)
      if (start === null) return null
      // end_ms is optional on words: fall back to the next word's start, then the line's end.
      const end = ms(w.end_ms) ?? ms(raw[i + 1]?.start_ms) ?? lineEnd ?? start
      return { text: text.trim(), startTime: start, endTime: end, isPartOfWord: i < raw.length - 1 && !/\s$/.test(text) }
    })
    .filter((w): w is LyricsSyllable => w !== null && w.text !== "")
}

/** Parses a Lyricsfile from YAML text or an already-loaded document. */
export function parseLyricsfile(input: string | unknown): ParsedLyricsfile {
  const doc: any = typeof input === "string" ? YAML.load(input) : input
  if (!isLyricsfile(doc)) throw new Error("Not a Lyricsfile document (expected lines, metadata or plain)")

  const meta = doc.metadata ?? {}
  const durationMs = ms(meta.duration_ms)
  const metadata: LyricsfileMetadata = {
    title: str(meta.title),
    artist: str(meta.artist),
    album: str(meta.album),
    duration: durationMs !== null ? durationMs / 1000 : null,
    language: str(meta.language),
    instrumental: meta.instrumental === true,
    aliases: list(meta.aliases),
    artistAliases: list(meta.artist_aliases),
  }

  const rawLines: any[] = Array.isArray(doc.lines) ? doc.lines : []
  const synced = rawLines.some((l) => ms(l?.start_ms) !== null)
  let hasWords = false

  let lines: LyricsLine[] = rawLines.map((l, i) => {
    const text = typeof l === "string" ? l : String(l?.text ?? "")
    if (!synced) return { startTime: null, endTime: null, text }
    const start = ms(l?.start_ms)
    const end = ms(l?.end_ms) ?? ms(rawLines[i + 1]?.start_ms) ?? null
    const words = parseWords(l?.words, end)
    // A single "word" spanning the whole line (seen in LRCLIB uploads) is not real word timing.
    const wordSync = words.length > 1 || (words.length === 1 && words[0]!.text !== text.trim())
    if (wordSync) hasWords = true
    return { startTime: start ?? words[0]?.startTime ?? 0, endTime: end, text, ...(wordSync ? { syllables: words } : {}) }
  })

  const plainText = typeof doc.plain === "string" ? doc.plain.trim() : ""
  if (lines.length === 0 && plainText) {
    lines = plainText.split(/\r?\n/).map((text: string) => ({ startTime: null, endTime: null, text }))
  }

  const type: LyricsSyncType = !synced ? "static" : hasWords ? "syllable" : "line"
  return {
    metadata,
    type,
    synced,
    instrumental: metadata.instrumental,
    lines,
    lrc: synced ? linesToLrc(lines) : null,
    plain: plainText || linesToPlain(lines),
  }
}
