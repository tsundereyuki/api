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
