import type { LyricsLine, LyricsResult } from "../../types/lyrics"
import { linesToLrc, linesToPlain } from "./utils"

/**
 * Restores words that providers mask with asterisks ("b***h", "motherf**kin", "****").
 *
 * 1. From another provider's copy of the same line: the masked line becomes a pattern, its
 *    masks becoming wildcards, and a line from another result that fits it gives the words back.
 * 2. Failing that, a partly masked word ("b***h") is filled from a list of common masked words,
 *    but only when exactly one of them fits its letters and length.
 * A mask nothing explains is left as it is.
 */

type Found = Omit<LyricsResult, "script">

const MASK = /\*+/g
const hasMask = (text: string) => text.includes("*")
const WORD_CHAR = "[\\p{L}\\p{M}'’]"

/** Words lyrics sites mask, all lower case. */
const MASKED_WORDS = [
  "ass", "asses", "asshole", "assholes", "bastard", "bastards", "bitch", "bitches", "bitchin", "bitching", "bullshit",
  "cock", "cocks", "crap", "cunt", "cunts", "damn", "damned", "dick", "dicks", "dope", "fuck", "fucked", "fucker",
  "fuckers", "fuckin", "fucking", "fucks", "goddamn", "hell", "hoe", "hoes", "motherfucker", "motherfuckers",
  "motherfuckin", "motherfucking", "nigga", "niggas", "nigger", "piss", "pissed", "pussy", "shit", "shits", "shitty",
  "slut", "sluts", "tits", "titties", "weed", "whore", "whores",
]

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const fold = (s: string) => s.normalize("NFKC").replace(/’/g, "'")

/**
 * A regex for a masked line: unmasked words must match (any case, any punctuation between
 * words), and each run of "*" captures what it hides. A word that is all "*" captures a whole
 * word; a run inside a word captures about as many letters as it has stars.
 */
function linePattern(text: string): RegExp | null {
  const tokens = fold(text).match(/[^\s,.!?;:"“”()[\]…]+/g)
  if (!tokens?.length) return null
  const parts = tokens.map((tok) => {
    if (/^\*+$/.test(tok)) return `(${WORD_CHAR}+)`
    return tok
      .split(/(\*+)/)
      // Sites do not always use one star per letter ("mother****king"), so allow a little either way.
      .map((piece) => (piece.startsWith("*") ? `(${WORD_CHAR}{${Math.max(1, piece.length - 2)},${piece.length + 2}})` : escape(piece)))
      .join("")
  })
  return new RegExp(`^[^\\p{L}\\p{N}*]*${parts.join("[^\\p{L}\\p{N}*]+")}[^\\p{L}\\p{N}*]*$`, "iu")
}

/** What each run of "*" in the line hides, in order, from the first reference line that fits. */
function fromReferences(text: string, references: string[]): string[] | null {
  const pattern = linePattern(text)
  if (!pattern) return null
  for (const ref of references) {
    const m = pattern.exec(fold(ref))
    if (m && m.slice(1).every((g) => g && !hasMask(g))) return m.slice(1) as string[]
  }
  return null
}

/** What each run hides, from the word list; null for a run it cannot settle. */
function fromWordList(text: string): (string | null)[] {
  const fills: (string | null)[] = []
  for (const word of fold(text).match(/[\p{L}\p{M}'*]+/gu) ?? []) {
    if (!hasMask(word)) continue
    const runs = word.match(MASK)!.length
    // A word that is all stars gives nothing to go on.
    if (/^\*+$/.test(word)) {
      fills.push(null)
      continue
    }
    const pattern = new RegExp(`^${word.split(/(\*+)/).map((p) => (p.startsWith("*") ? `(\\p{L}{${p.length}})` : escape(p))).join("")}$`, "iu")
    const fits = MASKED_WORDS.map((w) => pattern.exec(w)).filter((m): m is RegExpExecArray => !!m)
    if (fits.length === 1) {
      // Keep the masked word's capitalisation: "B***h" → "Bitch".
      const upper = word === word.toUpperCase() && /\p{L}/u.test(word.replace(/\*/g, ""))
      fills.push(...fits[0]!.slice(1).map((g) => (upper ? g.toUpperCase() : g)))
    } else {
      for (let i = 0; i < runs; i++) fills.push(null)
    }
  }
  return fills
}

/** Replaces each run of "*" in text with the next fill, leaving runs with no fill. */
function fillRuns(text: string, fills: (string | null)[], next: { i: number }): string {
  return text.replace(MASK, (run) => fills[next.i++] ?? run)
}

function repairLine(line: LyricsLine, references: string[]): LyricsLine {
  if (!hasMask(line.text)) return line
  const fills = fromReferences(line.text, references) ?? fromWordList(line.text)
  if (!fills.some(Boolean)) return line
  const out: LyricsLine = { ...line, text: fillRuns(line.text, fills, { i: 0 }) }
  // Syllables spell the line in order, so their runs take the same fills in the same order.
  if (line.syllables) {
    const next = { i: 0 }
    out.syllables = line.syllables.map((s) => (hasMask(s.text) ? { ...s, text: fillRuns(s.text, fills, next) } : s))
  }
  return out
}

/** Masked words left in a result. */
export function maskedCount(found: Pick<Found, "lines" | "plain">): number {
  const text = found.lines.length ? found.lines.map((l) => l.text).join("\n") : found.plain
  return text.match(/[\p{L}'*]*\*[\p{L}'*]*/gu)?.length ?? 0
}

/** Restores masked words in one result, using the lines of the other results as references. */
export function uncensor(found: Found, others: Found[] = []): Found {
  if (!found.lines.some((l) => hasMask(l.text))) return found
  const references = others.flatMap((o) => o.lines.map((l) => l.text)).filter((t) => t && !hasMask(t))
  const lines = found.lines.map((l) => repairLine(l, references))
  if (lines.every((l, i) => l === found.lines[i])) return found
  return {
    ...found,
    lines,
    lrc: found.lrc === null ? null : linesToLrc(lines),
    plain: linesToPlain(lines),
  }
}
