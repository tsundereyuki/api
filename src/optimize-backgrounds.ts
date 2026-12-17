/**
 * Moves the index (Cues) of every downloaded WebM background to the front of the file,
 * so browsers can seek (for example past an intro) without fetching the end first.
 * New downloads already get this; run once for older ones: bun run optimize-bg
 * Files that are already fine are left alone. Each changed file gets a new URL.
 */
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { backgroundDir, getBackgroundDataDir, PJSK_MV_TYPES } from "./lib/backgrounds"
import { optimizeInPlace } from "./lib/bgdl/cues"

const dataDir = getBackgroundDataDir()
let changed = 0
let checked = 0
for (const dir of [backgroundDir(null, dataDir), ...PJSK_MV_TYPES.map((type) => backgroundDir(type, dataDir))]) {
  const names = await readdir(dir).catch(() => [] as string[])
  for (const name of names) {
    if (!name.endsWith(".webm") || name.startsWith(".")) continue
    checked++
    try {
      if (await optimizeInPlace(join(dir, name))) {
        changed++
        console.log(`Moved the index to the front: ${name}`)
      }
    } catch (err) {
      console.error(`Skipped ${name}: ${(err as Error).message}`)
    }
  }
}
console.log(`Checked ${checked} WebM files; updated ${changed}.`)
