import { Elysia, t } from "elysia"
import { getDefaultPick, getDefaultProviders, getDefaultUncensor, searchLyrics } from "../../lib/lyrics"
import { detectScript } from "../../lib/lyrics/utils"
import { SpotifyAuthError, SpotifyConfigError, getCurrentlyPlaying } from "../../lib/spotify"
import { LYRICS_PROVIDER_ORDER, type LyricsLine, type LyricsProviderName, type LyricsQuery } from "../../types/lyrics"
import type { SpotifyCurrentlyPlaying, SpotifyTrack } from "../../types/spotify"

function parseProviders(raw?: string): LyricsProviderName[] | string {
  if (!raw || !raw.trim()) return getDefaultProviders()
  const list = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  const unknown = list.filter((p) => !LYRICS_PROVIDER_ORDER.includes(p as LyricsProviderName))
  if (unknown.length) return `Unknown provider(s): ${unknown.join(", ")}. Use: ${LYRICS_PROVIDER_ORDER.join(", ")}`
  return [...new Set(list)] as LyricsProviderName[]
}

function parseBool(raw: string | undefined, fallback: boolean): boolean | null {
  if (raw === undefined || raw.trim() === "") return fallback
  const v = raw.trim().toLowerCase()
  if (["true", "1", "yes", "on"].includes(v)) return true
  if (["false", "0", "no", "off"].includes(v)) return false
  return null
}

/** Index of the line being sung at progressMs, or null before the first line or for unsynced lyrics. */
export function findCurrentLine(lines: LyricsLine[], progressMs: number | null): number | null {
  if (progressMs === null) return null
  let current: number | null = null
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i]!.startTime
    if (start === null) return null
    if (start <= progressMs) current = i
    else break
  }
  return current
}

function queryFromTrack(track: SpotifyTrack): LyricsQuery {
  return {
    songName: track.name,
    // The primary artist matches more reliably than "A, B, C".
    artist: track.artists[0]?.name || track.artist || undefined,
    album: track.album || undefined,
    duration: track.durationMs ? track.durationMs / 1000 : undefined,
    spotifyId: track.id || undefined,
  }
}

function nowPlayingSummary(status: SpotifyCurrentlyPlaying, track: SpotifyTrack) {
  return {
    isPlaying: status.isPlaying,
    /** false when nothing is playing and the last played track was used. */
    current: Boolean(status.track),
    progressMs: status.track ? status.progressMs : null,
    startedAt: status.track ? status.startedAt : null,
    endsAt: status.track ? status.endsAt : null,
    track: {
      id: track.id,
      name: track.name,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      cover: track.cover,
      url: track.url,
    },
  }
}

