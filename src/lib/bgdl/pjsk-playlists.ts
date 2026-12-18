/**
 * The official Project SEKAI MV playlists, read with yt-dlp (no YouTube API quota).
 *
 * - JP server: one playlist of 2DMVs and one of 3DMVs. The playlist gives the type: the 2DMV
 *   titles carry no marker.
 * - Global server: one playlist with both; the type comes from the title ("2DMV",
 *   "3D Music Video", …).
 *
 * Each playlist is saved in data/.cache/playlists/{id}.json and read again every
 * PJSK_PLAYLIST_REFRESH_HOURS (default 6). When a refresh fails the saved copy is used.
 * PJSK_PLAYLISTS replaces the list: "id:2dmv,id:3dmv,id:mixed".
 */
import { spawn } from "node:child_process"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { getBackgroundDataDir, type PjskMvType } from "../backgrounds"
import { createLogger } from "../logger"
import type { Video } from "./match"

const log = createLogger("PjskPlaylists")

export type PlaylistKind = PjskMvType | "mixed"
export interface PjskPlaylist {
  id: string
  kind: PlaylistKind
  /** The channel that owns the playlist: its entries count as official uploads. */
  channelId: string
  name: string
}

const JP = "UCdMGYXL38w6htx6Yf9YJa-w"
const GLOBAL = "UCeWCjteIDYK34E7bCZBTcLA"

/** JP first: on equal title matches the JP upload wins. */
export const DEFAULT_PJSK_PLAYLISTS: PjskPlaylist[] = [
  { id: "PLiFNg5fXiX32G3fNBC7U02t19zVkHAmdD", kind: "2dmv", channelId: JP, name: "JP 2DMV" },
  { id: "PLiFNg5fXiX33oJoBNfuq2yO7exoc_9qJW", kind: "3dmv", channelId: JP, name: "JP 3DMV" },
  { id: "PLk-RPbe5veVaFIMiSDvM3O998rUTn5lnL", kind: "mixed", channelId: GLOBAL, name: "Global MVs" },
]

/** "id:2dmv,id:3dmv,id:mixed[:UC…]" → playlists; invalid entries are skipped. */
export function parsePlaylistsEnv(raw: string | undefined): PjskPlaylist[] | null {
  if (!raw?.trim()) return null
  const out: PjskPlaylist[] = []
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [id, kind, channel] = part.split(":")
    if (!id || !/^PL[\w-]{10,}$/.test(id) || !(kind === "2dmv" || kind === "3dmv" || kind === "mixed")) {
      log.warn("Skipping an invalid PJSK_PLAYLISTS entry (expected {playlist id}:{2dmv|3dmv|mixed})", { entry: part })
      continue
    }
    out.push({ id, kind, channelId: channel || JP, name: id })
  }
  return out
}

/** Entries of `yt-dlp --flat-playlist --dump-single-json {playlist}`; deleted and private videos are skipped. */
export function parsePlaylist(json: any, playlist: PjskPlaylist): Video[] {
  const entries = json?.entries
  if (!Array.isArray(entries)) throw new Error("yt-dlp returned no playlist entries")
  const out: Video[] = []
  for (const e of entries) {
    if (typeof e?.id !== "string" || typeof e?.title !== "string") continue
    if (/^\[(?:private|deleted) video\]$/i.test(e.title)) continue
    out.push({
      id: e.id,
      title: songFirst(e.title),
      // The playlist is the official channel's own: every entry counts as its upload.
      channelId: playlist.channelId,
      channelTitle: String(e.channel ?? json.channel ?? ""),
      ...(playlist.kind === "mixed" ? {} : { mv: playlist.kind }),
    })
  }
  return out
}

/**
 * Global titles wrap the song: "HATSUNE MIKU: COLORFUL STAGE! - SEKAI by DECO*27 3D Music Video".
 * The song becomes its own part, "SEKAI / by DECO*27 3D Music Video", so the title matches it
 * as well as a JP title does; the MV marker is kept.
 */
export function songFirst(title: string): string {
  const m = title.match(/COLORFUL STAGE!\s*[-–—]\s*(.+?)\s+(by\s+.+)$/i)
  return m ? `${m[1]!.trim()} / ${m[2]}` : title
}

export type PlaylistRunFn = (args: string[]) => Promise<string>

