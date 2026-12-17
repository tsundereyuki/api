import { beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { backgroundPath } from "../src/lib/backgrounds"
import { buildQuery, processTrack, type DownloaderConfig } from "../src/lib/bgdl"
import { formatSelector } from "../src/lib/bgdl/download"
import { cleanTitle, detectPjsk, isArtistChannel, selectNormalMv, selectPjskMv, titleCandidates, type Video } from "../src/lib/bgdl/match"
import { readSelection, writeSelection } from "../src/lib/bgdl/selection"
import { TrackNotIdentified, parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"

// YouTube fixture titles are synthetic but follow the official channel's naming style.
const fixtures = join(import.meta.dir, "fixtures")
const SPOTIFY = JSON.parse(readFileSync(join(fixtures, "spotify_currently_playing.json"), "utf8"))
const YT = JSON.parse(readFileSync(join(fixtures, "youtube_results.json"), "utf8"))
const OFFICIAL: string[] = YT.official_channels
const HATED_ALIASES = ["命に嫌われている。"]
const LOST_ALIASES = ["ロストアンブレラ"]

const videos = (key: string): Video[] =>
  YT[key].map((v: any) => ({ id: v.id, title: v.title, channelId: v.channel_id, channelTitle: v.channel_title }))
const track = (key: string) => parseCurrentlyPlaying(200, SPOTIFY[key])

describe("Spotify current-track parsing", () => {
  it("uses the playing item, not album or context titles (Hated by Life Itself)", () => {
    const t = track("hated_by_life_itself")
    expect(t.title).toBe("Hated by Life Itself")
    expect(t.title).not.toBe("Lost Umbrella")
    expect(t.artistString).toBe("25-ji, Nightcord de., Hatsune Miku")
  })

  it("keeps the exact title (DAYBREAK FRONTLINE)", () => {
    const t = track("daybreak_frontline")
    expect(t.title).toBe("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)")
    expect(t.artistString).toBe("Orangestar, MORE MORE JUMP!")
  })

  it("stops on unreliable responses", () => {
    for (const key of ["paused", "episode", "ad", "no_item", "unknown_type"]) {
      expect(() => parseCurrentlyPlaying(200, SPOTIFY[key])).toThrow(TrackNotIdentified)
    }
    expect(() => parseCurrentlyPlaying(204, null)).toThrow(TrackNotIdentified)
    expect(() => parseCurrentlyPlaying(200, [SPOTIFY.lost_umbrella])).toThrow(TrackNotIdentified)
    expect(parseCurrentlyPlaying(200, SPOTIFY.paused, false).isPlaying).toBe(false)
  })
})

describe("Matching", () => {
  it("cleans feature credits", () => {
    expect(cleanTitle("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)")).toBe("DAYBREAK FRONTLINE")
    expect(cleanTitle("Song - feat. Hatsune Miku")).toBe("Song")
    expect(cleanTitle("Song【feat. 初音ミク】")).toBe("Song")
    expect(cleanTitle("No Credits Here")).toBe("No Credits Here")
  })

  it("detects Project SEKAI songs", () => {
    const info = detectPjsk("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)", ["Orangestar", "MORE MORE JUMP!"])
    expect(info).toEqual({ isPjsk: true, units: ["MORE MORE JUMP!"], characters: ["Hoshino Ichika", "Tenma Saki"] })
    expect(detectPjsk("X", ["Leo/need"]).isPjsk).toBe(true)
    expect(detectPjsk("X", ["25時、ナイトコードで。"]).isPjsk).toBe(true)
    expect(detectPjsk("Tell Your World", ["livetune", "Hatsune Miku"]).isPjsk).toBe(false)
    expect(detectPjsk("Example Song", ["Example Artist"]).isPjsk).toBe(false)
  })

  it("Hated by Life Itself never selects Lost Umbrella", () => {
    const cands = titleCandidates("Hated by Life Itself", HATED_ALIASES)
    expect(selectPjskMv(videos("hated_3dmv_search"), "3dmv", cands, OFFICIAL).video?.id).toBe("hated3d")
    expect(selectPjskMv(videos("hated_3dmv_search_only_wrong"), "3dmv", cands, OFFICIAL).video).toBeNull()
    expect(selectPjskMv(videos("hated_2dmv_search"), "2dmv", cands, OFFICIAL).video?.id).toBe("hated2d")
    // Without its Japanese title nothing matches, so nothing is chosen rather than the wrong song.
    const english = titleCandidates("Hated by Life Itself")
    for (const key of ["hated_3dmv_search", "hated_2dmv_search"]) {
      for (const mv of ["2dmv", "3dmv"] as const) expect(selectPjskMv(videos(key), mv, english, OFFICIAL).video).toBeNull()
    }
  })

  it("Lost Umbrella selects Lost Umbrella", () => {
    const cands = titleCandidates("Lost Umbrella", LOST_ALIASES)
    expect(selectPjskMv(videos("lost_umbrella_3dmv_search"), "3dmv", cands, OFFICIAL).video?.id).toBe("lostU3d")
  })

  it("DAYBREAK FRONTLINE: unmarked 2DMV, not the 3DMV or fan uploads", () => {
    const cands = titleCandidates("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)")
    const two = selectPjskMv(videos("daybreak_2dmv_search"), "2dmv", cands, OFFICIAL)
    expect(two.video?.id).toBe("daybreak2d")
    expect(two.reason).toContain("unmarked")
    expect(selectPjskMv(videos("daybreak_3dmv_search"), "3dmv", cands, OFFICIAL).video?.id).toBe("daybreak3d")
  })

  it("ignores fan uploads and refuses without official channels", () => {
    const cands = titleCandidates("Hated by Life Itself", HATED_ALIASES)
    const fanOnly = videos("hated_3dmv_search").filter((v) => v.id === "fanHated3d")
    expect(selectPjskMv(fanOnly, "3dmv", cands, OFFICIAL).video).toBeNull()
    expect(selectPjskMv(videos("hated_3dmv_search"), "3dmv", cands, []).video).toBeNull()
  })

  it("normal songs need the title and an artist", () => {
    expect(selectNormalMv(videos("normal_search"), titleCandidates("Example Song"), ["Example Artist"]).video?.id).toBe("normalMv")
    const live = [{ id: "x", title: "Live Forever (Official Video)", channelId: "c", channelTitle: "Oasis" }]
    expect(selectNormalMv(live, titleCandidates("Live Forever"), ["Oasis"]).video?.id).toBe("x")
  })

  it("builds queries from title, artists, units and characters", () => {
    expect(buildQuery("DAYBREAK FRONTLINE", ["Orangestar", "MORE MORE JUMP!"], ["MORE MORE JUMP!"], ["Hoshino Ichika"], "2DMV")).toBe(
      "DAYBREAK FRONTLINE Orangestar MORE MORE JUMP! Hoshino Ichika 2DMV",
    )
  })

  it("prefers VP9 + Opus WebM", () => {
    expect(formatSelector(1080).startsWith("bv*[height<=1080][vcodec^=vp9]+ba[acodec=opus]")).toBe(true)
  })
})

function fakeYouTube(byLabel: Record<string, string>) {
  const queries: [string, string | null][] = []
  const search = async (q: string, ch: string | null) => {
    queries.push([q, ch])
    for (const [label, key] of Object.entries(byLabel)) if (q.includes(label)) return videos(key)
    return []
  }
  return { search, queries }
}

function fakeDownload() {
  const calls: [string, string][] = []
  const download = async (url: string, dest: string) => {
    calls.push([url, dest])
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, "webm")
    return dest
  }
  return { download, calls }
}

describe("processTrack", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: OFFICIAL, titleAliases: {}, dryRun: false }
  })

  it("Hated by Life Itself end to end: 2DMV then 3DMV, never Lost Umbrella", async () => {
    const yt = fakeYouTube({ "2DMV": "hated_2dmv_search", "3DMV": "hated_3dmv_search" })
    const dl = fakeDownload()
    const out = await processTrack(track("hated_by_life_itself"), cfg, yt.search, dl.download, HATED_ALIASES)
    expect(out.status).toBe("selected")
    expect(dl.calls.map(([u]) => u)).toEqual(["https://www.youtube.com/watch?v=hated2d", "https://www.youtube.com/watch?v=hated3d"])
    // Short queries; each MV type found with its first query.
    expect(yt.queries.map(([q]) => q)).toEqual(["Hated by Life Itself 2DMV", "Hated by Life Itself 3DMV"])
    expect(yt.queries.every(([, ch]) => ch === OFFICIAL[0])).toBe(true)
    expect(await readSelection(cfg.autoFile)).toEqual({ song: "Hated by Life Itself", artists: "25-ji, Nightcord de., Hatsune Miku", pjsk_mvtype: "2dmv" })
  })

  it("downloads nothing when only wrong songs are found", async () => {
    const yt = fakeYouTube({ "2DMV": "hated_3dmv_search_only_wrong", "3DMV": "hated_3dmv_search_only_wrong" })
    const dl = fakeDownload()
    const out = await processTrack(track("hated_by_life_itself"), cfg, yt.search, dl.download, HATED_ALIASES)
    expect(out.status).toBe("no_video")
    expect(dl.calls).toEqual([])
    expect(existsSync(cfg.autoFile)).toBe(false)
  })

  it("DAYBREAK FRONTLINE: unmarked 2DMV then 3DMV; preference and fallback", async () => {
    const yt = fakeYouTube({ "2DMV": "daybreak_2dmv_search", "3DMV": "daybreak_3dmv_search" })
    const dl = fakeDownload()
    const out = await processTrack(track("daybreak_frontline"), cfg, yt.search, dl.download)
    expect(dl.calls.map(([u]) => u.split("=")[1])).toEqual(["daybreak2d", "daybreak3d"])
    expect(out.selection).toEqual({ song: "DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)", artists: "Orangestar, MORE MORE JUMP!", pjsk_mvtype: "2dmv" })
    expect(yt.queries[0]![0]).toBe("DAYBREAK FRONTLINE 2DMV")

    cfg.preferredMv = "3dmv"
    expect((await processTrack(track("daybreak_frontline"), cfg, fakeYouTube({}).search, fakeDownload().download)).selection?.pjsk_mvtype).toBe("3dmv")
    const hated = await processTrack(track("hated_by_life_itself"), cfg, fakeYouTube({ "2DMV": "hated_2dmv_search" }).search, fakeDownload().download, HATED_ALIASES)
    expect(hated.selection?.pjsk_mvtype).toBe("2dmv")
  })

  it("reuses existing files without searching", async () => {
    const t = track("daybreak_frontline")
    for (const mv of ["2dmv", "3dmv"] as const) {
      const p = backgroundPath(t.title, t.artistString, mv, root)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, "x")
    }
    const yt = fakeYouTube({})
    const dl = fakeDownload()
    expect((await processTrack(t, cfg, yt.search, dl.download)).status).toBe("selected")
    expect([yt.queries, dl.calls]).toEqual([[], []])
  })

  it("normal song, existing MP4 untouched", async () => {
    writeFileSync(join(root, "Example Song - Example Artist.mp4"), "old mp4")
    const dl = fakeDownload()
    const out = await processTrack(track("normal_song"), cfg, fakeYouTube({ "Example Song Example Artist": "normal_search" }).search, dl.download)
    expect(dl.calls[0]![1]).toBe(join(root, "Example Song - Example Artist.webm"))
    expect(out.selection).toEqual({ song: "Example Song", artists: "Example Artist", pjsk_mvtype: "" })
    expect(readFileSync(join(root, "Example Song - Example Artist.mp4"), "utf8")).toBe("old mp4")
  })

  it("does not select after a failed download or a track change", async () => {
    const failing = async (_: string, dest: string): Promise<string> => {
      mkdirSync(dirname(dest), { recursive: true })
      throw new Error("network down")
    }
    const yt = fakeYouTube({ "Example Song Example Artist": "normal_search" })
    expect((await processTrack(track("normal_song"), cfg, yt.search, failing)).status).toBe("no_video")
    expect((await processTrack(track("normal_song"), cfg, yt.search, fakeDownload().download, [], async () => false)).status).toBe("track_changed")
    expect(existsSync(cfg.autoFile)).toBe(false)
  })
})

