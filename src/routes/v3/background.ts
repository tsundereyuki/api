import { Elysia, t } from "elysia"
import {
  BackgroundNameError,
  MAX_FIELD_LENGTH,
  PJSK_MV_TYPES,
  findBackground,
  parsePjskType,
  readBackgroundUse,
  getBackgroundAutoFile,
  type BackgroundFile,
  type PjskMvType,
} from "../../lib/backgrounds"
import { createLogger } from "../../lib/logger"

const log = createLogger("Background")

// The project has no @types/bun; Bun.file returns a lazily read Blob, which Response streams.
declare const Bun: { file(path: string): Blob }

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "Accept-Ranges, Content-Range, Content-Length, ETag, Last-Modified",
}
/** Browsers revalidate after a minute (cheap 304 via ETag), so a replaced file shows up quickly. */
const VIDEO_CACHE_CONTROL = "public, max-age=60, must-revalidate"

function jsonError(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ success: false, error, ...extra }), {
    status,
    headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  })
}

export type ByteRange = { start: number; end: number }

/**
 * Parses a single "bytes=" range against a file size.
 * Returns null to serve the whole file (no header, other unit, or several ranges),
 * "unsatisfiable" for a range outside the file, or the inclusive byte range.
 */
export function parseRange(header: string | null, size: number): ByteRange | null | "unsatisfiable" {
  if (!header) return null
  const m = /^\s*bytes\s*=\s*(.+)$/i.exec(header)
  if (!m) return null
  const spec = m[1]!.trim()
  if (spec.includes(",")) return null
  const parts = /^(\d*)\s*-\s*(\d*)$/.exec(spec)
  if (!parts) return null
  const [, a, b] = parts
  if (a === "" && b === "") return null
  if (a === "") {
    const suffix = Number(b)
    if (suffix === 0) return "unsatisfiable"
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(a)
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1)
  if (start >= size || end < start) return "unsatisfiable"
  return { start, end }
}

