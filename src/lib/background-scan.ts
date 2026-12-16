import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { SERVED_EXTENSIONS, PJSK_MV_TYPES, backgroundDir, getBackgroundDataDir } from "./backgrounds"
import { createLogger } from "./logger"

/**
 * Checks the background data folder once a minute and keeps a short fingerprint of the
 * finished .webm and .mp4 files in it. The fingerprint changes whenever a video is added, replaced
 * or removed; the Spotify WebSocket sends it along so clients that got a 404 for a song
 * know when to ask again, without polling /v3/background themselves.
 */

const log = createLogger("Background")
export const BACKGROUND_SCAN_INTERVAL_MS = 60_000

let version = ""
let fileCount = -1
let timer: ReturnType<typeof setInterval> | undefined
let scanning: Promise<void> | undefined

async function listVideos(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[])
  const out: string[] = []
  for (const name of names) {
    if (!SERVED_EXTENSIONS.some((ext) => name.endsWith(ext))) continue
    const info = await stat(join(dir, name)).catch(() => null)
    if (info?.isFile() && info.size > 0) out.push(`${name}\u0000${info.size}\u0000${Math.floor(info.mtimeMs)}`)
  }
  return out
}

/** djb2-style hash, base 36: short and stable, not a security measure. */
function hash(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
  return h.toString(36)
}

export async function scanBackgrounds(dataDir = getBackgroundDataDir()): Promise<string> {
  const dirs = [null, ...PJSK_MV_TYPES].map((type) => backgroundDir(type, dataDir))
  const entries = (await Promise.all(dirs.map(async (dir, i) => (await listVideos(dir)).map((e) => `${i}/${e}`)))).flat().sort()
  const next = `${entries.length.toString(36)}-${hash(entries.join("\n"))}`
  if (next !== version) {
    if (version) log.info("Background files changed", { files: entries.length, previous: fileCount })
    version = next
    fileCount = entries.length
  }
  return version
}

/** The latest fingerprint; starts the once-a-minute check on first use. */
export function backgroundsVersion(): string {
  if (!timer) startBackgroundScan()
  return version
}

export function startBackgroundScan(intervalMs = BACKGROUND_SCAN_INTERVAL_MS): void {
  if (timer) return
  const run = () => {
    scanning ??= scanBackgrounds()
      .catch((error) => log.warn("Background scan failed", { error }))
      .then(() => undefined)
      .finally(() => (scanning = undefined))
  }
  run()
  timer = setInterval(run, intervalMs)
  ;(timer as { unref?: () => void }).unref?.()
}

export function stopBackgroundScan(): void {
  clearInterval(timer)
  timer = undefined
}

/** Waits for a scan in progress (tests). */
export async function backgroundScanSettled(): Promise<void> {
  await scanning
}
