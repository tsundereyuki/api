# Personal API

Install dependencies with `bun install`, configure `.env` using `.env.example`, then run `bun run dev` (or `bun start`). API documentation is available at `/docs` (redirects to https://yuki.in.th/docs/apiref), and the raw OpenAPI spec at `/openapi.json` or `/openapi.yaml`.

REST endpoints use `/v2`, including `/v2/spotify` and `/v2/lastfm`. Older `/api/v2/spotify` and `/api/v2/lastfm` HTTP URLs redirect to `/v2`, preserving query parameters. WebSocket endpoints use `/ws/{service}`.

When migrating Spotify OAuth, update `SPOTIFY_REDIRECT_URI` and the redirect URI registered in your Spotify app to `https://your-api.example/v2/spotify/callback`.

## Realtime Discord profile and status

Connect to **`/ws/discord`** for the first configured Discord user. Use **`/ws/discord?target=user2`** for the second user, or **`/ws/discord?target=helper`** for a bot configured with the alias `helper`.

The server sends `{ "success": true, "data": ... }` with the same full profile and presence payload as `/v2/discord/user/1`: username, avatar, badges, online status, custom status, activities, Spotify activity, device presence, and timestamps. After the initial cached snapshot, updates are pushed through the existing Discord bot and Redis Pub/Sub feed whenever the profile or presence changes. No client messages are required.

Unknown or unconfigured targets receive HTTP 404 before the connection upgrades. Missing cached data or a failed cache read produces `{ "success": false, "error": "..." }`; the connection remains open for future live updates. Requires the configured Discord bot, tracked users, and Redis used by the existing Discord endpoints.

## Realtime Spotify status

Connect to **`/ws/spotify`** using WebSocket. The server sends a status snapshot on connection and polls Spotify every three seconds while clients are connected. All clients on a server share one poll; slow requests never overlap. A newly connected client receives the latest snapshot if one is already available.

```js
const url = new URL('/ws/spotify', 'https://your-api.example');
url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
const socket = new WebSocket(url);

socket.onmessage = ({ data }) => {
  const status = JSON.parse(data);
  if (status.success) {
    console.log(status.data.isPlaying, status.data.track);
  } else {
    console.error(status.error, status.loginUrl);
  }
};

// Call socket.close() when the component or page no longer needs updates.
```

Success messages use `{ "success": true, "data": ... }`, with the same playback data as `/v2/spotify/now-playing`: `isPlaying`, `track`, `progressMs`, `device`, `startedAt`, `endsAt`, `contextType`, `contextUrl`, and optional `lastPlayed`. Pausing or stopping playback produces a snapshot with `isPlaying: false`. Clients can use the timestamps to animate playback progress between updates.

Errors use `{ "success": false, "error": "..." }`; authorization errors also include `loginUrl`. The connection remains open and polling retries automatically, so authorizing Spotify can restore updates without reconnecting. Clients do not need to send messages. Reconnect from the client after a network disconnect.

This public endpoint shows the server owner's connected Spotify account, using the existing Spotify credentials and OAuth login at `/v2/spotify/login`. It requires the persistent Bun server (`bun start` or Docker) and a host or reverse proxy that supports WebSocket upgrades. The Vercel serverless deployment does not serve persistent WebSocket connections. Use `wss://` when accessing the API over HTTPS.

Run checks with `bun test` and `bun x tsc --noEmit`.

## Lyrics search

`GET /v3/lyrics?songName=<title>&artist=<artist>` returns lyrics as JSON.

**Auto-get from Spotify:** plain `GET /v3/lyrics` returns lyrics for the track playing on your connected Spotify account (log in once at `/v2/spotify/login`), or the last played track when nothing is playing. It is on by default; `?autoget=false` turns it off, and then `songName` is required. A request with `songName` always searches that song. Auto-get responses also include `nowPlaying`:

```json
"nowPlaying": {
  "isPlaying": true,
  "current": true,
  "progressMs": 63120,
  "startedAt": 1797144700000,
  "endsAt": 1797144961013,
  "currentLine": 14,
  "track": { "id": "…", "name": "夜に駆ける", "artist": "YOASOBI", "album": "THE BOOK", "durationMs": 261013, "cover": "…", "url": "…" }
}
```

`currentLine` is the index into `data.lines` being sung at `progressMs` (`null` before the first line or for unsynced lyrics). `current: false` means nothing is playing and the last played track was used.

Providers are tried in this order, and the first one with lyrics wins:

1. **Custom files**: `.lrc` and Lyricsfile `.yaml` files in `LYRICS_DIR` (default `./lyrics`), searched recursively. They come first, so your own file always wins over an online result.
2. **LRCLIB** (lrclib.net): no setup. Uses word timing when the upload has it.
3. **lrc.red**: no key. Requests send `User-Agent: yuki-api/1.0`, plus `LRC_RED_CONTACT_EMAIL` when set (`yuki-api/1.0 (you@example.com)`), as lrc.red asks clients to say who they are. Most songs have word timing.
4. **Spicy Lyrics**: needs a server secret key from [developers.spicylyrics.org](https://developers.spicylyrics.org/docs) in `SPICYLYRICS_API_KEY` (keys are invite-only). The song is found with their track search, and only an `exact` match is used. Pass `spotifyId` (a Spotify id, ISRC or Apple Music id) to skip the search.
5. **Musixmatch**: uses the desktop app API. Set `MUSIXMATCH_USER_TOKEN`; an anonymous token often gets decoy results, which are rejected.

Change the default order with `LYRICS_PROVIDERS` (e.g. `lrcred,lrclib,custom`), or per request with `provider`.

Query parameters: `songName` (alias `q`; required only with `autoget=false`), `autoget` (`true` by default), `artist`, `album`, `duration` (seconds), `spotifyId`, `provider` (a comma-separated subset and order, e.g. `provider=custom,lrclib`), and `nocache=true`.

Titles and artists can be in any language or script: Thai, English, Japanese, Korean, Traditional and Simplified Chinese, and others. URL-encode them, e.g. `/v3/lyrics?songName=%E5%A4%9C%E3%81%AB%E9%A7%86%E3%81%91%E3%82%8B&artist=YOASOBI`. Matching ignores case, punctuation, full-width and half-width forms, and `(feat. …)` suffixes. The API does not convert between Traditional and Simplified Chinese, so in custom files list other spellings under `aliases`.

The response looks like this. Times are in milliseconds:

```json
{
  "success": true,
  "data": {
    "provider": "lrcred",
    "track": { "title": "夜に駆ける", "artist": "YOASOBI", "album": "THE BOOK", "duration": 261.013, "isrc": "JPP301900716", "language": "ja" },
    "type": "syllable",
    "synced": true,
    "instrumental": false,
    "lines": [
      {
        "startTime": 789,
        "endTime": 5392,
        "timestamp": "[00:00.79]",
        "text": "沈むように溶けてゆくように",
        "syllables": [{ "text": "沈", "startTime": 789, "endTime": 1254, "isPartOfWord": true }]
      }
    ],
    "lrc": "[00:00.79]沈むように溶けてゆくように\n...",
    "plain": "沈むように溶けてゆくように\n...",
    "script": "japanese",
    "source": "https://lrc.red/s/JPP301900716",
    "attribution": { "provider": "lrc.red", "url": "https://lrc.red/s/JPP301900716" }
  },
  "query": { "songName": "夜に駆ける", "artist": "YOASOBI", "script": "japanese" },
  "attempts": [{ "provider": "lrclib", "status": "not_found" }, { "provider": "lrcred", "status": "found" }],
  "cached": false
}
```

- `timestamp` is the line's LRC time tag (`[mm:ss.xx]`), the same as in front of the line in an `.lrc` file. It is `null` for unsynced lyrics. With a custom `[offset:]`, it shows the adjusted time.
- `type` is `syllable` (lines carry word or syllable timing in `syllables`, and `background` vocals from Spicy Lyrics), `line`, or `static` (unsynced, so `startTime` is `null`). `isPartOfWord: true` means the next syllable continues the same word with no space.
- `attribution` is what to credit alongside the lyrics. **Show it wherever the lyrics appear**: Spicy Lyrics' terms require the provider name, plus links to `uploader` and `maker` for community syncs, and lrc.red asks for a link back.
- `attempts` shows what each provider returned: `found`, `not_found`, `skipped` (not configured), or `error`. When nothing is found the status is 404, or 502 if every provider failed with an error.

### Custom lyrics files

`.lrc` files take their title and artist from the `[ti:]` and `[ar:]` tags, or from a file name like `Artist - Title.lrc`.

`.yaml` files use the [Lyricsfile](https://lrclib.net/lyricsfile) format, the same one LRCLIB and lrc.red serve, so you can save `https://lrc.red/s/<ISRC>.lyricsfile.yaml` straight into the folder:

```yaml
version: '1.0'
metadata:
  title: ทางของฝุ่น
  artist: Atom ชนกันต์
  album: Gram
  duration_ms: 262000
  language: th
  instrumental: false
  # Optional extension, ignored by other tools: other spellings to match
  aliases: [Tang Khong Foon]          # e.g. romanized, 繁體 / 简体
  artist_aliases: [Atom Chanakan]
lines:
  - text: first line
    start_ms: 15200
    end_ms: 19800
    words:                            # optional; keep the trailing space on each word
      - { text: 'first ', start_ms: 15200, end_ms: 16000 }
      - { text: line, start_ms: 16000, end_ms: 19800 }
  - text: second line
    start_ms: 19800
plain: |                              # optional plain-text copy
  first line
  second line
```

Leave out `start_ms` for unsynced lyrics. Several songs can share a file when separated by `---`. New files are picked up within a minute.
