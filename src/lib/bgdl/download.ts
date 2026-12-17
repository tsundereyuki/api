/**
 * Downloads a YouTube video as WebM by running the yt-dlp binary (YT_DLP_PATH, default
 * "yt-dlp") with FFmpeg. VP9 + Opus is preferred. The index (Cues) is then moved to the
 * front, so browsers can seek without fetching the end of the file first. The file is
 * written to a private staging folder and moved into place only when complete, so a
 * background path never points at a partial file.
 */
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createLogger } from "../logger"
import { moveCuesToFront } from "./cues"

const log = createLogger("Download")

export class DownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DownloadError"
  }
}

export function formatSelector(maxHeight: number): string {
  const h = maxHeight > 0 ? `[height<=${maxHeight}]` : ""
  // WebM-compatible streams first (VP9/AV1/VP8 video, Opus/Vorbis audio).
  return [
    `bv*${h}[vcodec^=vp9]+ba[acodec=opus]`,
    `bv*${h}[vcodec^=vp09]+ba[acodec=opus]`,
    `bv*${h}[ext=webm]+ba[ext=webm]`,
    `bv*${h}[vcodec^=av01]+ba[acodec=opus]`,
    `b${h}[ext=webm]`,
    // Last resort: anything, converted to WebM by --recode-video.
    `bv*${h}+ba/b${h}`,
  ].join("/")
}

const PROGRESS_PREFIX = "BGDL-PROGRESS"

/** Logs progress every 10%, readable in container logs. Returns a line handler. */
function progressLogger(label: string): (line: string) => void {
  let nextPct = 0
  let lastTotal = 0
  return (line) => {
    const [, done, total, estimate, speed, eta] = line.split(" ")
    const size = Number(total) || Number(estimate) || 0
    const bytes = Number(done) || 0
    if (!size) return
    if (size !== lastTotal && bytes < size / 10) nextPct = 0 // next stream (video, then audio)
    lastTotal = size
    const pct = Math.floor((bytes * 100) / size)
    if (pct < nextPct) return
    nextPct = (Math.floor(pct / 10) + 1) * 10
    const fields: Record<string, unknown> = { size: `${(size / 1048576).toFixed(1)} MiB` }
    if (Number(speed)) fields.speed = `${(Number(speed) / 1048576).toFixed(1)} MiB/s`
    if (eta && eta !== "NA") fields.eta = `${eta}s`
    log.info(`${label}: ${String(pct).padStart(3)}%`, fields)
  }
}

export async function downloadWebm(url: string, dest: string, maxHeight = 1080): Promise<string> {
  if (!dest.endsWith(".webm")) throw new DownloadError("destination must be a .webm file")
  await mkdir(dirname(dest), { recursive: true })
  const staging = await mkdtemp(join(dirname(dest), ".partial-"))
  const label = basename(dest)
  const bin = process.env.YT_DLP_PATH || "yt-dlp"
  const args = [
    "--no-playlist",
    "--quiet",
    "--no-warnings",
    "--progress",
    "--newline",
    "--progress-template",
    `download:${PROGRESS_PREFIX} %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s`,
    "-f",
    formatSelector(maxHeight),
    "--merge-output-format",
    "webm",
    "--recode-video",
    "webm",
    "--retries",
    "5",
    "-o",
    join(staging, "video.%(ext)s"),
    "--",
    url,
  ]
  log.info("Downloading", { url, file: label })
  const started = Date.now()
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] })
      const onProgress = progressLogger(label)
      let stderr = ""
      let buffer = ""
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString()
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ""
        for (const line of lines) {
          if (line.startsWith(PROGRESS_PREFIX)) onProgress(line)
          else if (line.trim()) log.debug(`yt-dlp: ${line}`)
        }
      })
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000)
      })
      child.on("error", (err: NodeJS.ErrnoException) =>
        reject(new DownloadError(err.code === "ENOENT" ? `yt-dlp not found (set YT_DLP_PATH or install yt-dlp)` : err.message)),
      )
      child.on("close", (code) => {
        if (code === 0) resolve()
        else reject(new DownloadError(`yt-dlp exited with code ${code}: ${stderr.trim().split("\n").pop() ?? ""}`))
      })
    })
    const out = join(staging, "video.webm")
    const info = await stat(out).catch(() => null)
    if (!info || info.size === 0) throw new DownloadError("yt-dlp did not produce a WebM file")
    const indexed = join(staging, "indexed.webm")
    await rename((await moveCuesToFront(out, indexed)) ? indexed : out, dest)
    log.info("Download complete", { file: label, size: `${(info.size / 1048576).toFixed(1)} MiB`, seconds: ((Date.now() - started) / 1000).toFixed(1) })
    return dest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
