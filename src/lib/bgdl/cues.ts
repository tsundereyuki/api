/**
 * WebM files from yt-dlp/FFmpeg keep their index (Cues) at the end, so a browser has to
 * fetch the end of the file before it can seek (for example past an intro). Remuxing with
 * FFmpeg's -cues_to_front puts it at the start: no re-encoding, the same streams.
 */
import { spawn } from "node:child_process"
import { open, rename, rm, stat } from "node:fs/promises"
import { createLogger } from "../logger"

const log = createLogger("Cues")

const CLUSTER = 0x1f43b675
const CUES = 0x1c53bb6b
const SEGMENT = 0x18538067
const HEAD_BYTES = 256 * 1024

/** Reads an EBML variable-length integer: [value, length]. The ID keeps its marker bits. */
function vint(bytes: Uint8Array, at: number, keepMarker: boolean): [number, number] | null {
  const first = bytes[at]
  if (first === undefined || first === 0) return null
  let length = 1
  let mask = 0x80
  while (!(first & mask)) {
    mask >>= 1
    length++
  }
  if (at + length > bytes.length) return null
  let value = keepMarker ? first : first & (mask - 1)
  for (let i = 1; i < length; i++) value = value * 256 + bytes[at + i]!
  return [value, length]
}

/**
 * Whether the Cues come before the first Cluster in this file's opening bytes.
 * Null when the start of the file can't be read as WebM.
 */
export function cuesAtFront(bytes: Uint8Array): boolean | null {
  const header = vint(bytes, 0, true)
  const headerSize = header && vint(bytes, header[1], false)
  if (!header || !headerSize) return null
  let at = header[1] + headerSize[1] + headerSize[0]
  const segment = vint(bytes, at, true)
  if (!segment || segment[0] !== SEGMENT) return null
  const segmentSize = vint(bytes, at + segment[1], false)
  if (!segmentSize) return null
  at += segment[1] + segmentSize[1]
  while (at < bytes.length) {
    const id = vint(bytes, at, true)
    const size = id && vint(bytes, at + id[1], false)
    if (!id || !size) return null
    if (id[0] === CUES) return true
    if (id[0] === CLUSTER) return false
    at += id[1] + size[1] + size[0]
  }
  return null
}

/** Whether this WebM file still needs its Cues moved (false when they're at the front or it isn't WebM). */
export async function needsCuesMoved(path: string): Promise<boolean> {
  const file = await open(path, "r")
  try {
    const buffer = new Uint8Array(HEAD_BYTES)
    const { bytesRead } = await file.read(buffer, 0, HEAD_BYTES, 0)
    return cuesAtFront(buffer.subarray(0, bytesRead)) === false
  } finally {
    await file.close()
  }
}

/**
 * Remuxes `src` into `dest` with the Cues at the front. Returns false (leaving `dest`
 * absent) when FFmpeg is missing, doesn't know the option, or fails.
 */
export async function moveCuesToFront(src: string, dest: string): Promise<boolean> {
  const bin = process.env.FFMPEG_PATH || "ffmpeg"
  const args = ["-hide_banner", "-v", "error", "-y", "-i", src, "-map", "0", "-c", "copy", "-cues_to_front", "1", "-f", "webm", dest]
  const ok = await new Promise<boolean>((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-1000)
    })
    child.on("error", () => resolve(false))
    child.on("close", (code) => {
      if (code !== 0) log.warn("Could not move the index to the front; keeping the file as it is", { error: stderr.trim() })
      resolve(code === 0)
    })
  })
  const info = ok ? await stat(dest).catch(() => null) : null
  if (info && info.size > 0) return true
  await rm(dest, { force: true })
  return false
}

/** Moves the Cues of the WebM at `path` to the front, in place (atomically). Returns whether it changed. */
export async function optimizeInPlace(path: string): Promise<boolean> {
  if (!path.endsWith(".webm") || !(await needsCuesMoved(path))) return false
  const temp = `${path.slice(0, path.lastIndexOf("/") + 1)}.cues-${process.pid}-${Date.now()}.webm`
  if (!(await moveCuesToFront(path, temp))) return false
  await rename(temp, path)
  return true
}
