import { beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { processTrack, type DownloaderConfig } from "../src/lib/bgdl"
import { loadAllowedChannels, parseAllowedChannels } from "../src/lib/bgdl/allowed-channels"
import { selectNormalMv, titleCandidates, type Video } from "../src/lib/bgdl/match"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"

const SPOTIFY = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "spotify_currently_playing.json"), "utf8"))
const LABEL = "UClabel0000000000000000a"
const OTHER = "UCother0000000000000000b"
const v = (id: string, title: string, channelTitle: string, channelId = `UC${id.padEnd(22, "x")}`): Video => ({ id, title, channelId, channelTitle })

describe("additional_allowed_channel.json parsing", () => {
  it("reads ids, handles and the pjsk flag, skipping invalid entries", async () => {
    const resolved: string[] = []
    const result = await parseAllowedChannels(
      {
        channels: [
          { id: LABEL, name: "Some Label" },
          { handle: "@otherlabel", pjsk: true },
          "UCstring000000000000000c",
          { id: "not-a-channel" },
          { name: "no id" },
          { handle: "@missing" },
        ],
      },
      async (h) => (resolved.push(h), h === "@otherlabel" ? OTHER : null),
    )
    expect(result).toEqual({ normal: [LABEL, OTHER, "UCstring000000000000000c"].sort(), pjsk: [OTHER] })
    expect(resolved).toEqual(["@otherlabel", "@missing"])
  })

  it("skips handles without YouTube access and accepts a bare list", async () => {
    expect(await parseAllowedChannels([{ handle: "label" }, LABEL])).toEqual({ normal: [LABEL], pjsk: [] })
  })

  it("treats a missing or broken file as no extra channels", async () => {
    const dir = mkdtempSync(join(tmpdir(), "allowed-"))
    expect(await loadAllowedChannels(join(dir, "none.json"))).toEqual({ normal: [], pjsk: [] })
    writeFileSync(join(dir, "bad.json"), "{ nope")
    expect(await loadAllowedChannels(join(dir, "bad.json"))).toEqual({ normal: [], pjsk: [] })
    writeFileSync(join(dir, "ok.json"), JSON.stringify({ channels: [{ id: LABEL }] }))
    expect(await loadAllowedChannels(join(dir, "ok.json"))).toEqual({ normal: [LABEL], pjsk: [] })
  })
})

describe("selectNormalMv with allowed channels", () => {
  const cands = titleCandidates("Lemon")
  const artists = ["Kenshi Yonezu"]

  it("accepts an allowed channel only when the title credits the artist", () => {
    expect(selectNormalMv([v("a", "Kenshi Yonezu - Lemon (MV)", "Some Label", LABEL)], cands, artists, undefined, [LABEL]).video?.id).toBe("a")
    expect(selectNormalMv([v("b", "Lemon (MV)", "Some Label", LABEL)], cands, artists, undefined, [LABEL]).video).toBeNull()
    // Not on the list: still a fan upload.
    expect(selectNormalMv([v("c", "Kenshi Yonezu - Lemon (MV)", "Some Label", LABEL)], cands, artists).video).toBeNull()
  })

  it("never takes covers or fan-made videos from an allowed channel", () => {
    expect(selectNormalMv([v("d", "Kenshi Yonezu - Lemon (cover)", "Some Label", LABEL)], cands, artists, undefined, [LABEL]).video).toBeNull()
  })

  it("prefers the artist's channel, then the allowed channel, then Topic", () => {
    const own = v("own", "Lemon", "Kenshi Yonezu")
    const label = v("label", "Lemon / Kenshi Yonezu", "Some Label", LABEL)
    const topic = v("topic", "Lemon", "Kenshi Yonezu - Topic")
    expect(selectNormalMv([topic, label, own], cands, artists, undefined, [LABEL]).video?.id).toBe("own")
    expect(selectNormalMv([topic, label], cands, artists, undefined, [LABEL]).video?.id).toBe("label")
  })
})

describe("processTrack with allowed channels", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-allowed-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: ["UCdMGYXL38w6htx6Yf9YJa-w"], titleAliases: {}, dryRun: false }
  })
  const download = async (url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, url)
    return dest
  }

  it("searches the allowed channels when the artist has no MV", async () => {
    cfg.allowedChannels = { normal: [LABEL], pjsk: [] }
    const calls: [string, string | null][] = []
    const search = async (q: string, ch: string | null) => {
      calls.push([q, ch])
      return ch === LABEL ? [v("labelMv", "Example Artist「Example Song」Music Video", "Some Label", LABEL)] : [v("fan", "Example Song", "Random Fan")]
    }
    const out = await processTrack(parseCurrentlyPlaying(200, SPOTIFY.normal_song), cfg, search, download)
    expect(out.status).toBe("selected")
    // The fallback reuses the normal search's queries.
    expect(calls).toEqual([
      ["Example Song Example Artist official mv", null],
      ["Example Song Example Artist", null],
      ["Example Song Example Artist official mv", LABEL],
    ])
    expect(readFileSync(join(root, "Example Song - Example Artist.webm"), "utf8")).toBe("https://www.youtube.com/watch?v=labelMv")
  })

  it("does not search the allowed channels when the artist's MV is found, or when none are set", async () => {
    for (const allowed of [{ normal: [LABEL], pjsk: [] }, undefined]) {
      cfg.allowedChannels = allowed
      const calls: (string | null)[] = []
      const search = async (_q: string, ch: string | null) => (calls.push(ch), ch === null && allowed ? [v("own", "Example Song", "Example Artist")] : [])
      await processTrack(parseCurrentlyPlaying(200, SPOTIFY.normal_song), { ...cfg, dataDir: mkdtempSync(join(tmpdir(), "bgdl-allowed-")) }, search, download)
      // Found: the first query stops the search. None set: both normal queries, no channel searches.
      expect(calls).toEqual(allowed ? [null] : [null, null])
    }
  })

  it("ignores allowed-channel uploads while the normal search runs", async () => {
    cfg.allowedChannels = { normal: [LABEL], pjsk: [] }
    const calls: (string | null)[] = []
    // The open search already returns the label's upload, but it only counts in the fallback.
    const labelMv = v("labelMv", "Example Artist - Example Song (MV)", "Some Label", LABEL)
    const search = async (_q: string, ch: string | null) => (calls.push(ch), ch === null ? [labelMv] : ch === LABEL ? [labelMv] : [])
    const out = await processTrack(parseCurrentlyPlaying(200, SPOTIFY.normal_song), cfg, search, download)
    expect(out.status).toBe("selected")
    expect(calls).toEqual([null, null, LABEL])
  })

  it("searches channels marked pjsk only after the official channels find nothing", async () => {
    cfg.allowedChannels = { normal: [OTHER], pjsk: [OTHER] }
    const calls: [string, string | null][] = []
    await processTrack(parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline), cfg, async (q, ch) => (calls.push([q, ch]), []), download)
    // Per MV type: every official search, then the same queries on the extra channel.
    const JP = "UCdMGYXL38w6htx6Yf9YJa-w"
    const plan = (label: string) => [`DAYBREAK FRONTLINE ${label}`, `DAYBREAK FRONTLINE Project SEKAI ${label}`, `DAYBREAK FRONTLINE プロセカ ${label}`, "DAYBREAK FRONTLINE MORE MORE JUMP!", "DAYBREAK FRONTLINE"]
    const expected = ["2DMV", "3DMV"].flatMap((label) => [...plan(label).map((q) => [q, JP]), ...plan(label).map((q) => [q, OTHER])])
    expect(calls).toEqual(expected as [string, string][])
  })
})
