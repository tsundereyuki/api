import type { LyricsLine, LyricsScript } from "../../types/lyrics"

/**
 * Normalizes a title or artist for comparison across scripts. NFKC folds full-width
 * Latin and half-width kana; marks (\p{M}) are kept because Thai vowels and tone marks,
 * Devanagari and similar scripts depend on them.
 */
export function normalizeText(input: string | null | undefined): string {
  if (!input) return ""
  const base = input.normalize("NFKC").toLowerCase()
  const strip = (s: string) => s.replace(/[^\p{L}\p{M}\p{N}]+/gu, "")
  const trimmed = strip(
    base
      .replace(/[\(\[（【「『].*?[\)\]）】」』]/gu, " ")
      .replace(/\b(feat|ft|featuring)\.?\s.*$/u, " "),
  )
  // Fall back to the full text when the title is only a bracketed part.
  return trimmed || strip(base)
}

/** Loose match: equal after normalization, or one contains the other. */
export function textMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeText(a)
  const nb = normalizeText(b)
  if (!na || !nb) return false
  return na === nb || na.includes(nb) || nb.includes(na)
}

export function detectScript(text: string): LyricsScript {
  const counts: Record<LyricsScript, number> = {
    thai: 0,
    japanese: 0,
    korean: 0,
    chinese: 0,
    latin: 0,
    cyrillic: 0,
    other: 0,
  }
  for (const ch of text) {
    if (/\p{Script=Thai}/u.test(ch)) counts.thai++
    else if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch)) counts.japanese++
    else if (/\p{Script=Hangul}/u.test(ch)) counts.korean++
    else if (/\p{Script=Han}/u.test(ch)) counts.chinese++
    else if (/\p{Script=Latin}/u.test(ch)) counts.latin++
    else if (/\p{Script=Cyrillic}/u.test(ch)) counts.cyrillic++
    else if (/\p{L}/u.test(ch)) counts.other++
  }
  // Japanese text mixes kanji with kana; any kana means Japanese rather than Chinese.
  if (counts.japanese > 0 && counts.japanese + counts.chinese >= counts.latin) return "japanese"
  let best: LyricsScript = "latin"
  let max = 0
  for (const [script, n] of Object.entries(counts) as [LyricsScript, number][]) {
    if (n > max) {
      max = n
      best = script
    }
  }
  return best
}

export function formatLrcTimestamp(ms: number): string {
  const total = Math.max(0, Math.round(ms / 10))
  const cs = total % 100
  const s = Math.floor(total / 100) % 60
  const m = Math.floor(total / 6000)
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`
}

export function linesToLrc(lines: LyricsLine[]): string | null {
  if (!lines.some((l) => l.startTime !== null)) return null
  return lines
    .filter((l) => l.startTime !== null)
    .map((l) => `[${formatLrcTimestamp(l.startTime as number)}]${l.text}`)
    .join("\n")
}

export function linesToPlain(lines: LyricsLine[]): string {
  return lines.map((l) => l.text).join("\n")
}

export interface ParsedLrc {
  tags: Record<string, string>
  lines: LyricsLine[]
  synced: boolean
}

const LRC_TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const LRC_TAG = /^\[([a-zA-Z#]+):(.*)\]\s*$/

/** Parses LRC, including lines with several timestamps and an [offset:] tag. */
export function parseLrc(text: string): ParsedLrc {
  const tags: Record<string, string> = {}
  const timed: { time: number; text: string }[] = []
  const untimed: string[] = []

  for (const rawLine of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line.trim()) continue

    const times: number[] = []
    LRC_TIME.lastIndex = 0
    let match: RegExpExecArray | null
    let lastEnd = 0
    while ((match = LRC_TIME.exec(line)) && match.index === lastEnd) {
      const frac = match[3] ? Number(match[3].padEnd(3, "0").slice(0, 3)) : 0
      times.push(Number(match[1]) * 60000 + Number(match[2]) * 1000 + frac)
      lastEnd = LRC_TIME.lastIndex
    }

    if (times.length > 0) {
      const lyric = line.slice(lastEnd).trim()
      for (const t of times) timed.push({ time: t, text: lyric })
      continue
    }

    const tag = LRC_TAG.exec(line.trim())
    if (tag && tag[1] && !/^\d/.test(tag[1])) {
      tags[tag[1].toLowerCase()] = (tag[2] ?? "").trim()
      continue
    }

    untimed.push(line.trim())
  }

  if (timed.length === 0) {
    return { tags, synced: false, lines: untimed.map((t) => ({ startTime: null, endTime: null, text: t })) }
  }

  const offset = Number(tags.offset) || 0
  timed.sort((a, b) => a.time - b.time)
  const lines: LyricsLine[] = timed.map((entry, i) => {
    const next = timed[i + 1]
    return {
      startTime: Math.max(0, entry.time - offset),
      endTime: next ? Math.max(0, next.time - offset) : null,
      text: entry.text,
    }
  })
  return { tags, synced: true, lines }
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err: any) {
    if (err?.name === "AbortError") throw new Error(`Request timed out after ${timeoutMs}ms`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export const USER_AGENT = "Personal-API/1.0 (lyrics)"
