export type LyricsProviderName = "unison" | "netease" | "qqmusic" | "kugou" | "lrclib" | "lrcred" | "spicylyrics" | "musixmatch" | "custom"

export const LYRICS_PROVIDER_ORDER: LyricsProviderName[] = ["custom", "unison", "lrclib", "lrcred", "spicylyrics", "musixmatch", "netease", "qqmusic", "kugou"]

export type LyricsSyncType = "syllable" | "line" | "static"

export type LyricsScript = "thai" | "japanese" | "korean" | "chinese" | "latin" | "cyrillic" | "other"

export interface LyricsQuery {
  songName: string
  artist?: string
  album?: string
  /** Track length in seconds. */
  duration?: number
  spotifyId?: string
}

export interface LyricsSyllable {
  text: string
  startTime: number
  endTime: number
  isPartOfWord: boolean
}

export interface LyricsLine {
  /** Milliseconds. null for unsynced (static) lyrics. */
  startTime: number | null
  endTime: number | null
  /** The line's LRC time tag, e.g. "[00:02.10]". null for unsynced (static) lyrics. */
  timestamp?: string | null
  text: string
  syllables?: LyricsSyllable[]
  /** Background vocals (SpicyLyrics syllable lyrics). */
  background?: LyricsSyllable[]
  /** Line belongs to a second vocalist shown on the opposite side. */
  oppositeAligned?: boolean
}

export interface LyricsContributor {
  username: string
  url: string | null
}

/** Credit to show with the lyrics. Spicy Lyrics and lrc.red make this a condition of use. */
export interface LyricsAttribution {
  /** Who supplied the lyrics, e.g. "LRCLIB", "Spicy Lyrics", "Apple Music". */
  provider: string
  url: string | null
  /** Spicy Lyrics community syncs only. */
  uploader?: LyricsContributor
  maker?: LyricsContributor
}

export interface LyricsTrackInfo {
  title: string
  artist: string | null
  album: string | null
  /** Seconds. */
  duration: number | null
  spotifyId?: string | null
  isrc?: string | null
  language?: string | null
}

export interface LyricsResult {
  provider: LyricsProviderName
  track: LyricsTrackInfo
  type: LyricsSyncType
  synced: boolean
  instrumental: boolean
  lines: LyricsLine[]
  /** LRC text when the lyrics are time-synced. */
  lrc: string | null
  plain: string
  script: LyricsScript
  source?: string | null
  attribution: LyricsAttribution
}

export type LyricsAttemptStatus = "found" | "not_found" | "skipped" | "error"

export interface LyricsAttempt {
  provider: LyricsProviderName
  status: LyricsAttemptStatus
  message?: string
  /** How the lyrics found by this provider are timed (status "found" only). */
  type?: LyricsSyncType
  /** True for the provider whose lyrics were returned. */
  selected?: boolean
}

/**
 * How a provider is chosen. "best" asks every provider at once and returns the best timed lyrics
 * (word by word, then line by line, then unsynced), ties going to the earlier provider. "first"
 * tries providers in order and returns the first lyrics found.
 */
export type LyricsPickMode = "best" | "first"
export const LYRICS_PICK_MODES: LyricsPickMode[] = ["best", "first"]

/** A provider returns null when it has no lyrics for the query. */
export type LyricsProvider = (query: LyricsQuery) => Promise<Omit<LyricsResult, "script"> | null>

export class LyricsProviderSkip extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LyricsProviderSkip"
  }
}
