import { Elysia, redirect, t } from "elysia"
import { websocket } from "elysia/websocket"
import { SpotifyStatusStream } from "../../lib/spotify-status-stream"
import { backgroundsVersion, stopBackgroundScan } from "../../lib/background-scan"
import type { SpotifyCurrentlyPlaying } from "../../types/spotify"
import {
  SpotifyApiError,
  SpotifyAuthError,
  SpotifyConfigError,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  getCurrentlyPlaying,
  getRecentlyPlayed,
  getSpotifyClientId,
  getStoredRefreshToken,
  resolveRedirectUri,
} from "../../lib/spotify"

const detail = (summary: string, description: string, tags = ["Spotify"]) => ({
  detail: { summary, description, tags },
})

function handleError(err: any, set: { status?: number | string }) {
  if (err instanceof SpotifyConfigError) {
    set.status = 503
    return { success: false, error: err.message }
  }
  if (err instanceof SpotifyAuthError) {
    set.status = 401
    return {
      success: false,
      error: err.message,
      loginUrl: "/v2/spotify/login",
    }
  }
  if (err instanceof SpotifyApiError) {
    set.status = err.status >= 400 && err.status < 600 ? err.status : 502
    return { success: false, error: err.message }
  }
  set.status = 500
  return { success: false, error: err?.message || "Internal server error" }
}

export function createSpotifyWebSocketRoute(
  readStatus: () => Promise<SpotifyCurrentlyPlaying> = () => getCurrentlyPlaying(true),
  intervalMs = 3000,
) {
  const stream = new SpotifyStatusStream(async () => {
    try {
      // backgroundsVersion changes when the once-a-minute check finds new background files.
      return { success: true, data: { ...(await readStatus()), backgroundsVersion: backgroundsVersion() } }
    } catch (err) {
      return { ...handleError(err, {}), success: false }
    }
  }, intervalMs)

  return new Elysia()
    .use(websocket())
    .ws("/ws/spotify", {
      open(ws) { stream.connect(ws) },
      close(ws) { stream.disconnect(ws.id) },
      maxPayloadLength: 1024,
      backpressureLimit: 64 * 1024,
      closeOnBackpressureLimit: true,
      ...detail(
        "Spotify playback status (WebSocket)",
        "Connect with WebSocket to receive { success: true, data } snapshots immediately and every three seconds. " +
        "Uses the same data as /v2/spotify/now-playing. Errors are sent as { success: false, error, loginUrl? }; " +
        "the connection stays open and retries automatically. No client messages are required. Requires the Bun server.",
      ),
    })
    .onStop(() => { stream.stop(); stopBackgroundScan() })
}

