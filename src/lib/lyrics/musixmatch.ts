import type { LyricsLine, LyricsProvider } from "../../types/lyrics"
import { fetchWithTimeout, linesToLrc, parseLrc, textMatches } from "./utils"

const MXM_BASE = "https://apic-desktop.musixmatch.com/ws/1.1"
const MXM_APP_ID = "web-desktop-app-v1.0"
const MXM_HEADERS = {
  Cookie: "x-mxm-token-guid=; AWSELB=0; AWSELBCORS=0",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Musixmatch/3.14.0 Chrome/91.0 Safari/537.36",
  Accept: "application/json",
}

let cachedToken: { value: string; expiresAt: number } | null = null

export function clearMusixmatchToken(): void {
  cachedToken = null
}

async function getUserToken(): Promise<string> {
  const configured = process.env.MUSIXMATCH_USER_TOKEN
  if (configured) return configured
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value

  const res = await fetchWithTimeout(`${MXM_BASE}/token.get?app_id=${MXM_APP_ID}&format=json`, { headers: MXM_HEADERS })
  const data: any = await res.json().catch(() => null)
  const status = data?.message?.header?.status_code
  const token = data?.message?.body?.user_token
  if (status !== 200 || !token || token === "UpgradeOnlyUpgradeOnlyUpgradeOnlyUpgradeOnly") {
    const hint = data?.message?.header?.hint
    throw new Error(`Could not get a Musixmatch token${hint ? ` (${hint})` : ""}; set MUSIXMATCH_USER_TOKEN`)
  }
  cachedToken = { value: token, expiresAt: Date.now() + 10 * 60 * 1000 }
  return token
}

const body = (call: any) => (call?.message?.header?.status_code === 200 ? call.message.body : null)

export const musixmatchProvider: LyricsProvider = async (query) => {
  const token = await getUserToken()
  const params = new URLSearchParams({
    format: "json",
    namespace: "lyrics_richsynched",
    subtitle_format: "mxm",
    app_id: MXM_APP_ID,
    q_track: query.songName,
    usertoken: token,
  })
  if (query.artist) params.set("q_artist", query.artist)
  if (query.album) params.set("q_album", query.album)
  if (query.duration) params.set("q_duration", String(Math.round(query.duration)))
  if (query.spotifyId) params.set("track_spotify_id", query.spotifyId)

  const res = await fetchWithTimeout(`${MXM_BASE}/macro.subtitles.get?${params.toString()}`, { headers: MXM_HEADERS })
  if (!res.ok) throw new Error(`Musixmatch responded with status ${res.status}`)
  const data: any = await res.json()

  const header = data?.message?.header
  if (header?.status_code === 401) {
    cachedToken = null
    throw new Error(`Musixmatch rejected the token${header.hint ? ` (${header.hint})` : ""}`)
  }

  const calls = data?.message?.body?.macro_calls ?? {}
  const trackInfo = body(calls["matcher.track.get"])?.track
  if (!trackInfo) return null
  if (!textMatches(trackInfo.track_name, query.songName)) return null
  if (query.artist && !textMatches(trackInfo.artist_name, query.artist)) return null

  const track = {
    title: trackInfo.track_name,
    artist: trackInfo.artist_name ?? null,
    album: trackInfo.album_name ?? null,
    duration: trackInfo.track_length || null,
    spotifyId: query.spotifyId ?? null,
  }
  const source = trackInfo.track_share_url ?? null
  const attribution = { provider: "Musixmatch", url: source ?? "https://www.musixmatch.com" }

  if (trackInfo.instrumental) {
    return { provider: "musixmatch", track, type: "static", synced: false, instrumental: true, lines: [], lrc: null, plain: "", source, attribution }
  }

  const subtitle = body(calls["track.subtitles.get"])?.subtitle_list?.[0]?.subtitle
  if (subtitle?.subtitle_body) {
    // The body is usually JSON ([{ text, time: { total } }]) but can be plain LRC.
    let lines: LyricsLine[]
    try {
      const entries: any[] = JSON.parse(subtitle.subtitle_body)
      lines = entries.map((e, i) => {
        const next = entries[i + 1]
        return {
          startTime: Math.round((Number(e?.time?.total) || 0) * 1000),
          endTime: next ? Math.round((Number(next?.time?.total) || 0) * 1000) : null,
          text: String(e?.text ?? ""),
        }
      })
    } catch {
      const parsed = parseLrc(subtitle.subtitle_body)
      lines = parsed.synced ? parsed.lines : []
    }
    if (lines.length) {
      return {
        provider: "musixmatch",
        track,
        type: "line",
        synced: true,
        instrumental: false,
        lines,
        lrc: linesToLrc(lines),
        plain: lines.map((l) => l.text).join("\n"),
        source,
        attribution,
      }
    }
  }

  const lyricsBody: string | undefined = body(calls["track.lyrics.get"])?.lyrics?.lyrics_body
  if (!lyricsBody?.trim()) return null
  const plain = lyricsBody.trim()
  return {
    provider: "musixmatch",
    track,
    type: "static",
    synced: false,
    instrumental: false,
    lines: plain.split(/\r?\n/).map((text) => ({ startTime: null, endTime: null, text })),
    lrc: null,
    plain,
    source,
    attribution,
  }
}
