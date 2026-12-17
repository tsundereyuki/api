import { beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { processTrack, type DownloaderConfig, type SekaiFn } from "../src/lib/bgdl"
import { detectPjsk, titleCandidates } from "../src/lib/bgdl/match"
import { readSelection } from "../src/lib/bgdl/selection"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"
import { SekaiBestClient, ffmpegArgs, findSekaiMv, matchMusic, mvDirectory, parseS3Keys, pickVocal, type SekaiDb, type SekaiVocal } from "../src/lib/bgdl/sekaibest"

const SPOTIFY = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "spotify_currently_playing.json"), "utf8"))

// Shapes follow sekai-master-db-diff; IDs and names match the real data for these songs.
const MUSICS = [
  { id: 1, title: "Tell Your World", lyricist: "kz", composer: "kz", arranger: "kz" },
  { id: 74, title: "独りんぼエンヴィー", lyricist: "koyori", composer: "koyori", arranger: "koyori" },
  { id: 253, title: "DAYBREAK FRONTLINE", lyricist: "Orangestar", composer: "Orangestar", arranger: "-" },
  { id: 900, title: "Twin", lyricist: "A", composer: "A", arranger: "-" },
  { id: 901, title: "Twin", lyricist: "B", composer: "B", arranger: "-" },
]
const chars = (...ids: number[]) => ids.map((characterId) => ({ characterType: "game_character", characterId }))
const VOCALS: SekaiVocal[] = [
  { id: 626, musicId: 253, musicVocalType: "virtual_singer", caption: "バーチャル・シンガーver.", characters: [{ characterType: "outside_character", characterId: 2 }], assetbundleName: "vs_0253_01" },
  { id: 627, musicId: 253, musicVocalType: "sekai", caption: "セカイver.", characters: chars(21, 5, 6, 7, 8), assetbundleName: "se_0253_01" },
  { id: 1647, musicId: 253, musicVocalType: "another_vocal", caption: "アナザーボーカルver.", characters: chars(1), assetbundleName: "an_0253_01" },
  { id: 9, musicId: 74, musicVocalType: "sekai", caption: "セカイver.", characters: chars(17, 18, 19, 20), assetbundleName: "se_0074_01" },
]
const MASTER: Record<string, unknown> = {
  "musics.json": MUSICS,
  "musicVocals.json": VOCALS,
  "musicAssetVariants.json": [{ musicVocalId: 9, musicAssetType: "mv", assetbundleName: "0074_v" }],
}
const EN = [{ id: 74, title: "Hitorinbo Envy" }]
const LISTINGS: Record<string, string[]> = {
  "live/2dmode/sekai_mv/0253/": ["live/2dmode/sekai_mv/0253/0253.mp4", "live/2dmode/sekai_mv/0253/0253.acb"],
  "live/2dmode/original_mv/0001/": ["live/2dmode/original_mv/0001/0001.mp4"],
}

function fakeFetch(opts: { assetStatus?: number } = {}) {
  const urls: string[] = []
  const fetch = async (url: string) => {
    urls.push(url)
    const u = new URL(url)
    if (u.hostname === "master.test") return Response.json(MASTER[u.pathname.slice(1)] ?? null, { status: MASTER[u.pathname.slice(1)] ? 200 : 404 })
    if (u.hostname === "en.test") return Response.json(EN)
    if (u.hostname === "i18n.test") return Response.json({ "253": "DAYBREAK FRONTLINE" })
    if (opts.assetStatus) return new Response("blocked", { status: opts.assetStatus })
    const prefix = u.searchParams.get("prefix")
    if (prefix !== null) {
      const keys = (LISTINGS[prefix] ?? []).map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")
      return new Response(`<?xml version="1.0"?><ListBucketResult>${keys}</ListBucketResult>`)
    }
    return new Response(`bytes of ${u.pathname}`)
  }
  return { fetch, urls }
}

const client = (f = fakeFetch(), extra = {}) =>
  new SekaiBestClient({ masterUrl: "https://master.test", masterEnUrl: "https://en.test", i18nUrl: "https://i18n.test", assetUrl: "https://assets.test/sekai-jp-assets", fetch: f.fetch, ...extra })

const DB: SekaiDb = { musics: MUSICS, vocals: VOCALS, variants: MASTER["musicAssetVariants.json"] as any, altTitles: new Map([[74, ["Hitorinbo Envy"]]]) }

