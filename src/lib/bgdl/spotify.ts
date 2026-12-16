/**
 * The track playing right now, parsed strictly from GET /me/player/currently-playing.
 *
 * Only the response's own top-level `item` is used: never a recursive search of the JSON
 * (album, context and queue objects hold other titles) and never recently-played history.
 * Anything ambiguous throws TrackNotIdentified, and nothing is downloaded.
 */
import { createLogger } from "../logger"
import { fetchSpotifyApi } from "../spotify"
import { joinArtists } from "../backgrounds"

const log = createLogger("Spotify")

export class TrackNotIdentified extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TrackNotIdentified"
  }
}

export interface CurrentTrack {
  id: string
  title: string
  artists: string[]
  artistString: string
  isPlaying: boolean
  progressMs: number | null
}

export function parseCurrentlyPlaying(status: number, payload: unknown, requirePlaying = true): CurrentTrack {
  if (status === 204 || payload === null || payload === undefined) throw new TrackNotIdentified("nothing is playing (Spotify returned no content)")
  if (status !== 200) throw new TrackNotIdentified(`unexpected Spotify status ${status}`)
  if (typeof payload !== "object" || Array.isArray(payload)) throw new TrackNotIdentified("Spotify response is not a JSON object")
  const p = payload as Record<string, any>

  if (p.currently_playing_type !== "track") {
    throw new TrackNotIdentified(`current item is not a music track (currently_playing_type=${JSON.stringify(p.currently_playing_type)})`)
  }
  if (requirePlaying && p.is_playing !== true) throw new TrackNotIdentified("playback is paused or stopped")

  const item = p.item
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new TrackNotIdentified("response has no current track object")
  if (item.type !== "track") throw new TrackNotIdentified(`current item type is ${JSON.stringify(item.type)}, not 'track'`)
  if (typeof item.name !== "string" || !item.name.trim()) throw new TrackNotIdentified("current track has no title")
  if (!item.is_local && (typeof item.id !== "string" || !item.id)) throw new TrackNotIdentified("current track has no Spotify ID")
  if (!Array.isArray(item.artists) || item.artists.length === 0) throw new TrackNotIdentified("current track has no artists")

  const artists: string[] = []
  for (const a of item.artists) {
    const name = a && typeof a === "object" ? a.name : undefined
    if (typeof name !== "string" || !name.trim()) throw new TrackNotIdentified("current track has an artist without a name")
    artists.push(name.trim())
  }
  return {
    id: item.id || "",
    title: item.name,
    artists,
    artistString: joinArtists(artists),
    isPlaying: p.is_playing === true,
    progressMs: typeof p.progress_ms === "number" ? p.progress_ms : null,
  }
}

/** Fetches and strictly parses the current track. Uses the API's Spotify login (env or Redis token). */
export async function getCurrentTrack(requirePlaying = true): Promise<CurrentTrack> {
  const { status, data } = await fetchSpotifyApi("/me/player/currently-playing?additional_types=track,episode")
  if (data && typeof data === "object") {
    log.debug("Spotify currently-playing", {
      isPlaying: data.is_playing,
      type: data.currently_playing_type,
      itemId: data.item?.id,
      itemName: data.item?.name,
    })
  }
  return parseCurrentlyPlaying(status, data, requirePlaying)
}

/** The track's Japanese, Thai and English titles, used as extra queries and match candidates. */
export async function localizedTitles(trackId: string): Promise<string[]> {
  const titles: string[] = []
  if (!trackId) return titles
  for (const lang of ["ja", "th", "en"]) {
    try {
      const { status, data } = await fetchSpotifyApi(`/tracks/${encodeURIComponent(trackId)}`, false, { "Accept-Language": lang })
      if (status === 200 && data?.id === trackId && typeof data.name === "string" && !titles.includes(data.name)) titles.push(data.name)
    } catch (err: any) {
      log.debug(`Could not fetch the ${lang} title`, { error: err?.message })
    }
  }
  return titles
}
