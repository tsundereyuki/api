import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scanBackgrounds } from "../src/lib/background-scan"

describe("background scan", () => {
  it("changes its fingerprint only when finished videos change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-scan-"))
    try {
      const empty = await scanBackgrounds(dir)
      writeFileSync(join(dir, "Song - Artist.webm.part"), "x")
      writeFileSync(join(dir, "Song - Artist.webm"), "")
      expect(await scanBackgrounds(dir)).toBe(empty)

      writeFileSync(join(dir, "Song - Artist.webm"), "video")
      const one = await scanBackgrounds(dir)
      expect(one).not.toBe(empty)
      expect(await scanBackgrounds(dir)).toBe(one)

      mkdirSync(join(dir, "pjsk", "2dmv"), { recursive: true })
      writeFileSync(join(dir, "pjsk", "2dmv", "A - B.webm"), "mv")
      expect(await scanBackgrounds(dir)).not.toBe(one)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