describe("sekai.best matching", () => {
  it("matches the Japanese, English or translated title exactly", () => {
    expect(matchMusic(DB, titleCandidates("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)"), []).music?.id).toBe(253)
    expect(matchMusic(DB, titleCandidates("Hitorinbo Envy"), []).music?.id).toBe(74)
    expect(matchMusic(DB, titleCandidates("独りんぼエンヴィー"), []).music?.id).toBe(74)
    // Containing a title is not enough.
    expect(matchMusic(DB, titleCandidates("DAYBREAK"), []).music).toBeNull()
  })

  it("narrows duplicate titles by creator and refuses when it cannot", () => {
    expect(matchMusic(DB, titleCandidates("Twin"), ["B", "Leo/need"]).music?.id).toBe(901)
    const r = matchMusic(DB, titleCandidates("Twin"), ["Leo/need"])
    expect(r.music).toBeNull()
    expect(r.reason).toContain("ambiguous")
  })

  it("picks the vocal matching the credited unit and characters", () => {
    const vocals = VOCALS.filter((v) => v.musicId === 253)
    expect(pickVocal(vocals, detectPjsk("DAYBREAK FRONTLINE", ["Orangestar", "MORE MORE JUMP!"]))?.assetbundleName).toBe("se_0253_01")
    expect(pickVocal(vocals, { units: [], characters: ["Hoshino Ichika"] })?.assetbundleName).toBe("an_0253_01")
    // No overlap: the SEKAI version comes first.
    expect(pickVocal(vocals, { units: [], characters: [] })?.musicVocalType).toBe("sekai")
    expect(pickVocal([], { units: [], characters: [] })).toBeNull()
  })

  it("uses an MV variant folder when the vocal has one", () => {
    expect(mvDirectory(DB, MUSICS[2]!, VOCALS[1]!)).toBe("0253")
    expect(mvDirectory(DB, MUSICS[1]!, VOCALS[3]!)).toBe("0074_v")
  })

  it("parses S3 listings", () => {
    expect(parseS3Keys("<Contents><Key>a/it&#39;s.mp4</Key></Contents><Contents><Key>b&amp;c</Key></Contents>")).toEqual(["a/it's.mp4", "b&c"])
  })

  it("muxes to VP9 + Opus WebM, capped at the max height", () => {
    const args = ffmpegArgs("v.mp4", "a.mp3", "o.webm", 720)
    expect(args).toContain("libvpx-vp9")
    expect(args).toContain("libopus")
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=-2:'min(ih,720)'")
    expect(ffmpegArgs("v.mp4", null, "o.webm", 0)).toContain("-an")
  })
})

describe("findSekaiMv", () => {
  const daybreak = detectPjsk("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)", ["Orangestar", "MORE MORE JUMP!"])

  it("finds the SEKAI MV video and the matching vocal's audio", async () => {
    const plan = await findSekaiMv(client(), titleCandidates("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)"), ["Orangestar", "MORE MORE JUMP!"], daybreak)
    expect(plan).toMatchObject({
      kind: "sekai_mv",
      videoUrl: "https://assets.test/sekai-jp-assets/live/2dmode/sekai_mv/0253/0253.mp4",
      audioUrl: "https://assets.test/sekai-jp-assets/music/long/se_0253_01/se_0253_01.mp3",
      page: "https://sekai.best/music/253",
    })
  })

  it("uses the original MV only when allowed", async () => {
    expect(await findSekaiMv(client(), titleCandidates("Tell Your World"), [], { units: [], characters: [] })).toBeNull()
    const plan = await findSekaiMv(client(fakeFetch(), { allowOriginalMv: true }), titleCandidates("Tell Your World"), [], { units: [], characters: [] })
    expect(plan?.kind).toBe("original_mv")
    expect(plan?.audioUrl).toBeNull() // no vocal in the fixture
  })

  it("loads master data once", async () => {
    const f = fakeFetch()
    const c = client(f)
    await Promise.all([c.loadDb(), c.loadDb()])
    await c.loadDb()
    expect(f.urls.filter((u) => u.endsWith("/musics.json"))).toHaveLength(2) // JP + EN, once each
  })

  it("reports a refused asset request as an error, not as 'no MV'", async () => {
    const p = findSekaiMv(client(fakeFetch({ assetStatus: 403 })), titleCandidates("DAYBREAK FRONTLINE"), [], daybreak)
    await expect(p).rejects.toThrow(/HTTP 403/)
  })
})

describe("processTrack with sekai.best", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-sekai-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: ["UC"], titleAliases: {}, dryRun: false, pjskSources: ["sekaibest", "youtube"] }
  })
  const track = parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline)

  function fakeSekai(result: "downloaded" | "not_found" | "failed") {
    const calls: string[] = []
    const fn: SekaiFn = async ({ dest }) => {
      calls.push(dest)
      if (result === "downloaded") {
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, "webm")
      }
      return result
    }
    return { fn, calls }
  }
  const youtube = () => {
    const queries: string[] = []
    return { queries, search: async (q: string) => (queries.push(q), []) }
  }
  const noDownload = async () => {
    throw new Error("YouTube download not expected")
  }

  it("takes the 2DMV from sekai.best and searches YouTube only for the 3DMV", async () => {
    const s = fakeSekai("downloaded")
    const yt = youtube()
    const out = await processTrack(track, cfg, yt.search, noDownload, [], async () => true, s.fn)
    expect(s.calls).toEqual([join(root, "pjsk", "2dmv", "DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki) - Orangestar, MORE MORE JUMP!.webm")])
    expect(yt.queries.every((q) => !q.includes("2DMV"))).toBe(true)
    expect(yt.queries[0]).toContain("3DMV")
    expect(out.status).toBe("selected")
    expect((await readSelection(cfg.autoFile))?.pjsk_mvtype).toBe("2dmv")
  })

  it("falls back to YouTube when sekai.best has nothing or fails", async () => {
    for (const r of ["not_found", "failed"] as const) {
      const yt = youtube()
      await processTrack(track, cfg, yt.search, noDownload, [], async () => true, fakeSekai(r).fn)
      expect(yt.queries[0]).toBe("DAYBREAK FRONTLINE 2DMV")
    }
  })

  it("PJSK_MV_SOURCES=sekaibest never searches YouTube", async () => {
    cfg.pjskSources = ["sekaibest"]
    const yt = youtube()
    const out = await processTrack(track, cfg, yt.search, noDownload, [], async () => true, fakeSekai("not_found").fn)
    expect(yt.queries).toEqual([])
    expect(out.status).toBe("no_video")
    expect(existsSync(cfg.autoFile)).toBe(false)
  })
})