export const lyricsRoute = new Elysia({ prefix: "/v3/lyrics" }).get(
  "",
  {
    detail: {
      summary: "Search lyrics",
      description:
        "Without `songName`, gets lyrics for the track playing on the owner's Spotify account (or the last played one); turn this off with `autoget=false`. " +
        "The response then includes `nowPlaying` with playback progress and `currentLine`, the index of the line being sung. " +
        "Finds lyrics for a song. Your own .lrc/Lyricsfile .yaml files win when they have it; otherwise every provider is asked at once " +
        "(Unison, LRCLIB, lrc.red, Spicy Lyrics, Musixmatch, NetEase, QQ Music, KuGou) and the best timed lyrics are returned: " +
        "word by word first, then line by line, then unsynced, ties going to the earlier provider (`pick=best`, the default). " +
        "`pick=first` tries the providers one at a time instead and returns the first lyrics found. Choose and order the providers with `provider`. " +
        "Song and artist names may be in any language or script (Thai, English, Japanese, Korean, Traditional and Simplified Chinese, and others); " +
        "pass them URL-encoded. Returns time-synced lines (with syllable timing when available), LRC text, and plain text. " +
        "Times are in milliseconds. Show `data.attribution` with the lyrics: Spicy Lyrics and lrc.red require credit.",
      tags: ["Lyrics"],
    },
    query: t.Object({
      songName: t.Optional(
        t.String({ description: "Song title, in any language. Leave out to use the Spotify track playing now (see autoget)." }),
      ),
      autoget: t.Optional(
        t.String({ description: "true (default) or false. When true and songName is empty, uses Spotify's currently playing track." }),
      ),
      q: t.Optional(t.String({ description: "Alias for songName" })),
      artist: t.Optional(t.String({ description: "Artist name. Strongly recommended for accurate matches." })),
      album: t.Optional(t.String({ description: "Album name" })),
      duration: t.Optional(t.String({ description: "Track length in seconds, used to pick the right version" })),
      spotifyId: t.Optional(t.String({ description: "Spotify track ID, ISRC or Apple Music ID for Spicy Lyrics; skips its track search." })),
      provider: t.Optional(
        t.String({
          description:
            "Comma-separated providers to use (custom, unison, lrclib, lrcred, spicylyrics, musixmatch, netease, qqmusic, kugou). " +
            "custom, when listed, is always searched first. The order of the others breaks ties with pick=best and sets the order with pick=first. " +
            "Default: custom, then LYRICS_PROVIDERS when set, else all online providers.",
        }),
      ),
      pick: t.Optional(
        t.String({
          description:
            "best (default): ask all providers and return word-by-word lyrics first, then line-by-line. first: return the first provider's lyrics. Default: LYRICS_PICK, else best.",
        }),
      ),
      uncensor: t.Optional(
        t.String({
          description:
            "true (default) or false. When true, words a provider masked (\"b***h\", \"****\") are restored from another provider's copy of the line, " +
            "or from a list of common masked words when only one fits. Default: LYRICS_UNCENSOR, else true.",
        }),
      ),
      nocache: t.Optional(t.String({ description: "Set to 'true' to bypass the cache" })),
    }),
  },
  async ({ query, set }) => {
    let songName = (query.songName ?? query.q ?? "").trim()
    const autoget = parseBool(query.autoget, true)
    if (autoget === null) {
      set.status = 400
      return { success: false, error: "'autoget' must be true or false" }
    }
    if (!songName && !autoget) {
      set.status = 400
      return {
        success: false,
        error: "Query parameter 'songName' is required when autoget=false, e.g. /v3/lyrics?songName=Lemon&artist=米津玄師",
        providers: getDefaultProviders(),
      }
    }
    const skipCache = query.nocache === "true" || query.nocache === "1"

    // With no song given, look up what is playing on the owner's Spotify account.
    let nowPlaying: ReturnType<typeof nowPlayingSummary> | null = null
    let fromSpotify: LyricsQuery | null = null
    if (!songName) {
      let status: SpotifyCurrentlyPlaying
      try {
        status = await getCurrentlyPlaying(skipCache)
      } catch (err: any) {
        if (err instanceof SpotifyConfigError) set.status = 503
        else if (err instanceof SpotifyAuthError) set.status = 401
        else set.status = 502
        return {
          success: false,
          error: `Could not read Spotify playback for autoget: ${err?.message || err}. Pass ?songName=… or log in at /v2/spotify/login.`,
        }
      }
      const track = status.track ?? status.lastPlayed ?? null
      if (!track) {
        set.status = 404
        return { success: false, error: "Nothing is playing on Spotify. Pass ?songName=… to search instead.", autoget: true }
      }
      nowPlaying = nowPlayingSummary(status, track)
      fromSpotify = queryFromTrack(track)
      songName = fromSpotify.songName
    }

    const providers = parseProviders(query.provider)
    if (typeof providers === "string") {
      set.status = 400
      return { success: false, error: providers }
    }
    const pick = query.pick ? query.pick.trim().toLowerCase() : getDefaultPick()
    if (pick !== "best" && pick !== "first") {
      set.status = 400
      return { success: false, error: "'pick' must be best or first" }
    }
    const restore = parseBool(query.uncensor, getDefaultUncensor())
    if (restore === null) {
      set.status = 400
      return { success: false, error: "'uncensor' must be true or false" }
    }

    let duration: number | undefined
    if (query.duration) {
      duration = Number(query.duration)
      if (!Number.isFinite(duration) || duration <= 0) {
        set.status = 400
        return { success: false, error: "'duration' must be a positive number of seconds" }
      }
    }

    const search: LyricsQuery = fromSpotify ?? {
      songName,
      artist: query.artist?.trim() || undefined,
      album: query.album?.trim() || undefined,
      duration,
      spotifyId: query.spotifyId?.trim() || undefined,
    }
    const { result, attempts, cached } = await searchLyrics(search, providers, { skipCache, pick, uncensor: restore })
    const meta = {
      query: { ...search, script: detectScript(`${songName} ${search.artist ?? ""}`) },
      autoget: Boolean(fromSpotify),
      pick,
      ...(nowPlaying ? { nowPlaying } : {}),
      attempts,
      cached,
    }

    if (!result) {
      const allFailed = attempts.length > 0 && attempts.every((a) => a.status === "error" || a.status === "skipped")
      set.status = allFailed && attempts.some((a) => a.status === "error") ? 502 : 404
      return { success: false, error: "No lyrics found for this song", ...meta }
    }

    if (nowPlaying) {
      // Progress moves on while lyrics are fetched, so measure it now from startedAt when playing.
      const progressMs = nowPlaying.startedAt ? Date.now() - nowPlaying.startedAt : nowPlaying.progressMs
      Object.assign(nowPlaying, { progressMs, currentLine: findCurrentLine(result.lines, progressMs) })
    }

    return { success: true, data: result, ...meta }
  },
)