export const spotifyRoute = new Elysia({ prefix: "/v2/spotify" })
  .get(
    "",
    {
      ...detail(
        "Spotify Overview",
        "Returns the currently playing song if authorized, or authentication status with login link.",
      ),
      query: t.Object({
        nocache: t.Optional(t.String({ description: "Set to 'true' to bypass in-memory cache" })),
      }),
    },
    async ({ query, set }) => {
      const clientId = getSpotifyClientId()
      if (!clientId) {
        set.status = 503
        return {
          success: false,
          error: "Spotify client credentials not configured. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env",
        }
      }

      const refreshToken = await getStoredRefreshToken()
      if (!refreshToken) {
        return {
          success: true,
          authorized: false,
          message: "Spotify integration is ready but not authorized. Visit /v2/spotify/login to authenticate.",
          loginUrl: "/v2/spotify/login",
          endpoints: {
            nowPlaying: "/v2/spotify/now-playing",
            ws: "/ws/spotify",
            recent: "/v2/spotify/recent",
            login: "/v2/spotify/login",
          },
        }
      }

      try {
        const skipCache = query.nocache === "true" || query.nocache === "1"
        const data = await getCurrentlyPlaying(skipCache)
        return {
          success: true,
          authorized: true,
          data,
        }
      } catch (err) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/now-playing",
    {
      ...detail(
        "Get Spotify Currently Playing Song",
        "Returns the user's currently playing track on Spotify. If nothing is playing, returns isPlaying: false with last played track if available.",
      ),
      query: t.Object({
        nocache: t.Optional(t.String({ description: "Set to 'true' to bypass in-memory cache" })),
      }),
    },
    async ({ query, set }) => {
      try {
        const skipCache = query.nocache === "true" || query.nocache === "1"
        const data = await getCurrentlyPlaying(skipCache)
        return { success: true, data }
      } catch (err) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/currently-playing",
    {
      ...detail(
        "Get Spotify Currently Playing Song (Alias)",
        "Alias for /v2/spotify/now-playing.",
      ),
      query: t.Object({
        nocache: t.Optional(t.String({ description: "Set to 'true' to bypass in-memory cache" })),
      }),
    },
    async ({ query, set }) => {
      try {
        const skipCache = query.nocache === "true" || query.nocache === "1"
        const data = await getCurrentlyPlaying(skipCache)
        return { success: true, data }
      } catch (err) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/recent",
    {
      ...detail("Get Spotify Recently Played Tracks", "Returns recently played tracks from Spotify."),
      query: t.Object({
        limit: t.Optional(t.String({ description: "Number of tracks to return (default 10)" })),
      }),
    },
    async ({ query, set }) => {
      try {
        const limit = query.limit ? Number(query.limit) : 10
        const data = await getRecentlyPlayed(limit)
        return { success: true, data }
      } catch (err) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/login",
    detail("Spotify OAuth Login", "Redirects to Spotify to authorize access to currently playing track."),
    ({ request, redirect: redir, set }) => {
      try {
        const redirectUri = resolveRedirectUri(request)
        const authUrl = buildAuthorizeUrl(redirectUri)
        return redir(authUrl, 302)
      } catch (err: any) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/auth/login",
    detail("Spotify OAuth Login (Alias)", "Alias for /v2/spotify/login."),
    ({ request, redirect: redir, set }) => {
      try {
        const redirectUri = resolveRedirectUri(request)
        const authUrl = buildAuthorizeUrl(redirectUri)
        return redir(authUrl, 302)
      } catch (err: any) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/callback",
    {
      ...detail("Spotify OAuth Callback", "Exchanges Spotify authorization code for access and refresh tokens."),
      query: t.Object({
        code: t.Optional(t.String({ description: "Authorization code returned by Spotify" })),
        error: t.Optional(t.String({ description: "Error returned by Spotify" })),
      }),
    },
    async ({ request, query, set }) => {
      const code = query.code
      const error = query.error

      if (error) {
        set.status = 400
        return { success: false, error: `Spotify authorization failed: ${error}` }
      }

      if (!code) {
        set.status = 400
        return { success: false, error: "Missing authorization code" }
      }

      try {
        const redirectUri = resolveRedirectUri(request)
        const tokens = await exchangeCodeForTokens(code, redirectUri)

        return {
          success: true,
          message: "Spotify authorized successfully! Your currently playing song is now live at /v2/spotify/now-playing.",
          refreshToken: tokens.refresh_token,
          tip: "To persist your session across restarts without Redis, you can also add this refresh token to your .env: SPOTIFY_REFRESH_TOKEN=" + (tokens.refresh_token || ""),
        }
      } catch (err: any) {
        return handleError(err, set)
      }
    },
  )
  .get(
    "/auth/callback",
    {
      ...detail("Spotify OAuth Callback (Alias)", "Alias for /v2/spotify/callback."),
      query: t.Object({
        code: t.Optional(t.String({ description: "Authorization code returned by Spotify" })),
        error: t.Optional(t.String({ description: "Error returned by Spotify" })),
      }),
    },
    async ({ request, query, set }) => {
      const code = query.code
      const error = query.error

      if (error) {
        set.status = 400
        return { success: false, error: `Spotify authorization failed: ${error}` }
      }

      if (!code) {
        set.status = 400
        return { success: false, error: "Missing authorization code" }
      }

      try {
        const redirectUri = resolveRedirectUri(request)
        const tokens = await exchangeCodeForTokens(code, redirectUri)

        return {
          success: true,
          message: "Spotify authorized successfully! Your currently playing song is now live at /v2/spotify/now-playing.",
          refreshToken: tokens.refresh_token,
          tip: "To persist your session across restarts without Redis, you can also add this refresh token to your .env: SPOTIFY_REFRESH_TOKEN=" + (tokens.refresh_token || ""),
        }
      } catch (err: any) {
        return handleError(err, set)
      }
    },
  )

export const spotifyRedirects = new Elysia()
  .get("/api/v2/spotify", ({ request, redirect }) => redirect(`/v2/spotify${new URL(request.url).search}`, 308))
  .get("/api/v2/spotify/*", ({ params, request, redirect }) => redirect(`/v2/spotify/${params["*"]}${new URL(request.url).search}`, 308))
