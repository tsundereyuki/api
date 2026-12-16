/**
 * Writes background_use.json atomically: temp file in the same folder, fsync, rename.
 * Readers see either the old or the new file, never a partial one. Unchanged contents are
 * not rewritten, and invalid selections are refused.
 */
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { PJSK_MV_TYPES, type BackgroundUse } from "../backgrounds"
import { createLogger } from "../logger"

const log = createLogger("Selection")

export type Selection = { song: string; artists: string; pjsk_mvtype: "" | "2dmv" | "3dmv" }

export function buildSelection(song: string, artists: string, pjsk: string | null | undefined): Selection {
  if (typeof song !== "string" || !song.trim()) throw new Error("song must be a non-empty string")
  if (typeof artists !== "string" || !artists.trim()) throw new Error("artists must be a non-empty string")
  const mv = pjsk || ""
  if (mv !== "" && !(PJSK_MV_TYPES as readonly string[]).includes(mv)) throw new Error(`pjsk_mvtype must be '', '2dmv' or '3dmv', not ${JSON.stringify(pjsk)}`)
  return { song, artists, pjsk_mvtype: mv as Selection["pjsk_mvtype"] }
}

export async function readSelection(file: string): Promise<Partial<BackgroundUse> | null> {
  try {
    const data = JSON.parse(await readFile(file, "utf8"))
    return data && typeof data === "object" && !Array.isArray(data) ? data : null
  } catch {
    return null
  }
}

/** Returns false when the file already holds this selection. */
export async function writeSelection(file: string, input: Selection): Promise<boolean> {
  const selection = buildSelection(input.song, input.artists, input.pjsk_mvtype)
  const current = await readSelection(file)
  // A hand-set offset belongs to its song: it stays while that song is selected.
  if (
    current &&
    current.song === selection.song &&
    current.artists === selection.artists &&
    (current.pjsk_mvtype ?? "") === selection.pjsk_mvtype
  ) {
    log.info("background_use.json already has this selection; not rewriting", { song: selection.song })
    return false
  }
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${Date.now()}.tmp`)
  try {
    const handle = await open(tmp, "w", 0o644)
    try {
      await handle.writeFile(JSON.stringify(selection, null, 2) + "\n", "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, file)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
  try {
    const d = await open(dir, "r")
    await d.sync().finally(() => d.close())
  } catch {}
  log.info("Updated background_use.json", { ...selection })
  return true
}
