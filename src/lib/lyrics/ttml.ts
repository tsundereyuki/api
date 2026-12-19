import type { LyricsLine, LyricsSyllable } from "../../types/lyrics"

/**
 * Parses Apple Music style TTML (as served by Unison / Better Lyrics) into lines.
 *
 *   <p begin="0:13.148" end="0:15.705" ttm:agent="v1">
 *     <span begin="0:13.148" end="0:13.385">You</span> <span …>called</span>
 *     <span ttm:role="x-bg"><span begin=…>(Aye,</span></span>
 *   </p>
 *
 * Spans that sit flush against each other (no whitespace between) are parts of one word,
 * which is how Japanese and Chinese syllables are told apart from separate words.
 */

/** "1.241", "0:01.241", "1:02:03.456", "1.5s" or "500ms" → milliseconds; null when unreadable. */
export function parseTtmlClock(value: string | undefined): number | null {
  if (!value) return null
  let text = value.trim()
  let scale = 1000
  if (text.endsWith("ms")) {
    scale = 1
    text = text.slice(0, -2)
  } else if (text.endsWith("s")) {
    text = text.slice(0, -1)
  }
  const parts = text.split(":")
  if (!text || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null
  const total = parts.reduce((sum, p) => sum * 60 + Number(p), 0)
  return Math.round(total * (parts.length > 1 ? 1000 : scale))
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase()
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16))
    if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)))
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[k] ?? _
  })
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]!] = decodeEntities(m[3] ?? m[4] ?? "")
  return out
}

interface Container {
  syllables: LyricsSyllable[]
  spaced: boolean
  text: string
}

const newContainer = (): Container => ({ syllables: [], spaced: true, text: "" })

function pushText(c: Container, raw: string, timing: { begin: number; end: number } | null) {
  const text = decodeEntities(raw)
  if (!text) return
  if (!text.trim()) {
    c.spaced = true
    c.text += " "
    return
  }
  if (/^\s/.test(text)) c.spaced = true
  if (timing) {
    // A syllable that follows the previous one without whitespace continues its word.
    const prev = c.syllables[c.syllables.length - 1]
    if (prev && !c.spaced) prev.isPartOfWord = true
    c.syllables.push({ text: text.trim(), startTime: timing.begin, endTime: timing.end, isPartOfWord: false })
  }
  c.text += text
  c.spaced = /\s$/.test(text)
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim()

export interface ParsedTtml {
  lines: LyricsLine[]
  /** True when the lines carry per-syllable timing. */
  wordTimed: boolean
  language: string | null
}

export function parseTtml(ttml: string): ParsedTtml {
  const language = /<tt\b[^>]*\bxml:lang="([^"]+)"/.exec(ttml)?.[1] ?? null
  const body = /<body\b[\s\S]*?<\/body>/.exec(ttml)?.[0] ?? ""
  const lines: LyricsLine[] = []
  let firstAgent: string | null = null

  let line: { begin: number | null; end: number | null; agent: string | null; main: Container; bg: Container } | null = null
  // One entry per open <span>: its timing (if any) and whether it is a background-vocal container.
  const spans: { timing: { begin: number; end: number } | null; bg: boolean }[] = []

  for (const tok of body.matchAll(/<[^>]+>|[^<]+/g)) {
    const t = tok[0]
    if (t.startsWith("<")) {
      const name = /^<\/?\s*([\w:]+)/.exec(t)?.[1]?.replace(/^.*:/, "")
      const closing = t.startsWith("</")
      const selfClosing = t.endsWith("/>")
      if (name === "p") {
        if (!closing) {
          const a = attrs(t)
          line = {
            begin: parseTtmlClock(a.begin),
            end: parseTtmlClock(a.end),
            agent: a["ttm:agent"] ?? null,
            main: newContainer(),
            bg: newContainer(),
          }
          spans.length = 0
          if (selfClosing) line = null
        } else if (line) {
          const text = clean(line.main.text)
          if (text || line.main.syllables.length) {
            const syl = line.main.syllables
            const begin = line.begin ?? syl[0]?.startTime ?? null
            const end = line.end ?? syl[syl.length - 1]?.endTime ?? null
            if (line.agent && !firstAgent) firstAgent = line.agent
            const out: LyricsLine = { startTime: begin, endTime: end, text: text || syl.map((s) => s.text).join(" ") }
            if (syl.length) out.syllables = syl
            if (line.bg.syllables.length) out.background = line.bg.syllables
            if (line.agent && firstAgent && line.agent !== firstAgent) out.oppositeAligned = true
            lines.push(out)
          }
          line = null
        }
      } else if (name === "span" && line) {
        if (closing) spans.pop()
        else if (!selfClosing) {
          const a = attrs(t)
          const begin = parseTtmlClock(a.begin)
          const end = parseTtmlClock(a.end)
          spans.push({ timing: begin !== null && end !== null ? { begin, end } : null, bg: a["ttm:role"] === "x-bg" })
        }
      } else if (name === "br" && line) {
        pushText(line.main, " ", null)
      }
      continue
    }
    if (!line) continue
    const inBg = spans.some((s) => s.bg)
    const timing = [...spans].reverse().find((s) => s.timing)?.timing ?? null
    pushText(inBg ? line.bg : line.main, t, timing)
  }

  lines.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0))
  return { lines, wordTimed: lines.some((l) => l.syllables?.length), language }
}
