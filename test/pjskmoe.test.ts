import { beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { processTrack, type DownloaderConfig, type SekaiFn } from "../src/lib/bgdl"
import { detectPjsk, titleCandidates } from "../src/lib/bgdl/match"
import { readSelection } from "../src/lib/bgdl/selection"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"
import { PjskAssetClient, downloadSekaiMv, ffmpegArgs, findSekaiMv, matchMusic, mvDirectory, parseListing, parseS3Keys, pickVocal, type SekaiDb, type SekaiVocal } from "../src/lib/bgdl/pjskmoe"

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
// Folder listings in MoeSekai's directory-listing format; file bodies are their own paths.
const FILES = [
  "live/2dmode/sekai_mv/0253/0253.mp4",
  "live/2dmode/original_mv/0001/0001.mp4",
  "music/long/se_0253_01/se_0253_01.mp3",
]
const body = (key: string) => `bytes of ${key}`
const sha = (key: string) => createHash("sha256").update(body(key)).digest("hex")

function listing(prefix: string, corrupt = false) {
  const files = FILES.filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
  if (files.length === 0) return null
  return {
    format: "directory-listing",
    version: 1,
    view: "storage",
    path: prefix,
    directories: [],
    files: files.map((k) => ({ name: k.slice(prefix.length), size: body(k).length, sha256: corrupt ? "0".repeat(64) : sha(k), extension: "mp4" })),
  }
}

function fakeFetch(opts: { down?: string[]; corrupt?: boolean } = {}) {
  const urls: string[] = []
  const fetch = async (url: string) => {
    urls.push(url)
    const u = new URL(url)
    if (u.hostname === "master.test") return Response.json(MASTER[u.pathname.slice(1)] ?? null, { status: MASTER[u.pathname.slice(1)] ? 200 : 404 })
    if (u.hostname === "en.test") return Response.json(EN)
    if (u.hostname === "i18n.test") return Response.json({ "253": "DAYBREAK FRONTLINE" })
    if (opts.down?.includes(u.hostname)) return new Response("bad gateway", { status: 502 })
    const path = decodeURIComponent(u.pathname.replace(/^\/sekai-jp-assets\//, ""))
    if (path.endsWith("/")) {
      const l = listing(path, opts.corrupt)
      return l ? Response.json(l) : new Response("not found", { status: 404 })
    }
    return FILES.includes(path) ? new Response(body(path)) : new Response("not found", { status: 404 })
  }
  return { fetch, urls }
}

const client = (f = fakeFetch(), extra = {}) =>
  new PjskAssetClient({
    masterUrl: "https://master.test",
    masterEnUrl: "https://en.test",
    i18nUrl: "https://i18n.test",
    assetUrls: ["https://main.test/sekai-jp-assets", "https://backup.test/sekai-jp-assets"],
    fetch: f.fetch,
    ...extra,
  })

const DB: SekaiDb = { musics: MUSICS, vocals: VOCALS, variants: MASTER["musicAssetVariants.json"] as any, altTitles: new Map([[74, ["Hitorinbo Envy"]]]) }

describe("Project SEKAI song matching", () => {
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

  it("parses MoeSekai and S3 folder listings", () => {
    expect(parseListing(JSON.stringify(listing("live/2dmode/sekai_mv/0253/")), "live/2dmode/sekai_mv/0253/")).toEqual([
      { key: "live/2dmode/sekai_mv/0253/0253.mp4", size: body(FILES[0]!).length, sha256: sha(FILES[0]!) },
    ])
    expect(parseListing("<ListBucketResult><Contents><Key>a/b.mp4</Key></Contents></ListBucketResult>", "a/")).toEqual([{ key: "a/b.mp4" }])
    expect(() => parseListing('{"format":"other"}', "a/")).toThrow(/unsupported/)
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
  const cands = titleCandidates("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)")

  it("finds the SEKAI MV video and the matching vocal's audio", async () => {
    const plan = await findSekaiMv(client(), cands, ["Orangestar", "MORE MORE JUMP!"], daybreak)
    expect(plan?.kind).toBe("sekai_mv")
    expect(plan?.video.key).toBe("live/2dmode/sekai_mv/0253/0253.mp4")
    expect(plan?.audio?.key).toBe("music/long/se_0253_01/se_0253_01.mp3")
    expect(plan?.video.sha256).toBe(sha(FILES[0]!))
  })

  it("a missing folder means no MV; the original MV is used only when allowed", async () => {
    const none = { units: [], characters: [] }
    expect(await findSekaiMv(client(), titleCandidates("Tell Your World"), [], none)).toBeNull()
    const plan = await findSekaiMv(client(fakeFetch(), { allowOriginalMv: true, audio: false }), titleCandidates("Tell Your World"), [], none)
    expect(plan?.kind).toBe("original_mv")
    expect(plan?.audio).toBeNull()
  })

  it("loads master data once and caches folder listings", async () => {
    const f = fakeFetch()
    const c = client(f)
    await Promise.all([c.loadDb(), c.loadDb()])
    await findSekaiMv(c, cands, [], daybreak)
    await findSekaiMv(c, cands, [], daybreak)
    expect(f.urls.filter((u) => u.endsWith("/musics.json"))).toHaveLength(2) // JP + EN, once each
    expect(f.urls.filter((u) => u.endsWith("/sekai_mv/0253/"))).toHaveLength(1)
  })

  it("uses the backup mirror when the main one fails", async () => {
    const f = fakeFetch({ down: ["main.test"] })
    expect((await findSekaiMv(client(f), cands, [], daybreak))?.video.key).toBe("live/2dmode/sekai_mv/0253/0253.mp4")
    expect(f.urls.some((u) => u.startsWith("https://backup.test/"))).toBe(true)
  })

  it("reports unreachable files as an error, not as 'no MV'", async () => {
    await expect(findSekaiMv(client(fakeFetch({ down: ["main.test", "backup.test"] })), cands, [], daybreak)).rejects.toThrow(/HTTP 502/)
  })
})

describe("downloadSekaiMv", () => {
  const daybreak = detectPjsk("DAYBREAK FRONTLINE", ["MORE MORE JUMP!"])

  it("refuses a file whose SHA-256 does not match the listing, leaving nothing behind", async () => {
    const c = client(fakeFetch({ corrupt: true }))
    const plan = (await findSekaiMv(c, titleCandidates("DAYBREAK FRONTLINE"), [], daybreak))!
    const root = mkdtempSync(join(tmpdir(), "pjskmoe-"))
    const dest = join(root, "pjsk", "2dmv", "x.webm")
    await expect(downloadSekaiMv(c, plan, dest)).rejects.toThrow(/SHA-256 mismatch/)
    expect(existsSync(dest)).toBe(false)
    expect(readdirSync(dirname(dest))).toEqual([])
  })
})

describe("processTrack with pjsk.moe", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-pjskmoe-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: ["UC"], titleAliases: {}, dryRun: false, pjskSources: ["pjskmoe", "youtube"] }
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

  it("takes the 2DMV from the game files and searches YouTube only for the 3DMV", async () => {
    const s = fakeSekai("downloaded")
    const yt = youtube()
    const out = await processTrack(track, cfg, yt.search, noDownload, [], async () => true, s.fn)
    expect(s.calls).toEqual([join(root, "pjsk", "2dmv", "DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki) - Orangestar, MORE MORE JUMP!.webm")])
    expect(yt.queries.every((q) => !q.includes("2DMV"))).toBe(true)
    expect(yt.queries[0]).toContain("3DMV")
    expect(out.status).toBe("selected")
    expect((await readSelection(cfg.autoFile))?.pjsk_mvtype).toBe("2dmv")
  })

  it("falls back to YouTube when the game files have nothing or fail", async () => {
    for (const r of ["not_found", "failed"] as const) {
      const yt = youtube()
      await processTrack(track, cfg, yt.search, noDownload, [], async () => true, fakeSekai(r).fn)
      expect(yt.queries[0]).toBe("DAYBREAK FRONTLINE 2DMV")
    }
  })

  it("PJSK_MV_SOURCES=pjskmoe never searches YouTube", async () => {
    cfg.pjskSources = ["pjskmoe"]
    const yt = youtube()
    const out = await processTrack(track, cfg, yt.search, noDownload, [], async () => true, fakeSekai("not_found").fn)
    expect(yt.queries).toEqual([])
    expect(out.status).toBe("no_video")
    expect(existsSync(cfg.autoFile)).toBe(false)
  })
})

describe("Project SEKAI source default", () => {
  it("uses only pjsk.moe unless PJSK_MV_SOURCES says otherwise", async () => {
    const { loadConfig } = await import("../src/lib/bgdl")
    const saved = process.env.PJSK_MV_SOURCES
    delete process.env.PJSK_MV_SOURCES
    try {
      const cfg = await loadConfig(true)
      expect(cfg.pjskSources).toEqual(["pjskmoe"])
      expect(cfg.officialChannels).toEqual([]) // no YouTube lookups for Project SEKAI
    } finally {
      if (saved !== undefined) process.env.PJSK_MV_SOURCES = saved
    }
  })
})
