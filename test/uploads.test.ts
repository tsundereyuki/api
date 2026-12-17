import { beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { processTrack, type DownloaderConfig, type UploadsFn } from "../src/lib/bgdl"
import { selectNormalMv, titleCandidates, type Video } from "../src/lib/bgdl/match"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"
import { UploadsCache } from "../src/lib/bgdl/uploads"
import { YtDlpSearch, parseYtDlpSearch } from "../src/lib/bgdl/ytdlp-search"

const SPOTIFY = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "spotify_currently_playing.json"), "utf8"))
const JP = "UCdMGYXL38w6htx6Yf9YJa-w"
const EN = "UCeWCjteIDYK34E7bCZBTcLA"
const v = (id: string, title: string, channelId = JP, channelTitle = "プロジェクトセカイ"): Video => ({ id, title, channelId, channelTitle })

describe("UploadsCache", () => {
  function pages(videos: Video[], size = 2) {
    const calls: (string | undefined)[] = []
    const page = async (_ch: string, token?: string) => {
      calls.push(token)
      const start = token ? Number(token) : 0
      const next = start + size < videos.length ? String(start + size) : null
      return { videos: videos.slice(start, start + size), next }
    }
    return { page, calls }
  }

  it("reads every page once, saves it, and reuses it after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uploads-"))
    const list = [v("e", "E"), v("d", "D"), v("c", "C"), v("b", "B"), v("a", "A")]
    const p = pages(list)
    let now = 1_000
    const cache = new UploadsCache(p.page, { dir, refreshMs: 3600_000, now: () => now })
    expect((await cache.uploads(JP)).map((x) => x.id)).toEqual(["e", "d", "c", "b", "a"])
    expect(p.calls).toEqual([undefined, "2", "4"])
    expect(existsSync(join(dir, `${JP}.json`))).toBe(true)

    // A new process within the refresh window reads the saved file: no requests.
    const p2 = pages(list)
    expect((await new UploadsCache(p2.page, { dir, refreshMs: 3600_000, now: () => now }).uploads(JP)).length).toBe(5)
    expect(p2.calls).toEqual([])
  })

  it("refreshes only the newest pages, stopping at a known video", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uploads-"))
    let now = 0
    await new UploadsCache(pages([v("c", "C"), v("b", "B"), v("a", "A")]).page, { dir, refreshMs: 10, now: () => now }).uploads(JP)
    now = 100
    const p = pages([v("new2", "N2"), v("new1", "N1"), v("c", "C"), v("b", "B"), v("a", "A")])
    const ids = (await new UploadsCache(p.page, { dir, refreshMs: 10, now: () => now }).uploads(JP)).map((x) => x.id)
    expect(ids).toEqual(["new2", "new1", "c", "b", "a"])
    expect(p.calls).toEqual([undefined, "2"]) // page "4" is never read
  })

  it("keeps using the saved list when a refresh fails, and fails without one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uploads-"))
    let now = 0
    await new UploadsCache(pages([v("a", "A")]).page, { dir, refreshMs: 10, now: () => now }).uploads(JP)
    now = 100
    const failing = async () => {
      throw new Error("quota")
    }
    expect((await new UploadsCache(failing, { dir, refreshMs: 10, now: () => now }).uploads(JP)).map((x) => x.id)).toEqual(["a"])
    await expect(new UploadsCache(failing, { dir: mkdtempSync(join(tmpdir(), "uploads-")) }).uploads(JP)).rejects.toThrow("quota")
  })
})

describe("yt-dlp search", () => {
  it("parses flat search results, skipping live streams", () => {
    const json = {
      entries: [
        { id: "kzdJkT4kp-A", title: "YOASOBI「ハルジオン」Official Music Video", channel: "YOASOBI and Echoes", channel_id: null, channel_is_verified: true, live_status: "not_live" },
        { id: "live1", title: "24/7 radio", channel: "X", channel_id: "UCx", live_status: "is_live" },
        { id: "u1", title: "Song", uploader: "Uploader", channel_id: "UCu" },
        { title: "no id" },
      ],
    }
    expect(parseYtDlpSearch(json)).toEqual([
      { id: "kzdJkT4kp-A", title: "YOASOBI「ハルジオン」Official Music Video", channelId: "", channelTitle: "YOASOBI and Echoes", verified: true },
      { id: "u1", title: "Song", channelId: "UCu", channelTitle: "Uploader", verified: false },
    ])
    expect(() => parseYtDlpSearch({})).toThrow()
  })

  it("runs yt-dlp with the query after --, and caches by query", async () => {
    const runs: string[][] = []
    const s = new YtDlpSearch(async (args) => (runs.push(args), JSON.stringify({ entries: [{ id: "a", title: "A", channel: "C" }] })))
    await s.search("-weird query")
    await s.search("-WEIRD  query")
    expect(runs).toHaveLength(1)
    expect(runs[0]!.slice(-2)).toEqual(["--", "ytsearch20:-weird query"])
  })
})

