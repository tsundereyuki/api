/**
 * A channel's full upload list, read from its uploads playlist instead of searching.
 *
 * Searching costs 100 units and one of the 100 "Search queries per day"; a page of 50 uploads
 * costs 1 unit and no search quota. The list is kept in data/.cache/uploads/{channelId}.json, so
 * a restart does not read it again: after the first full read, a refresh (every
 * YOUTUBE_UPLOADS_REFRESH_HOURS, default 6) reads only the newest pages until it reaches a video
 * it already has. When a refresh fails, the saved list is used as it is.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { getBackgroundDataDir } from "../backgrounds"
import { createLogger } from "../logger"
import type { Video } from "./match"

const log = createLogger("Uploads")

/** Stops a runaway read: 400 pages is 20,000 videos (400 units). */
const MAX_PAGES = 400

export type UploadsPageFn = (channelId: string, pageToken?: string) => Promise<{ videos: Video[]; next: string | null }>

interface Saved {
  version: 1
  channelId: string
  fetchedAt: number
  videos: Video[]
}

export interface UploadsCacheOptions {
  dir?: string
  refreshMs?: number
  now?: () => number
}

export class UploadsCache {
  private readonly dir: string
  private readonly refreshMs: number
  private readonly now: () => number
  private readonly memory = new Map<string, Saved>()
  private readonly inFlight = new Map<string, Promise<Video[]>>()

  constructor(
    private readonly page: UploadsPageFn,
    opts: UploadsCacheOptions = {},
  ) {
    this.dir = opts.dir ?? join(getBackgroundDataDir(), ".cache", "uploads")
    this.refreshMs = opts.refreshMs ?? Number(process.env.YOUTUBE_UPLOADS_REFRESH_HOURS || 6) * 3600_000
    this.now = opts.now ?? Date.now
  }

  private file(channelId: string): string {
    return join(this.dir, `${channelId.replace(/[^\w-]/g, "_")}.json`)
  }

  private async readSaved(channelId: string): Promise<Saved | null> {
    const mem = this.memory.get(channelId)
    if (mem) return mem
    try {
      const data = JSON.parse(await readFile(this.file(channelId), "utf8"))
      if (data?.version === 1 && data.channelId === channelId && Array.isArray(data.videos)) {
        this.memory.set(channelId, data)
        return data
      }
    } catch {}
    return null
  }

  private async save(saved: Saved): Promise<void> {
    this.memory.set(saved.channelId, saved)
    try {
      await mkdir(this.dir, { recursive: true })
      const tmp = `${this.file(saved.channelId)}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(saved))
      await rename(tmp, this.file(saved.channelId))
    } catch (err: any) {
      log.warn("Could not save the upload list; it stays in memory", { channelId: saved.channelId, error: err?.message })
    }
  }

  /** Every upload of the channel, newest first. Concurrent callers share one read. */
  async uploads(channelId: string): Promise<Video[]> {
    const pending = this.inFlight.get(channelId)
    if (pending) return pending
    const run = this.load(channelId).finally(() => this.inFlight.delete(channelId))
    this.inFlight.set(channelId, run)
    return run
  }

  private async load(channelId: string): Promise<Video[]> {
    const saved = await this.readSaved(channelId)
    if (saved && this.now() - saved.fetchedAt < this.refreshMs) return saved.videos
    const known = new Set(saved?.videos.map((v) => v.id) ?? [])
    const fresh: Video[] = []
    let token: string | undefined
    let pages = 0
    try {
      do {
        const { videos, next } = await this.page(channelId, token)
        pages++
        let reachedKnown = false
        for (const v of videos) {
          if (known.has(v.id)) {
            reachedKnown = true
            break
          }
          fresh.push(v)
        }
        // A refresh stops at the first video it already has; the first read goes to the end.
        if (reachedKnown) break
        token = next ?? undefined
      } while (token && pages < MAX_PAGES)
    } catch (err: any) {
      if (saved) {
        log.warn("Could not refresh the upload list; using the saved one", { channelId, videos: saved.videos.length, error: err?.message })
        return saved.videos
      }
      throw err
    }
    const videos = [...fresh, ...(saved?.videos ?? [])]
    await this.save({ version: 1, channelId, fetchedAt: this.now(), videos })
    log.info(saved ? "Refreshed the upload list" : "Read the full upload list", { channelId, newVideos: fresh.length, videos: videos.length, pages, units: pages })
    return videos
  }
}