function etagFor(file: BackgroundFile): string {
  return `W/"${file.size.toString(16)}-${Math.floor(file.mtimeMs).toString(16)}"`
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

function serveFile(request: Request, file: BackgroundFile, headOnly: boolean): Response {
  const etag = etagFor(file)
  const lastModified = new Date(Math.floor(file.mtimeMs / 1000) * 1000).toUTCString()
  const base: Record<string, string> = {
    ...CORS_HEADERS,
    "content-type": file.contentType,
    "content-disposition": contentDisposition(file.name),
    "accept-ranges": "bytes",
    "cache-control": VIDEO_CACHE_CONTROL,
    etag,
    "last-modified": lastModified,
  }

  const ifNoneMatch = request.headers.get("if-none-match")
  if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag.replace(/^W\//, "") || tag.trim() === "*")) {
    log.debug("Background not modified", { file: file.name })
    return new Response(null, { status: 304, headers: base })
  }

  let rangeHeader = request.headers.get("range")
  // If-Range: only honour the range when the client's copy is still current.
  const ifRange = request.headers.get("if-range")
  if (rangeHeader && ifRange && ifRange.replace(/^W\//, "") !== etag.replace(/^W\//, "") && ifRange !== lastModified) {
    log.debug("If-Range does not match; sending the whole file", { file: file.name })
    rangeHeader = null
  }

  const range = parseRange(rangeHeader, file.size)
  if (range === "unsatisfiable") {
    log.info("Range not satisfiable", { file: file.name, range: rangeHeader, size: file.size })
    return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${file.size}` } })
  }

  const blob = Bun.file(file.path)
  if (range) {
    const length = range.end - range.start + 1
    log.debug("Serving partial content", { file: file.name, range: rangeHeader, start: range.start, end: range.end, size: file.size })
    return new Response(headOnly ? null : blob.slice(range.start, range.end + 1), {
      status: 206,
      headers: { ...base, "content-range": `bytes ${range.start}-${range.end}/${file.size}`, "content-length": String(length) },
    })
  }
  log.debug("Serving whole file", { file: file.name, size: file.size })
  return new Response(headOnly ? null : blob, { status: 200, headers: { ...base, "content-length": String(file.size) } })
}

type BackgroundQuery = { songName?: string; artist?: string; pjsk?: string }

function validateQuery(query: BackgroundQuery): { song: string; artist: string; pjsk: PjskMvType | null } | Response {
  const song = query.songName ?? ""
  const artist = query.artist ?? ""
  if (!song.trim()) return jsonError(400, "Query parameter 'songName' is required, e.g. /v3/background?songName=Example&artist=Artist")
  if (!artist.trim()) return jsonError(400, "Query parameter 'artist' is required, e.g. /v3/background?songName=Example&artist=Artist")
  if (song.length > MAX_FIELD_LENGTH || artist.length > MAX_FIELD_LENGTH) {
    return jsonError(400, `'songName' and 'artist' must be at most ${MAX_FIELD_LENGTH} characters`)
  }
  const pjsk = parsePjskType(query.pjsk)
  if (pjsk === undefined) return jsonError(400, `'pjsk' must be one of: ${PJSK_MV_TYPES.join(", ")} (or left out)`)
  return { song, artist, pjsk }
}

async function handleBackground(request: Request, query: BackgroundQuery, headOnly: boolean): Promise<Response> {
  const valid = validateQuery(query)
  if (valid instanceof Response) {
    log.info("Rejected background request", { songName: query.songName, artist: query.artist, pjsk: query.pjsk })
    return valid
  }
  let file: BackgroundFile | null
  try {
    file = await findBackground(valid.song, valid.artist, valid.pjsk)
  } catch (err) {
    if (err instanceof BackgroundNameError) return jsonError(400, `Invalid song or artist: ${err.message}`)
    log.error("Background lookup failed", { error: err })
    return jsonError(500, "Could not look up the background")
  }
  if (!file) {
    return jsonError(404, "Background not found for this song", {
      songName: valid.song,
      artist: valid.artist,
      pjsk: valid.pjsk,
    })
  }
  return serveFile(request, file, headOnly)
}

const backgroundQuery = t.Object({
  songName: t.Optional(t.String({ description: "Exact Spotify song title (URL-encoded)." })),
  artist: t.Optional(
    t.String({ description: "Artist name(s) as the downloader writes them: Spotify artists joined with \", \"." }),
  ),
  pjsk: t.Optional(t.String({ description: "Project SEKAI MV type: 2dmv or 3dmv. Leave out for normal songs." })),
})

export const backgroundRoute = new Elysia({ prefix: "/v3" })
  .get("/background", ({ request, query }) => handleBackground(request, query, false), {
    detail: {
      summary: "Background video",
      description:
        "Streams the background for a song inline: the downloaded WebM (`video/webm`), or an MP4 (`video/mp4`) when there is no WebM. Supports HTTP Range requests for seeking, " +
        "and ETag / Last-Modified revalidation. Files live in `data/{song} - {artist}.webm` (or `.mp4`), or `data/pjsk/{2dmv|3dmv}/…` " +
        "with `pjsk`. Returns 404 when the background has not been downloaded.",
      tags: ["Background"],
    },
    query: backgroundQuery,
  })
  .head("/background", ({ request, query }) => handleBackground(request, query, true), {
    detail: { hide: true },
    query: backgroundQuery,
  })
  .get(
    "/usebg",
    async () => {
      const [result, auto] = await Promise.all([readBackgroundUse(), readBackgroundUse(getBackgroundAutoFile())])
      // background_use.json holds one entry or a list, one per song. Use your entry for the song
      // the downloader last picked (the one playing); for any other song, the automatic pick.
      const yours = result.ok && auto.ok ? result.entries.find((e) => e.song === auto.data.song && e.artists === auto.data.artists) : undefined
      const pick: typeof result = yours
        ? { ok: true, data: yours, entries: [yours] }
        : auto.ok && (result.ok || result.reason === "missing")
          ? auto
          : result
      if (!pick.ok) {
        const result = pick
        if (result.reason === "missing") return jsonError(404, "No background has been selected yet")
        if (result.reason === "unreadable") return jsonError(500, "The background selection could not be read")
        // Malformed or invalid: never fall back to older data.
        return jsonError(503, "The background selection is being updated or is invalid; try again shortly")
      }
      return new Response(JSON.stringify(pick.data), {
        headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      })
    },
    {
      detail: {
        summary: "Selected background",
        description:
          "Returns the selection for the song playing, read fresh on every request: `{ song, artists, pjsk_mvtype, offset }`. " +
          "`background_use.json` may hold one such object or a list of them (one per song); the entry for the playing song is used, " +
          "otherwise the downloader's automatic pick. " +
          "`offset` is the number of seconds to skip at the start of the video (for example an intro), 0 when not set. " +
          "`pjsk_mvtype` is `2dmv`, `3dmv`, or empty/null for a normal song. Empty `song` and `artists` mean nothing is selected. " +
          "Fetch the video with `/v3/background?songName={song}&artist={artists}&pjsk={pjsk_mvtype}`. " +
          "404 when no selection exists; 503 while the file is malformed (for example mid-edit).",
        tags: ["Background"],
      },
    },
  )
