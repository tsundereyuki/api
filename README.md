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

How a provider is chosen (`pick`, or `LYRICS_PICK` in the environment):

- **`best`** (default): your custom files win when they have the song. Otherwise every other provider is asked at the same time, and the best-timed lyrics are returned: word by word, then line by line, then unsynced. A tie goes to the provider listed first. `attempts` lists each provider with the timing it found (`type`) and marks the one returned with `selected: true`.
- **`first`**: providers are tried one at a time, in order, and the first with lyrics wins. This is quicker and makes fewer requests.

The providers, in their default order:

1. **Custom files**: `.lrc` and Lyricsfile `.yaml` files in `LYRICS_DIR` (default `./lyrics`), searched recursively. They come first, so your own file always wins over an online result.
2. **Unison** (unison.boidu.dev, the Better Lyrics store): no key. TTML is preferred (word timing, duet sides, background vocals); LRC is used when no TTML is found; plain text is skipped. A result more than 4s off `duration` is rejected.
3. **LRCLIB** (lrclib.net): no setup. Uses word timing when the upload has it.
4. **lrc.red**: no key. Requests send `User-Agent: yuki-api/1.0`, plus `LRC_RED_CONTACT_EMAIL` when set (`yuki-api/1.0 (you@example.com)`), as lrc.red asks clients to say who they are. Most songs have word timing.
5. **Spicy Lyrics**: needs a server secret key from [developers.spicylyrics.org](https://developers.spicylyrics.org/docs) in `SPICYLYRICS_API_KEY` (keys are invite-only). The song is found with their track search, and only an `exact` match is used. Pass `spotifyId` (a Spotify id, ISRC or Apple Music id) to skip the search.
6. **Musixmatch**: uses the desktop app API. Set `MUSIXMATCH_USER_TOKEN`; an anonymous token often gets decoy results, which are rejected.
7. **NetEase Cloud Music** (music.163.com): no key. Word-timed YRC when the song has it, else LRC. Only a hit whose title and a credited artist match, within 4s of `duration`, is used.
8. **QQ Music** (y.qq.com): no key. Word-timed QRC (decrypted locally; QQ uses its own triple-DES variant), else LRC. Same matching as NetEase.
9. **KuGou Music** (kugou.com): no key. Word-timed KRC (decrypted locally), else LRC. Same matching as NetEase.

Your custom files are always searched first, then the online providers. `LYRICS_PROVIDERS` is optional: leave it out to use every online provider in the order above, or set it to choose and order them (e.g. `lrcred,unison,netease`; custom is added in front for you). Per request, `provider` picks exactly which providers to use, e.g. `/v3/lyrics?songName=Lemon&provider=netease,qqmusic,kugou`. When it lists `custom`, custom is still searched first.

Lyrics found are cached in two places. They stay in memory for an hour, and they're saved as JSON files in `LYRICS_CACHE_DIR` (default `./lyrics_cache`), one per search, so repeat requests are answered without asking any provider, even after a restart. Files are used for `LYRICS_CACHE_TTL_DAYS` days (default 30), and expired ones are cleared once a day. Misses are only kept in memory, for 5 minutes, so lyrics added to a provider later are found. `nocache=1` skips both caches for a request but still saves what it finds. `LYRICS_CACHE_DIR=off` turns the file cache off. In Docker, mount the folder as a volume (e.g. `-v ./lyrics_cache:/app/lyrics_cache`) to keep it across container rebuilds.

Masked words (`b***h`, `****`) are restored by default (`uncensor=false` or `LYRICS_UNCENSOR=false` turns this off). A masked line is matched against the other providers' copies of it to get the words back. Failing that, a partly masked word is filled from a list of common masked words when exactly one fits. A mask nothing explains is left as it is. With `pick=best`, an unmasked copy wins over a masked one with the same timing.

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

## Background videos

WebM background videos for songs, downloaded by the background downloader (`src/lib/bgdl/`) and served by the API.

```text
data/                                  (BACKGROUND_DATA_DIR, default ./data)
├── background_use.json                your selection (one object, or a list with one per song); the API never writes it (BACKGROUND_USE_FILE overrides)
├── background_auto.json               the downloader's pick for the current song (BACKGROUND_AUTO_FILE overrides)
├── additional_allowed_channel.json    extra YouTube channels you trust (optional; see below)
├── Normal Song - Artist.webm
└── pjsk/
    ├── 2dmv/Song Name - Artist.webm
    └── 3dmv/Song Name - Artist.webm
```

### `GET /v3/background`

Streams a background as `video/webm` with `Content-Disposition: inline`, so it plays in a `<video>` tag.

- `/v3/background?songName=Example&artist=Artist`
- `/v3/background?songName=Example&artist=Leo%2Fneed&pjsk=2dmv`
- `/v3/background?songName=Example&artist=Leo%2Fneed&pjsk=3dmv`

`songName` is the exact Spotify title and `artist` the Spotify artists joined with `", "` (for example `Orangestar, MORE MORE JUMP!`). `pjsk` is `2dmv`, `3dmv`, or left out; anything else is a 400. The API finds the file and redirects (`302`, never cached) to the file's own URL, `/v3/background/file/{version}/{2dmv|3dmv|normal}/{file name}`. The version is the file's size and modification time, so a replaced file gets a new URL and an old one redirects to it; each URL is cached for good (`Cache-Control: public, max-age=31536000, immutable`), and because it ends in `.webm` or `.mp4`, Cloudflare caches it at the edge by default, so only the first viewer waits on this server. Range requests (seeking) get `206 Partial Content`; `ETag` and `Last-Modified` allow cheap revalidation. A background that has not been downloaded is a 404. Only files inside the data folder are served: the query is turned into a file name (never a path), and symlinks out of the folder are refused.

**File names.** `{song} - {artist}.webm`, with feature credits removed from the song (`DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)` → `DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm`; also `【feat. …】`, `- feat. …`, `ft.`, `featuring`) (an `.mp4` with the same name is served as `video/mp4` when there is no `.webm`), after Unicode NFC normalization; control characters become spaces and runs of whitespace one space; `/ \ : * ? " < > |` become the full-width look-alikes yt-dlp uses (`Leo/need` → `Leo⧸need`); names are cut to 240 UTF-8 bytes. Japanese and other scripts, and all other punctuation, are kept. The API and the downloader share one implementation, `src/lib/backgrounds.ts`, checked against `test/fixtures/background-filenames.json`. When no file has the exact name, a file for the same song is still found if its artists are written differently: another order or case, or an artist more or less (`Hug me - Algorhythm Project, KARU.webm` for `Karu, Algorhythm Project`). It must share at least one artist; the file sharing the most wins.

### `GET /v3/usebg`

Returns `background_use.json`, read from disk on every request (no caching, `Cache-Control: no-store`), so edits show up immediately without a restart:

```json
{ "song": "DAYBREAK FRONTLINE", "artists": "Orangestar, MORE MORE JUMP!", "pjsk_mvtype": "2dmv", "offset": 3 }
```

`offset` (optional, seconds, 0–3600) skips the start of the video, for example an intro; clients start playback there and loop back to it. It is returned as `0` when not set, and kept while the downloader selects the same song again. `pjsk_mvtype` is `2dmv`, `3dmv`, or `""`/`null` for a normal song. Empty `song` and `artists` mean nothing is selected. Load the video with `/v3/background?songName={song}&artist={artists}&pjsk={pjsk_mvtype}`. A missing file is a 404; a malformed or invalid file (for example one caught mid-edit) is a 503 with no stale data. The downloader replaces the file atomically, so it is never seen half-written.

### Downloader

TypeScript, in `src/lib/bgdl/`. It runs the [yt-dlp](https://github.com/yt-dlp/yt-dlp) binary for the download itself, with FFmpeg and Deno (yt-dlp needs a JavaScript runtime for YouTube); the Docker image includes all three.

```sh
bun run download-bg                      # once, for the track playing now
bun run download-bg --watch 15 -v        # keep following Spotify
bun run download-bg --dry-run            # search only
bun run optimize-bg                      # once: move older WebMs' index to the front (new downloads get this)
```

Or set `BACKGROUND_DOWNLOADER_WATCH=15` and the API runs it in the same process. It uses the API's Spotify login (`SPOTIFY_REFRESH_TOKEN` or the token saved in Redis by `/v2/spotify/login`) and needs `YOUTUBE_API_KEY`. `YT_DLP_PATH` points at yt-dlp when it is not on `PATH`.

1. Reads the track **playing now** from `/me/player/currently-playing`. Only the response's own `item` is used, never recently played history or other titles in the JSON. If nothing is playing, playback is paused (unless `--allow-paused`), or it is an episode or ad, it stops without downloading. The title and artists are logged before any search.
2. **Project SEKAI songs** (a unit such as Leo/need or MORE MORE JUMP!, or a unit character, is credited) are first **identified in pjsk.moe's song list** (`src/lib/bgdl/pjskmoe.ts`): the game's master data at `metadata.pjsk.moe/{jp,en}/master/musics.json` (backup `metadata.exmeaning.com`) plus MoeSekai's alias list. One of the track's titles (Spotify's own, its Japanese and English titles, `config/title_aliases.json`) must equal the game's Japanese or English title (punctuation ignored, so `命に嫌われている。` matches `命に嫌われている`); aliases are used only when no title matches, and two songs with the same title are told apart by the credited lyricist/composer, or refused. The MVs are then searched on YouTube with **the game's Japanese title, then its English title**, and downloaded only from the official channels in `config/official_channels.json` (plus `PJSK_OFFICIAL_CHANNEL_IDS`): [プロジェクトセカイ (JP)](https://www.youtube.com/@pj_sekai_colorfulstage) and [HATSUNE MIKU: COLORFUL STAGE! (global)](https://www.youtube.com/@hatsunemikucolorfulstage). A song that is not in the list yet, or a pjsk.moe outage, falls back to searching with the Spotify titles. Feature credits like `(feat. Hoshino Ichika & Tenma Saki)` are removed from the search title. The **2DMV** comes first: an upload marked 2DMV, or else the first matching upload with no MV marker (some 2DMVs, such as DAYBREAK FRONTLINE's, have none). Then the **3DMV**, which must be marked 3DMV. Fan uploads are ignored because the channel ID must be on the list.
3. **Other songs** come from YouTube, and only from **the artist's own channel**: the channel name, without endings like ` - Topic`, `VEVO`, `Official` or `公式チャンネル`, must equal one of the Spotify artists. Re-uploads, lyric channels, covers (`cover`, `歌ってみた`, `弾いてみた`…) and fan-made videos (`fan made`, `fan MV`, `AMV`, `MMD`…) are never used. On equal title scores the artist's own channel wins over its auto-generated Topic channel (official audio over a still image). A shared channel name counts when one part is the artist (`Ayase / YOASOBI`). A song whose MV is only on another channel (a record label's, for example) is found once that channel is in `additional_allowed_channel.json`.
4. Every result must contain the song's title. Candidates are the Spotify title, the Japanese and English titles Spotify gives for the same track, and `config/title_aliases.json`. Covers, live versions, shorts, remixes and trailers are skipped. If nothing matches, nothing is downloaded: it never falls back to another song.
5. Downloads WebM (VP9 + Opus preferred, other WebM streams next, FFmpeg conversion as a last resort, at most `BACKGROUND_MAX_HEIGHT`, default 1080) into a staging folder, then moves it into place. Existing files, including old `.mp4`s, are never touched or re-downloaded.
6. Updates `background_use.json` only when the chosen file exists and the same track is still playing. For Project SEKAI it picks `PJSK_PREFERRED_MV` (default `2dmv`) and falls back to the other type. The file is written atomically and left alone when unchanged.

**Additional allowed channels.** `data/additional_allowed_channel.json` (`ADDITIONAL_ALLOWED_CHANNELS_FILE` overrides) lists extra YouTube channels you trust, for songs the normal search cannot find. The downloader only reads it, again on every run, so edits apply without a restart; a missing file means no extra channels.

```json
{
  "channels": [
    { "id": "UCxxxxxxxxxxxxxxxxxxxxxx", "name": "Some record label" },
    { "handle": "@somelabel" },
    { "id": "UCyyyyyyyyyyyyyyyyyyyyyy", "name": "Another official Project SEKAI channel", "pjsk": true }
  ]
}
```

Each entry has a channel `id` (`UC…`, 24 characters) or a `handle` (`@name`, resolved through the YouTube API); `name` is only a note. These channels are a **fallback only**: the normal search runs first and accepts only the artist's own channels, and only when it finds nothing are the same queries run on these channels. There, an upload is accepted when its title contains the song and credits one of the artists (covers and fan-made videos are still refused). `"pjsk": true` does the same for Project SEKAI: after the official channels find no 2DMV (or 3DMV), the same queries run on these channels, and an upload must still carry the right MV marker.

**Project SEKAI MV playlists.** Project SEKAI MVs are picked first from the official MV playlists, read with yt-dlp (no API quota): the JP server's [2DMV](https://www.youtube.com/playlist?list=PLiFNg5fXiX32G3fNBC7U02t19zVkHAmdD) and [3DMV](https://www.youtube.com/playlist?list=PLiFNg5fXiX33oJoBNfuq2yO7exoc_9qJW) playlists (the playlist gives the type), and the [global server's](https://www.youtube.com/playlist?list=PLk-RPbe5veVaFIMiSDvM3O998rUTn5lnL) playlist with both (the type comes from "2DMV", "3DMV" or "3D Music Video" in the title). JP comes first on equal matches. When a song is listed more than once, the version crediting the track's unit wins, and "Another ver." uploads are skipped unless the song is one. Gameplay videos are never picked: a title with a difficulty (`easy`, `normal`, `hard`, `expert`, `master`, `append`, in any case) is refused unless the word is part of the song's name. The playlists are saved in `data/.cache/playlists/` and read again every `PJSK_PLAYLIST_REFRESH_HOURS` (default 6); `PJSK_PLAYLISTS` (`{id}:2dmv,{id}:3dmv,{id}:mixed`) replaces them. When an MV is not in the playlists, the channel upload lists and then the search below are used.

**Saving the search quota.** A Google Cloud project gets only 100 YouTube searches a day ("Search queries per day"), but 10,000 units for other requests. So searching is avoided where it can be:
- Project SEKAI MVs, and the channels in `additional_allowed_channel.json`, are picked from each channel's full upload list instead of searched. The list is read once through the uploads playlist (1 unit per 50 videos, no search quota), saved in `data/.cache/uploads/`, and refreshed every `YOUTUBE_UPLOADS_REFRESH_HOURS` (default 6), reading only the newest pages. The searches below run only when a list cannot be read.
- Normal songs are searched with yt-dlp (`ytsearch`), which uses no API quota. Only a channel marked verified on YouTube counts as the artist's own, and concert recordings (`2023.12.01@venue`, "tour", "arena") and subtitled re-uploads are refused. A collaboration upload is shown in search results as `{channel} and 2 more`, without its channel id or badge, so for the first few the real uploader is read from the video page (still no quota). An official MV on a small unverified channel (for example `@fromILLUSION` for ILLUSION's MVs) is found once that channel is in `additional_allowed_channel.json`. The API search is the backup when yt-dlp fails. yt-dlp reads YouTube's own search page, so it can stop working when YouTube changes it, until yt-dlp is updated.
- When only the daily search quota runs out, upload lists are still read.

**Searches.** Queries are short and tried one at a time, stopping at the first confident match. Normal songs: `{title} {artist1} {artist2} official mv` (the first two artists), `{title} {artist1} official mv`, the same two without `official mv`, then alternative titles. Project SEKAI songs found in pjsk.moe: `{JP title} 2DMV`, `{EN title} 2DMV`, `{JP title} プロセカ 2DMV`, `{JP title}`, `{EN title}` (the same for 3DMV); otherwise `{title} 2DMV`, `{title} Project SEKAI 2DMV`, `{title} プロセカ 2DMV`, `{title} {unit}`, `{title}`, then alternative titles. Each query is tried on each official channel in turn, and the search stops at the first confident match, so a hit on the JP channel costs one search. A result is scored on its song title alone (unit, artist and character names and MV labels are ignored), must come from an official channel, and must carry the right MV marker. All YouTube calls go through one client that caches results (24 h; empty results 6 h), shares identical concurrent searches, waits `YOUTUBE_MIN_INTERVAL_MS` between requests, and retries HTTP 429 with exponential backoff and jitter (honouring `Retry-After`, at most `YOUTUBE_MAX_RETRIES` times). When the daily quota runs out it sends no more requests until the reset at midnight Pacific time. A search that fails is reported as `search_failed` or `quota_exceeded`, never as "no MV", and that track is retried later.

### Logging

Every request is logged with method, path, query, status and duration; secret-looking query values (`code`, `token`, `key`, `secret`…) are replaced with `[redacted]` and no headers except `Range` are logged. Set `VERBOSE_LOGGING=true` (or `LOG_LEVEL=debug`) for details: background lookups, Range handling, `background_use.json` reads and Spotify API calls. Warnings and errors are always shown. The downloader logs through the same logger (`-v` also enables debug).
