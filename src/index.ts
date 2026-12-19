import { Elysia } from "elysia"
import { openapi } from "@elysiajs/openapi"
import * as YAML from "js-yaml"
import { health } from "./routes/health"
import { time } from "./routes/time"
import { socialsRoute } from "./routes/socials"
import { promptpay } from "./routes/promptpay"
import { lastfmRoute, lastfmRedirects } from "./routes/v2/lastfm"
import { spotifyRoute, spotifyRedirects, createSpotifyWebSocketRoute } from "./routes/v2/spotify"
import { lyricsRoute } from "./routes/v3/lyrics"
import { backgroundRoute } from "./routes/v3/background"
import { requestLogger } from "./lib/request-logger"
import { docsPage } from "./docs"
import { materialExpressiveMonochrome } from "./docs/theme"

const app = new Elysia()
  .use(requestLogger)
  .use(
    openapi({
      path: "/_spec",
      provider: "scalar",
      scalar: {
        theme: "none",
        layout: "modern",
        showSidebar: true,
        hideModels: false,
        hideDownloadButton: false,
        hideTestRequestButton: false,
        hideSearch: false,
        searchHotKey: "k",
        defaultHttpClient: {
          targetKey: "shell",
          clientKey: "curl",
        },
        customCss: materialExpressiveMonochrome,
        metaData: {
          title: "Fumi API — Docs & Playground",
          description: "Explore the API, inspect schemas, and send live requests.",
          ogTitle: "Fumi API — Docs & Playground",
          ogDescription: "Explore the API, inspect schemas, and send live requests.",
        },
      },
      documentation: {
        info: {
          title: "Fumi API",
          version: "1.0.0",
          description:
            "A small collection of personal services for presence, music, time, social links, and payments. " +
            "Choose an endpoint, add any parameters, then use **Test Request** to try it live.",
        },
        tags: [
          { name: "Discord", description: "Profiles, presence snapshots, and real-time activity streams." },
          { name: "Last.fm", description: "Now playing, listening history, charts, and profile data." },
          { name: "Spotify", description: "Playback state, listening history, and OAuth utilities." },
          { name: "Lyrics", description: "Synced and plain lyrics search across custom files, Unison, LRCLIB, lrc.red, Spicy Lyrics, Musixmatch, NetEase, QQ Music, and KuGou." },
          { name: "Background", description: "WebM background videos for songs, and the currently selected background." },
          { name: "Utilities", description: "Health, time, social links, and PromptPay helpers." },
        ],
      },
      exclude: { paths: ["/docs", "/playground", "/_spec", "/_spec/json", "/openapi.json", "/openapi.yaml"] },
    }),
  )
  .get("/docs", ({ redirect }) => redirect("https://yuki.in.th/docs/apiref", 302))
  .get("/playground", () => docsPage("playground"))
  .get(
    "/",
    {
      detail: {
        summary: "API overview",
        description: "Lists the available service groups and their primary endpoints.",
        tags: ["Utilities"],
      },
    },
    () => ({
      name: "Fumi's Personal API",
      version: "1.0.0",
      timezone: "Asia/Bangkok",
      endpoints: {
        health: "/health",
        time: "/time",
        socials: "/socials/:name",
        discord: {
          ws: "/ws/discord",
          user1: "/v2/discord/user/1",
          user2: "/v2/discord/user/2",
          bot: "/v2/bot/:alias",
          legacy: "/v2/discord",
          "legacy-nd": "/v2/nd/discord",
        },
        lastfm: {
          root: "/v2/lastfm",
          nowPlaying: "/v2/lastfm/now-playing",
          recent: "/v2/lastfm/recent",
          topTracks: "/v2/lastfm/top-tracks",
          topArtists: "/v2/lastfm/top-artists",
          topAlbums: "/v2/lastfm/top-albums",
          profile: "/v2/lastfm/profile",
        },
        spotify: {
          root: "/v2/spotify",
          nowPlaying: "/v2/spotify/now-playing",
          ws: "/ws/spotify",
          recent: "/v2/spotify/recent",
          login: "/v2/spotify/login",
          callback: "/v2/spotify/callback",
        },
        lyrics: "/v3/lyrics?songName=:song&artist=:artist",
        background: {
          video: "/v3/background?songName=:song&artist=:artist&pjsk=:2dmv|3dmv",
          selected: "/v3/usebg",
        },
        docs: "/docs",
        playground: "/playground",
        openapi: {
          json: "/openapi.json",
          yaml: "/openapi.yaml",
        },
      },
    }),
  )
  .use(health)
  .use(time)
  .use(socialsRoute)
  .use(promptpay)
  .use(lastfmRoute)
  .use(lastfmRedirects)
  .use(spotifyRoute)
  .use(createSpotifyWebSocketRoute())
  .use(spotifyRedirects)
  .use(lyricsRoute)
  .use(backgroundRoute)

const loadSpec = async (): Promise<unknown> => {
  const res = await app.fetch(new Request("http://localhost/_spec/json"))
  return res.json()
}

const specHeaders = { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" }

app
  .get("/openapi.json", async () =>
    new Response(JSON.stringify(await loadSpec(), null, 2), {
      headers: { ...specHeaders, "content-type": "application/json; charset=utf-8" },
    }),
  )
  .get("/openapi.yaml", async () =>
    new Response(YAML.dump(await loadSpec(), { noRefs: true }), {
      headers: { ...specHeaders, "content-type": "application/yaml; charset=utf-8" },
    }),
  )

export default app
