import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cuesAtFront, needsCuesMoved, optimizeInPlace } from "../src/lib/bgdl/cues"

const hasFfmpeg = spawnSync("ffmpeg", ["-hide_banner", "-h", "muxer=webm"], { encoding: "utf8" }).stdout?.includes("cues_to_front") ?? false
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cues-test-"))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("cuesAtFront", () => {
  it("is null for bytes that aren't WebM", () => {
    expect(cuesAtFront(new Uint8Array([1, 2, 3]))).toBeNull()
    expect(cuesAtFront(new Uint8Array())).toBeNull()
  })
})

describe.if(hasFfmpeg)("moving the index to the front", () => {
  it("moves FFmpeg's end-of-file Cues to the front, keeping the video playable", async () => {
    const file = join(dir, "clip.webm")
    const made = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=3", "-c:v", "libvpx-vp9", "-b:v", "50k", file])
    expect(made.status).toBe(0)
    expect(cuesAtFront(readFileSync(file).subarray(0, 4096))).toBe(false)
    expect(await needsCuesMoved(file)).toBe(true)

    expect(await optimizeInPlace(file)).toBe(true)
    expect(cuesAtFront(readFileSync(file).subarray(0, 4096))).toBe(true)
    expect(statSync(file).size).toBeGreaterThan(0)
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" })
    expect(Number(probe.stdout)).toBeCloseTo(3, 0)

    // Already done: left alone.
    expect(await optimizeInPlace(file)).toBe(false)
  })
})
