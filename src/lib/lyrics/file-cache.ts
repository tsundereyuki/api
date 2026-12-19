import { createHash } from "node:crypto"
import { readdirSync, rmSync } from "node:fs"
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createLogger } from "../logger"

const log = createLogger("LyricsCache")

/**
 * Lyrics found are kept as JSON files in LYRICS_CACHE_DIR (default ./lyrics_cache), one per search,
 * named by a hash of the search, so they outlive restarts. Only lyrics that were found are stored;
 * misses stay in memory only, so a song that gets lyrics later is found again soon.
 *
 *   LYRICS_CACHE_DIR       folder, or "off" to turn the file cache off
 *   LYRICS_CACHE_TTL_DAYS  how long a file is used, default 30
 */

const DEFAULT_TTL_DAYS = 30

export function lyricsCacheDir(): string | null {
  const configured = process.env.LYRICS_CACHE_DIR?.trim()
  if (configured && /^(off|false|0|none)$/i.test(configured)) return null
  return resolve(configured || "./lyrics_cache")
}

function ttlMs(): number {
  const days = Number(process.env.LYRICS_CACHE_TTL_DAYS)
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000
}

const fileFor = (dir: string, key: string) => join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`)

interface CacheFile<T> {
  key: string
  savedAt: number
  value: T
}

/** The cached value for a search, or null when there is none, it has expired, or it cannot be read. */
export async function readLyricsFile<T>(key: string): Promise<T | null> {
  const dir = lyricsCacheDir()
  if (!dir) return null
  const path = fileFor(dir, key)
  try {
    const file = JSON.parse(await readFile(path, "utf8")) as CacheFile<T>
    // The hash is shortened, so check the whole key.
    if (file.key !== key) return null
    if (!(file.savedAt > 0) || Date.now() - file.savedAt > ttlMs()) {
      await rm(path, { force: true })
      return null
    }
    return file.value
  } catch (err: any) {
    if (err?.code !== "ENOENT") log.warn("Lyrics cache file could not be read", { path, error: err?.message || String(err) })
    return null
  }
}

let lastPrune = 0

/** Saves a search's result. Written to a temporary file first, so a reader never sees half a file. */
export async function writeLyricsFile<T>(key: string, value: T): Promise<void> {
  const dir = lyricsCacheDir()
  if (!dir) return
  const path = fileFor(dir, key)
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(tmp, JSON.stringify({ key, savedAt: Date.now(), value } satisfies CacheFile<T>))
    await rename(tmp, path)
    // Expired files are cleared at most once a day, in the background.
    if (Date.now() - lastPrune > 24 * 60 * 60 * 1000) {
      lastPrune = Date.now()
      void pruneLyricsFiles().then((n) => n && log.info("Removed expired lyrics cache files", { removed: n }))
    }
  } catch (err: any) {
    await rm(tmp, { force: true }).catch(() => {})
    log.warn("Lyrics cache file could not be written", { path, error: err?.message || String(err) })
  }
}

/** Deletes expired cache files. Returns how many were removed. */
export async function pruneLyricsFiles(): Promise<number> {
  const dir = lyricsCacheDir()
  if (!dir) return 0
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return 0
  }
  const cutoff = Date.now() - ttlMs()
  let removed = 0
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json(\..*\.tmp)?$/.test(name)) continue
    const path = join(dir, name)
    try {
      if ((await stat(path)).mtimeMs < cutoff) {
        await rm(path, { force: true })
        removed++
      }
    } catch {
      // Gone already, or unreadable; leave it.
    }
  }
  return removed
}

/** Deletes every cache file. Only this cache's own files: the folder and anything else in it stay. */
export function clearLyricsFiles(): void {
  const dir = lyricsCacheDir()
  if (!dir) return
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) if (/^[0-9a-f]{32}\.json(\..*\.tmp)?$/.test(name)) rmSync(join(dir, name), { force: true })
}