describe("yt-dlp collaboration results", () => {
  it("reads the real uploader of a collaboration video from its page", async () => {
    const runs: string[][] = []
    const s = new YtDlpSearch(async (args) => {
      runs.push(args)
      if (args.at(-1)!.startsWith("ytsearch"))
        return JSON.stringify({
          entries: [
            { id: "collab", title: "ILLUSION - 𝐌𝐚𝐬𝐪𝐮𝐞𝐫𝐚𝐝𝐞【Official Music Video】", channel: "FromILLUSION and 2 more", channel_id: null },
            { id: "solo", title: "Masquerade", channel: "Illusion - Topic", channel_id: "UCtopic" },
            { id: "arp", title: "Truth or Lie -「Illusion」【Official Music Video】", channel: "Algorhythm Project and 3 more", channel_is_verified: true },
          ],
        })
      if (args.at(-1)!.endsWith("arp")) return JSON.stringify({ channel: "Algorhythm Project", channel_id: "UCmtuXBKrUdFlVgFUrA4Kvuw", channel_is_verified: null })
      return JSON.stringify({ channel: "FromILLUSION", channel_id: "UC1XkonDFpaJHWDR56adXlYw", channel_is_verified: null })
    })
    const r = await s.search("Masquerade Illusion Algorhythm Project official mv")
    expect(r[0]).toEqual({ id: "collab", title: "ILLUSION - 𝐌𝐚𝐬𝐪𝐮𝐞𝐫𝐚𝐝𝐞【Official Music Video】", channelId: "UC1XkonDFpaJHWDR56adXlYw", channelTitle: "FromILLUSION", verified: false })
    expect(r[1]!.channelTitle).toBe("Illusion - Topic")
    // Verified in the search result stays verified, though the video page does not say so.
    expect(r[2]).toMatchObject({ channelTitle: "Algorhythm Project", channelId: "UCmtuXBKrUdFlVgFUrA4Kvuw", verified: true })
    expect(runs.map((a) => a.at(-1))).toEqual([
      "ytsearch20:Masquerade Illusion Algorhythm Project official mv",
      "https://www.youtube.com/watch?v=collab",
      "https://www.youtube.com/watch?v=arp",
    ])
    // An allowed channel then accepts it.
    const allowed = ["UC1XkonDFpaJHWDR56adXlYw"]
    expect(selectNormalMv(r, titleCandidates("Masquerade"), ["Illusion", "Algorhythm Project"], undefined, allowed).video?.id).toBe("collab")
  })
})

describe("normal-song picks from yt-dlp results", () => {
  const r = (id: string, title: string, channelTitle: string, verified: boolean): Video => ({ id, title, channelId: "", channelTitle, verified })
  it("prefers the verified artist's MV over concerts, subtitled re-uploads and unverified namesakes", () => {
    const results = [
      r("live1", "YOASOBI「アイドル(Idol)」from『Clockenflap』2023.12.01@Central Harbourfront in Hong Kong", "YOASOBI and Echoes", true),
      r("tour", "YOASOBI「アイドル」(Idol) from 『YOASOBI ARENA TOUR 2023 \"電光石火\"』", "YOASOBI and Echoes", true),
      r("fake", "YOASOBI - アイドル (Idol) Official Music Video", "YOASOBI", false),
      r("subs", "YOASOBI - Idol「アイドル」Lyrics [Eng Sub]", "YOASOBI and Echoes", true),
      r("mv", "YOASOBI「アイドル」 Official Music Video", "YOASOBI and Echoes", true),
    ]
    expect(selectNormalMv(results, titleCandidates("Idol", ["アイドル"]), ["YOASOBI"]).video?.id).toBe("mv")
  })
  it("accepts a verified channel that adds the name in another script", () => {
    const results = [r("lemon", "米津玄師  Kenshi Yonezu  - Lemon", "Kenshi Yonezu  米津玄師", true)]
    expect(selectNormalMv(results, titleCandidates("Lemon"), ["Kenshi Yonezu"]).video?.id).toBe("lemon")
  })
})