function runYtDlp(args: string[]): Promise<string> {
  const bin = process.env.YT_DLP_PATH || "yt-dlp"
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error("yt-dlp playlist read timed out"))
    }, 180_000)
    child.stdout.on("data", (c: Buffer) => (out += c.toString()))
    child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)))
    child.on("error", (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(`yt-dlp exited with code ${code}: ${err.trim().split("\n").pop() ?? ""}`))
    })
  })
}

interface Saved {
  version: 1
  id: string
  fetchedAt: number
  videos: Video[]
}

export interface PlaylistCacheOptions {
  playlists?: PjskPlaylist[]
  run?: PlaylistRunFn
  dir?: string
  refreshMs?: number
  now?: () => number
}

export class PjskPlaylistCache {
  readonly playlists: PjskPlaylist[]
  private readonly run: PlaylistRunFn
  private readonly dir: string
  private readonly refreshMs: number
  private readonly now: () => number
  private readonly memory = new Map<string, Saved>()
  private readonly inFlight = new Map<string, Promise<Video[]>>()

  constructor(opts: PlaylistCacheOptions = {}) {
    this.playlists = opts.playlists ?? parsePlaylistsEnv(process.env.PJSK_PLAYLISTS) ?? DEFAULT_PJSK_PLAYLISTS
    this.run = opts.run ?? runYtDlp
    this.dir = opts.dir ?? join(getBackgroundDataDir(), ".cache", "playlists")
    this.refreshMs = opts.refreshMs ?? Number(process.env.PJSK_PLAYLIST_REFRESH_HOURS || 6) * 3600_000
    this.now = opts.now ?? Date.now
  }

  /** Every video that can be the given MV type, JP playlists first. Throws only when no playlist could be read. */
  async videos(mv: PjskMvType): Promise<Video[]> {
    const lists = this.playlists.filter((p) => p.kind === mv || p.kind === "mixed")
    const out: Video[] = []
    let read = 0
    let lastError: unknown
    for (const p of lists) {
      try {
        out.push(...(await this.playlist(p)))
        read++
      } catch (err) {
        lastError = err
        log.warn("Could not read a Project SEKAI playlist", { playlist: p.name, error: (err as any)?.message })
      }
    }
    if (lists.length && read === 0) throw lastError ?? new Error("no playlist could be read")
    return out
  }

  private playlist(p: PjskPlaylist): Promise<Video[]> {
    const pending = this.inFlight.get(p.id)
    if (pending) return pending
    const run = this.load(p).finally(() => this.inFlight.delete(p.id))
    this.inFlight.set(p.id, run)
    return run
  }

  private file(id: string): string {
    return join(this.dir, `${id.replace(/[^\w-]/g, "_")}.json`)
  }

  private async load(p: PjskPlaylist): Promise<Video[]> {
    let saved = this.memory.get(p.id) ?? null
    if (!saved) {
      try {
        const data = JSON.parse(await readFile(this.file(p.id), "utf8"))
        if (data?.version === 1 && data.id === p.id && Array.isArray(data.videos)) saved = data
      } catch {}
    }
    if (saved && this.now() - saved.fetchedAt < this.refreshMs) return saved.videos
    let videos: Video[]
    try {
      const raw = await this.run(["--flat-playlist", "--dump-single-json", "--no-warnings", "--ignore-config", "--", `https://www.youtube.com/playlist?list=${p.id}`])
      videos = parsePlaylist(JSON.parse(raw), p)
    } catch (err: any) {
      if (saved) {
        log.warn("Could not refresh a Project SEKAI playlist; using the saved one", { playlist: p.name, videos: saved.videos.length, error: err?.message })
        return saved.videos
      }
      throw err
    }
    const next: Saved = { version: 1, id: p.id, fetchedAt: this.now(), videos }
    this.memory.set(p.id, next)
    try {
      await mkdir(this.dir, { recursive: true })
      const tmp = `${this.file(p.id)}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(next))
      await rename(tmp, this.file(p.id))
    } catch (err: any) {
      log.warn("Could not save a Project SEKAI playlist; it stays in memory", { playlist: p.name, error: err?.message })
    }
    log.info("Read a Project SEKAI playlist", { playlist: p.name, videos: videos.length })
    return videos
  }
}