describe("background_use.json writes", () => {
  let file: string
  beforeEach(() => {
    file = join(mkdtempSync(join(tmpdir(), "sel-")), "background_use.json")
  })

  it("writes atomically and skips unchanged contents", async () => {
    const sel = { song: "Example Song", artists: "Example Artist", pjsk_mvtype: "" as const }
    expect(await writeSelection(file, sel)).toBe(true)
    const mtime = statSync(file).mtimeMs
    await Bun.sleep(5)
    expect(await writeSelection(file, sel)).toBe(false)
    expect(statSync(file).mtimeMs).toBe(mtime)
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(sel)
    expect(readdirSync(dirname(file))).toEqual(["background_use.json"])
  })

  it("refuses invalid selections", async () => {
    await expect(writeSelection(file, { song: "", artists: "A", pjsk_mvtype: "" })).rejects.toThrow()
    await expect(writeSelection(file, { song: "S", artists: "A", pjsk_mvtype: "4dmv" as any })).rejects.toThrow()
    expect(existsSync(file)).toBe(false)
  })
})

describe("Normal songs: only the artist's own uploads", () => {
  const v = (id: string, title: string, channelTitle: string): Video => ({ id, title, channelId: `ch-${id}`, channelTitle })
  const cands = titleCandidates("Lemon")

  it("recognizes the artist's channels", () => {
    expect(isArtistChannel("Kenshi Yonezu", ["Kenshi Yonezu"])).toBe(true)
    expect(isArtistChannel("Kenshi Yonezu - Topic", ["Kenshi Yonezu"])).toBe(true)
    expect(isArtistChannel("KenshiYonezuVEVO", ["Kenshi Yonezu"])).toBe(true)
    expect(isArtistChannel("米津玄師 公式チャンネル", ["米津玄師"])).toBe(true)
    expect(isArtistChannel("Oasis Official", ["Oasis"])).toBe(true)
    expect(isArtistChannel("Ayase / YOASOBI", ["YOASOBI"])).toBe(true)
    expect(isArtistChannel("Ayase / YOASOBI", ["Ayase"])).toBe(true)
    expect(isArtistChannel("DECO*27 × 初音ミク", ["DECO*27"])).toBe(true)
    expect(isArtistChannel("YOASOBI Fans / Archive", ["YOASOBI"])).toBe(false)
    expect(isArtistChannel("Kenshi Yonezu Fan Club", ["Kenshi Yonezu"])).toBe(false)
    expect(isArtistChannel("Lyrics Hub", ["Kenshi Yonezu"])).toBe(false)
  })

  it("takes YOASOBI's MV from the shared Ayase / YOASOBI channel", () => {
    const results = [v("fan", "ハルジオン / YOASOBI (cover)", "Someone"), v("mv", "YOASOBI「ハルジオン」Official Music Video", "Ayase / YOASOBI")]
    expect(selectNormalMv(results, titleCandidates("ハルジオン"), ["YOASOBI"]).video?.id).toBe("mv")
  })

  it("rejects fan uploads even when they credit the artist", () => {
    const fan = [v("fan", "Kenshi Yonezu - Lemon (Lyrics)", "Lyrics Hub"), v("reup", "米津玄師 Lemon MV", "J-Pop Archive")]
    expect(selectNormalMv(fan, cands, ["Kenshi Yonezu", "米津玄師"]).video).toBeNull()
  })

  it("rejects covers and fan-made videos on any channel", () => {
    for (const title of ["Lemon (cover)", "Lemon 歌ってみた", "Lemon fan made MV", "Lemon AMV", "Lemon 弾いてみた", "Lemon MMD"]) {
      expect(selectNormalMv([v("x", title, "Kenshi Yonezu")], cands, ["Kenshi Yonezu"]).video).toBeNull()
    }
  })

  it("prefers the artist's MV over the Topic channel's audio", () => {
    const results = [v("topic", "Lemon", "Kenshi Yonezu - Topic"), v("mv", "Lemon", "Kenshi Yonezu")]
    expect(selectNormalMv(results, cands, ["Kenshi Yonezu"]).video?.id).toBe("mv")
    expect(selectNormalMv(results.slice(0, 1), cands, ["Kenshi Yonezu"]).video?.id).toBe("topic")
  })
})
