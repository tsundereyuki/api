/**
 * Extra YouTube channels you trust, from data/additional_allowed_channel.json
 * (ADDITIONAL_ALLOWED_CHANNELS_FILE overrides). Use it when the normal search finds nothing,
 * for example a song whose MV is on its record label's channel rather than the artist's:
 *
 *   {
 *     "channels": [
 *       { "id": "UCxxxxxxxxxxxxxxxxxxxxxx", "name": "Some Label" },
 *       { "handle": "@somelabel" },
 *       { "id": "UCyyyyyyyyyyyyyyyyyyyyyy", "name": "Another official channel", "pjsk": true }
 *     ]
 *   }
 *
 * Each entry has an "id" (UC…) or a "handle" (@name, resolved through the YouTube API).
 * These channels are a fallback only: when the normal search (the artist's own channels) finds
 * nothing, the same queries are run on them, and an upload is accepted when its title has the
 * song and an artist. "pjsk": true does the same for Project SEKAI after the official channels
 * find nothing (uploads still need the 2DMV/3DMV marker).
 *
 * The file is read again on every run, so edits apply without a restart. The downloader never
 * writes it; a missing file means no extra channels.
 */
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { getBackgroundDataDir } from "../backgrounds"
import { createLogger } from "../logger"

const log = createLogger("AllowedChannels")

export const ALLOWED_CHANNELS_FILE_NAME = "additional_allowed_channel.json"
const CHANNEL_ID = /^UC[\w-]{22}$/

export interface AllowedChannels {
  /** Channel IDs trusted for normal songs. */
  normal: string[]
  /** Channel IDs also trusted for Project SEKAI MVs. */
  pjsk: string[]
}

export const NO_ALLOWED_CHANNELS: AllowedChannels = { normal: [], pjsk: [] }

export function getAllowedChannelsFile(): string {
  return resolve(process.env.ADDITIONAL_ALLOWED_CHANNELS_FILE || join(getBackgroundDataDir(), ALLOWED_CHANNELS_FILE_NAME))
}

export type ResolveHandleFn = (handle: string) => Promise<string | null>

/**
 * Parses the file's contents. Invalid entries are skipped with a warning; handles are resolved
 * with resolveHandle (skipped when it is not given).
 */
export async function parseAllowedChannels(raw: unknown, resolveHandle?: ResolveHandleFn): Promise<AllowedChannels> {
  const entries: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.channels) ? (raw as any).channels : []
  if (!Array.isArray(raw) && !Array.isArray((raw as any)?.channels)) log.warn(`${ALLOWED_CHANNELS_FILE_NAME} has no "channels" list; ignoring it`)
  const normal = new Set<string>()
  const pjsk = new Set<string>()
  for (const entry of entries) {
    const e = (typeof entry === "string" ? (entry.startsWith("@") ? { handle: entry } : { id: entry }) : entry) as any
    let id: string | null = typeof e?.id === "string" ? e.id.trim() : null
    if (!id && typeof e?.handle === "string" && e.handle.trim()) {
      const handle = e.handle.trim().startsWith("@") ? e.handle.trim() : `@${e.handle.trim()}`
      if (!resolveHandle) {
        log.debug("Handle not resolved (no YouTube access)", { handle })
        continue
      }
      try {
        id = await resolveHandle(handle)
        if (!id) log.warn("Allowed channel handle does not exist", { handle })
      } catch (err: any) {
        log.warn("Could not resolve allowed channel handle", { handle, error: err?.message })
      }
    }
    if (!id) {
      if (!e?.handle) log.warn("Skipping an allowed channel without an id or handle", { entry: JSON.stringify(entry)?.slice(0, 200) })
      continue
    }
    if (!CHANNEL_ID.test(id)) {
      log.warn("Skipping an invalid channel id (expected UC followed by 22 characters)", { id })
      continue
    }
    normal.add(id)
    if (e?.pjsk === true) pjsk.add(id)
  }
  return { normal: [...normal].sort(), pjsk: [...pjsk].sort() }
}

/** Reads the file. Missing means no extra channels; invalid JSON is logged and ignored. */
export async function loadAllowedChannels(file = getAllowedChannelsFile(), resolveHandle?: ResolveHandleFn): Promise<AllowedChannels> {
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(file, "utf8"))
  } catch (err: any) {
    if (err?.code !== "ENOENT") log.warn(`Ignoring ${ALLOWED_CHANNELS_FILE_NAME}: ${err?.message}`)
    return NO_ALLOWED_CHANNELS
  }
  const result = await parseAllowedChannels(raw, resolveHandle)
  log.debug("Additional allowed channels", { normal: result.normal, pjsk: result.pjsk })
  return result
}
