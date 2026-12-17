import { beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { findVideo, pjskSongQueries, processTrack, type DownloaderConfig, type SongLookupFn } from "../src/lib/bgdl"
import { titleCandidates, type Video } from "../src/lib/bgdl/match"
import { PjskDbClient, matchSong, type PjskDb } from "../src/lib/bgdl/pjskmoe"
import { readSelection } from "../src/lib/bgdl/selection"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"

const fixtures = join(import.meta.dir, "fixtures")
const SPOTIFY = JSON.parse(readFileSync(join(fixtures, "spotify_currently_playing.json"), "utf8"))
const YT = JSON.parse(readFileSync(join(fixtures, "youtube_results.json"), "utf8"))
const JP_CHANNEL = "UCdMGYXL38w6htx6Yf9YJa-w"
const EN_CHANNEL = "UCeWCjteIDYK34E7bCZBTcLA"
const videos = (key: string): Video[] => YT[key].map((v: any) => ({ id: v.id, title: v.title, channelId: v.channel_id, channelTitle: v.channel_title }))

// Shapes follow metadata.pjsk.moe/{jp,en}/master/musics.json and pjsk.moe's alias list.
const JP = [
  { id: 2, title: "ロキ", lyricist: "みきとP", composer: "みきとP", arranger: "みきとP" },
  { id: 74, title: "独りんぼエンヴィー", lyricist: "koyori", composer: "koyori", arranger: "koyori" },
  { id: 22, title: "命に嫌われている", lyricist: "カンザキイオリ", composer: "カンザキイオリ", arranger: "カンザキイオリ" },
  { id: 253, title: "DAYBREAK FRONTLINE", lyricist: "Orangestar", composer: "Orangestar", arranger: "-" },
  { id: 596, title: "D/N/A", lyricist: "Kanaria", composer: "Kanaria", arranger: "Kanaria" },
  { id: 900, title: "Twin", lyricist: "A", composer: "A", arranger: "-" },
  { id: 901, title: "Twin", lyricist: "B", composer: "B", arranger: "-" },
]
const EN = [
  { id: 74, title: "Hitorinbo Envy" },
  { id: 22, title: "Hated by Life" },
  { id: 253, title: "DAYBREAK FRONTLINE" },
]
const ALIASES = { musics: [{ music_id: 2, aliases: ["roki", "rk", "02"] }, { music_id: 596, aliases: ["dna"] }] }

const DB: PjskDb = {
  musics: JP,
  english: new Map(EN.map((m) => [m.id, m.title])),
  aliases: new Map(ALIASES.musics.map((a) => [a.music_id, a.aliases])),
}

describe("pjsk.moe song matching", () => {
  it("matches the Japanese or English title exactly", () => {
    // Spotify's English title differs from the game's; its Japanese title matches (punctuation ignored).
    expect("id" in matchSong(DB, titleCandidates("Hated by Life Itself"), [])).toBe(false)
    expect(matchSong(DB, titleCandidates("Hated by Life Itself", ["命に嫌われている。"]), [])).toMatchObject({ id: 22, title: "命に嫌われている", titleEn: "Hated by Life" })
    expect(matchSong(DB, titleCandidates("Hated by Life"), [])).toMatchObject({ id: 22 })
    expect(matchSong(DB, titleCandidates("独りんぼエンヴィー"), [])).toMatchObject({ id: 74, titleEn: "Hitorinbo Envy" })
    expect(matchSong(DB, titleCandidates("DAYBREAK FRONTLINE (feat. Hoshino Ichika & Tenma Saki)"), [])).toMatchObject({ id: 253 })
    expect(matchSong(DB, titleCandidates("D/N/A"), [])).toMatchObject({ id: 596, titleEn: null })
    // Containing a title is not enough.
    expect("id" in matchSong(DB, titleCandidates("DAYBREAK"), [])).toBe(false)
  })

  it("uses aliases only when no title matches, and never very short ones", () => {
    expect(matchSong(DB, titleCandidates("Roki"), [])).toMatchObject({ id: 2, title: "ロキ" })
    expect(matchSong(DB, titleCandidates("DNA"), [])).toMatchObject({ id: 596 })
    expect("id" in matchSong(DB, titleCandidates("rk"), [])).toBe(false)
  })

  it("narrows duplicate titles by creator and refuses when it cannot", () => {
    expect(matchSong(DB, titleCandidates("Twin"), ["B", "Leo/need"])).toMatchObject({ id: 901 })
    const r = matchSong(DB, titleCandidates("Twin"), ["Leo/need"])
    expect("id" in r).toBe(false)
    expect(r.reason).toContain("ambiguous")
  })

  it("builds Japanese-then-English queries", () => {
    expect(pjskSongQueries({ title: "命に嫌われている", titleEn: "Hated by Life" }, "2dmv")).toEqual([
      "命に嫌われている 2DMV",
      "Hated by Life 2DMV",
      "命に嫌われている プロセカ 2DMV",
      "命に嫌われている",
      "Hated by Life",
    ])
    expect(pjskSongQueries({ title: "D/N/A", titleEn: null }, "3dmv")).toEqual(["D/N/A 3DMV", "D/N/A プロセカ 3DMV", "D/N/A"])
  })
})

describe("PjskDbClient", () => {
  function fakeFetch(down: string[] = []) {
    const urls: string[] = []
    const fetch = async (url: string) => {
      urls.push(url)
      const u = new URL(url)
      if (down.includes(u.hostname)) return new Response("bad gateway", { status: 502 })
      if (u.pathname === "/jp/master/musics.json") return Response.json(JP)
      if (u.pathname === "/en/master/musics.json") return Response.json(EN)
      if (u.hostname === "alias.test") return Response.json(ALIASES)
      return new Response("not found", { status: 404 })
    }
    return { fetch, urls }
  }
  const client = (f: ReturnType<typeof fakeFetch>) => new PjskDbClient({ metadataUrls: ["https://main.test", "https://backup.test"], aliasUrl: "https://alias.test/a.json", fetch: f.fetch })

  it("loads once and looks songs up", async () => {
    const f = fakeFetch()
    const c = client(f)
    const [a, b] = await Promise.all([c.lookup(titleCandidates("Hated by Life"), []), c.lookup(titleCandidates("Roki"), [])])
    expect([a?.id, b?.id]).toEqual([22, 2])
    expect(await c.lookup(titleCandidates("Not A Song"), [])).toBeNull()
    expect(f.urls.filter((u) => u.endsWith("/jp/master/musics.json"))).toHaveLength(1)
  })

  it("uses the backup mirror, and fails loudly when both are down", async () => {
    const f = fakeFetch(["main.test"])
    expect((await client(f).lookup(titleCandidates("D/N/A"), []))?.id).toBe(596)
    expect(f.urls.some((u) => u.startsWith("https://backup.test/jp/"))).toBe(true)
    await expect(client(fakeFetch(["main.test", "backup.test"])).lookup(titleCandidates("D/N/A"), [])).rejects.toThrow(/HTTP 502/)
  })
})

describe("processTrack with the pjsk.moe song list", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-pjskdb-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: [JP_CHANNEL, EN_CHANNEL], titleAliases: {}, dryRun: false }
  })
  const lookup = (client = DB): SongLookupFn => async (candidates, artists) => {
    const r = matchSong(client, candidates, artists)
    return "id" in r ? r : null
  }
  function fakeYouTube(byQuery: Record<string, string>) {
    const calls: [string, string | null][] = []
    const search = async (q: string, ch: string | null) => {
      calls.push([q, ch])
      return ch === JP_CHANNEL && byQuery[q] ? videos(byQuery[q]!) : []
    }
    return { search, calls }
  }
  function fakeDownload() {
    const calls: string[] = []
    const download = async (url: string, dest: string) => {
      calls.push(url)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, "webm")
      return dest
    }
    return { download, calls }
  }

  it("searches with the game's Japanese title", async () => {
    const t = parseCurrentlyPlaying(200, SPOTIFY.hated_by_life_itself)
    const yt = fakeYouTube({ "命に嫌われている 2DMV": "hated_2dmv_search", "命に嫌われている 3DMV": "hated_3dmv_search" })
    const dl = fakeDownload()
    // Spotify's Japanese title (from localizedTitles) identifies the song.
    const out = await processTrack(t, cfg, yt.search, dl.download, ["命に嫌われている。"], async () => true, lookup())
    expect(dl.calls).toEqual(["https://www.youtube.com/watch?v=hated2d", "https://www.youtube.com/watch?v=hated3d"])
    // A confident hit on the JP channel stops before the global channel is searched.
    expect(yt.calls).toEqual([
      ["命に嫌われている 2DMV", JP_CHANNEL],
      ["命に嫌われている 3DMV", JP_CHANNEL],
    ])
    expect(out.status).toBe("selected")
    expect(await readSelection(cfg.autoFile)).toMatchObject({ song: "Hated by Life Itself", pjsk_mvtype: "2dmv" })
  })

  it("falls back to the Spotify title when pjsk.moe is down or the song is not listed", async () => {
    const t = parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline)
    for (const fn of [async () => { throw new Error("down") }, async () => null] as SongLookupFn[]) {
      const yt = fakeYouTube({})
      await processTrack(t, cfg, yt.search, fakeDownload().download, [], async () => true, fn)
      expect(yt.calls[0]).toEqual(["DAYBREAK FRONTLINE 2DMV", JP_CHANNEL])
    }
  })
})

describe("findVideo across channels", () => {
  it("stops at the first confident hit before searching the next channel", async () => {
    const calls: string[] = []
    const search = async (_q: string, ch: string | null) => (calls.push(ch!), ch === "A" ? videos("hated_2dmv_search") : [])
    const cands = titleCandidates("命に嫌われている。")
    const { selectPjskMv } = await import("../src/lib/bgdl/match")
    const found = await findVideo(search, ["命に嫌われている。 2DMV"], ["A", "B"], (r) => selectPjskMv(r, "2dmv", cands, ["UCdMGYXL38w6htx6Yf9YJa-w"]))
    expect(found.video?.id).toBe("hated2d")
    expect(calls).toEqual(["A"])
  })
})
