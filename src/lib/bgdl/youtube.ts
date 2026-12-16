/**
 * YouTube Data API v3 search. The key is sent in the X-Goog-Api-Key header, so it never
 * appears in URLs, error messages or logs.
 */
import { readFile } from "node:fs/promises"
import { createLogger } from "../logger"
import type { Video } from "./match"

const log = createLogger("YouTube")
const API_BASE = "https://www.googleapis.com/youtube/v3"

export class YouTubeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "YouTubeError"
  }
}

function apiKey(): string {
  const key = process.env.YOUTUBE_API_KEY || ""
  if (!key) throw new YouTubeError("Set YOUTUBE_API_KEY in .env")
  return key
}

async function apiGet(endpoint: string, params: Record<string, string>): Promise<any> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}/${endpoint}?${new URLSearchParams(params)}`, {
      headers: { "X-Goog-Api-Key": apiKey(), Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err: any) {
    if (err instanceof YouTubeError) throw err
    throw new YouTubeError(`YouTube request failed: ${err?.name || "network error"}`)
  }
  if (!res.ok) {
    let reason = ""
    try {
      reason = (await res.json())?.error?.errors?.[0]?.reason || ""
    } catch {}
    throw new YouTubeError(`YouTube ${endpoint} failed (HTTP ${res.status}${reason ? `, ${reason}` : ""})`)
  }
  return res.json()
}

export async function searchYouTube(query: string, channelId: string | null, maxResults = 25): Promise<Video[]> {
  const params: Record<string, string> = { part: "snippet", type: "video", q: query, maxResults: String(maxResults), safeSearch: "none" }
  if (channelId) params.channelId = channelId
  log.info("YouTube search", { q: query, channel: channelId ?? "any" })
  const data = await apiGet("search", params)
  const videos: Video[] = []
  for (const item of data?.items ?? []) {
    const id = item?.id?.videoId
    if (!id) continue
    videos.push({ id, title: item.snippet?.title ?? "", channelId: item.snippet?.channelId ?? "", channelTitle: item.snippet?.channelTitle ?? "" })
  }
  videos.slice(0, 10).forEach((v, i) => log.debug(`  result ${i + 1}`, { title: v.title, id: v.id, channel: v.channelTitle, channelId: v.channelId }))
  log.info("YouTube search results", { count: videos.length })
  return videos
}

/**
 * Channel IDs trusted for Project SEKAI MVs: entries of the config file ("id", or "handle"
 * resolved through the API) plus PJSK_OFFICIAL_CHANNEL_IDS.
 */
export async function loadOfficialChannels(file: string, resolveHandles = true): Promise<string[]> {
  const ids = new Set((process.env.PJSK_OFFICIAL_CHANNEL_IDS || "").split(",").map((s) => s.trim()).filter(Boolean))
  let config: any = {}
  try {
    config = JSON.parse(await readFile(file, "utf8"))
  } catch (err: any) {
    if (err?.code === "ENOENT") log.warn("Official channel list not found")
    else throw new YouTubeError(`official_channels.json is not valid JSON: ${err?.message}`)
  }
  for (const entry of Array.isArray(config.pjsk) ? config.pjsk : []) {
    if (entry?.id) ids.add(String(entry.id).trim())
    else if (entry?.handle && resolveHandles) {
      try {
        const data = await apiGet("channels", { part: "id", forHandle: String(entry.handle) })
        const id = data?.items?.[0]?.id
        if (id) ids.add(id)
        else log.warn("Channel handle does not exist", { handle: entry.handle })
      } catch (err: any) {
        log.warn("Could not resolve channel handle", { handle: entry.handle, error: err?.message })
      }
    }
  }
  log.debug("Official Project SEKAI channels", { ids: [...ids].sort() })
  return [...ids].sort()
}