describe("processTrack with upload lists", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-uploads-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: [JP, EN], titleAliases: {}, dryRun: false }
  })
  const download = async (url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, url)
    return dest
  }
  const LISTS: Record<string, Video[]> = {
    [JP]: [
      v("lostU2d", "【25時、ナイトコードで。 × 初音ミク】ロストアンブレラ【2DMV】"),
      v("daybreak3d", "【MORE MORE JUMP！ × 初音ミク】DAYBREAK FRONTLINE【3DMV】"),
      v("daybreakTeaser", "【予告】DAYBREAK FRONTLINE"),
      v("daybreak2d", "【MORE MORE JUMP！ × 初音ミク】DAYBREAK FRONTLINE【2DMV】"),
    ],
    [EN]: [v("en2d", "DAYBREAK FRONTLINE / MORE MORE JUMP! × Hatsune Miku 2DMV", EN, "HATSUNE MIKU: COLORFUL STAGE!")],
  }

  it("picks Project SEKAI MVs from the upload lists without searching", async () => {
    const searched: string[] = []
    const listed: string[] = []
    const uploads: UploadsFn = async (ch) => (listed.push(ch), LISTS[ch] ?? [])
    const out = await processTrack(parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline), cfg, async (q) => (searched.push(q), []), download, [], async () => true, undefined, uploads)
    expect(searched).toEqual([])
    expect(new Set(listed)).toEqual(new Set([JP, EN]))
    expect(readFileSync(join(root, "pjsk", "2dmv", "DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm"), "utf8")).toBe("https://www.youtube.com/watch?v=daybreak2d")
    expect(readFileSync(join(root, "pjsk", "3dmv", "DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm"), "utf8")).toBe("https://www.youtube.com/watch?v=daybreak3d")
    expect(out.status).toBe("selected")
  })

  it("searches only when the upload lists cannot be read", async () => {
    const searched: [string, string | null][] = []
    const uploads: UploadsFn = async () => {
      throw new Error("quota")
    }
    await processTrack(parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline), cfg, async (q, ch) => (searched.push([q, ch]), []), download, [], async () => true, undefined, uploads)
    expect(searched[0]).toEqual(["DAYBREAK FRONTLINE 2DMV", JP])
  })
})

describe("background lookup with the artists written differently", () => {
  it("finds the file when the artists are in another order, case, or one is missing", async () => {
    const { findBackground } = await import("../src/lib/backgrounds")
    const dir = mkdtempSync(join(tmpdir(), "bg-lookup-"))
    const prev = process.env.BACKGROUND_DATA_DIR
    process.env.BACKGROUND_DATA_DIR = dir
    try {
      writeFileSync(join(dir, "Hug me - Algorhythm Project, KARU.webm"), "x")
      writeFileSync(join(dir, "Hug me - Someone Else.webm"), "x")
      writeFileSync(join(dir, "Other - Karu.webm"), "x")
      expect((await findBackground("Hug me", "Karu, Algorhythm Project", null))?.name).toBe("Hug me - Algorhythm Project, KARU.webm")
      expect((await findBackground("Hug me", "Karu", null))?.name).toBe("Hug me - Algorhythm Project, KARU.webm")
      writeFileSync(join(dir, "Hug me - Karu.webm"), "x")
      // An exact artist set beats one with extra artists.
      expect((await findBackground("Hug me", "Karu", null))?.name).toBe("Hug me - Karu.webm")
      expect(await findBackground("Hug me", "Nobody", null)).toBeNull()
      expect(await findBackground("Hug", "Karu", null)).toBeNull()
    } finally {
      if (prev === undefined) delete process.env.BACKGROUND_DATA_DIR
      else process.env.BACKGROUND_DATA_DIR = prev
    }
  })
})
