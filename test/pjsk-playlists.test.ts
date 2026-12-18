import { beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { processTrack, type DownloaderConfig } from "../src/lib/bgdl"
import { selectPjskMv, titleCandidates } from "../src/lib/bgdl/match"
import { DEFAULT_PJSK_PLAYLISTS, PjskPlaylistCache, parsePlaylist, parsePlaylistsEnv } from "../src/lib/bgdl/pjsk-playlists"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"

const SPOTIFY = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "spotify_currently_playing.json"), "utf8"))
const [JP2D, JP3D, GLOBAL] = DEFAULT_PJSK_PLAYLISTS as [any, any, any]

const PLAYLISTS: Record<string, any> = {
  [JP2D.id]: {
    channel: "プロジェクトセカイ",
    entries: [
      { id: "jpLost", title: "ロストアンブレラ / 25時、ナイトコードで。 × 初音ミク" },
      { id: "jpDay2d", title: "DAYBREAK FRONTLINE / MORE MORE JUMP！ × 初音ミク" },
      { id: "gone", title: "[Deleted video]" },
      { id: "untitled", title: null },
    ],
  },
  [JP3D.id]: { channel: "プロジェクトセカイ", entries: [{ id: "jpDay3d", title: "DAYBREAK FRONTLINE / MORE MORE JUMP！ × 初音ミク【3DMV】" }] },
  [GLOBAL.id]: {
    channel: "HATSUNE MIKU: COLORFUL STAGE!",
    entries: [
      { id: "enDay2d", title: "HATSUNE MIKU: COLORFUL STAGE! – DAYBREAK FRONTLINE by Orangestar 2DMV" },
      { id: "enSekai3d", title: "HATSUNE MIKU: COLORFUL STAGE! - SEKAI by DECO*27 & Shota Horie 3D Music Video" },
      { id: "enAnniv", title: "SAWTOWNE - Chu! Future☆Express! (HATSUNE MIKU: COLORFUL STAGE! 4th Anniversary Song)" },
    ],
  },
}
const runFor = (calls: string[]) => async (args: string[]) => {
  const id = new URL(args.at(-1)!).searchParams.get("list")!
  calls.push(id)
  return JSON.stringify(PLAYLISTS[id])
}

describe("Project SEKAI playlists", () => {
  it("parses entries: playlist type for JP, official channel, no deleted or untitled videos", () => {
    const v = parsePlaylist(PLAYLISTS[JP2D.id], JP2D)
    expect(v.map((x) => x.id)).toEqual(["jpLost", "jpDay2d"])
    expect(v[0]).toMatchObject({ mv: "2dmv", channelId: "UCdMGYXL38w6htx6Yf9YJa-w" })
    const g = parsePlaylist(PLAYLISTS[GLOBAL.id], GLOBAL)
    expect(g[0]!.mv).toBeUndefined()
    expect(g[1]!.title).toBe("SEKAI / by DECO*27 & Shota Horie 3D Music Video")
    expect(g[2]!.title).toBe("SAWTOWNE - Chu! Future☆Express! (HATSUNE MIKU: COLORFUL STAGE! 4th Anniversary Song)")
  })

  it("parses PJSK_PLAYLISTS", () => {
    expect(parsePlaylistsEnv("PLabcdefghijk:2dmv, bad, PLzzzzzzzzzzz:mixed:UCeWCjteIDYK34E7bCZBTcLA")).toEqual([
      { id: "PLabcdefghijk", kind: "2dmv", channelId: "UCdMGYXL38w6htx6Yf9YJa-w", name: "PLabcdefghijk" },
      { id: "PLzzzzzzzzzzz", kind: "mixed", channelId: "UCeWCjteIDYK34E7bCZBTcLA", name: "PLzzzzzzzzzzz" },
    ])
    expect(parsePlaylistsEnv("")).toBeNull()
  })

  it("gives the JP playlist of the type plus the global one, saved and reused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pl-"))
    const calls: string[] = []
    const c = new PjskPlaylistCache({ run: runFor(calls), dir, refreshMs: 3600_000 })
    expect((await c.videos("2dmv")).map((v) => v.id)).toEqual(["jpLost", "jpDay2d", "enDay2d", "enSekai3d", "enAnniv"])
    expect((await c.videos("3dmv")).map((v) => v.id)).toEqual(["jpDay3d", "enDay2d", "enSekai3d", "enAnniv"])
    expect(calls).toEqual([JP2D.id, GLOBAL.id, JP3D.id])
    const again: string[] = []
    await new PjskPlaylistCache({ run: runFor(again), dir, refreshMs: 3600_000 }).videos("2dmv")
    expect(again).toEqual([])
  })

  it("the unmarked JP 2DMV wins; the global one is used by its marker", async () => {
    const c = new PjskPlaylistCache({ run: runFor([]), dir: mkdtempSync(join(tmpdir(), "pl-")) })
    const pool2 = await c.videos("2dmv")
    const ch = [...new Set(pool2.map((v) => v.channelId))]
    expect(selectPjskMv(pool2, "2dmv", titleCandidates("DAYBREAK FRONTLINE"), ch).video?.id).toBe("jpDay2d")
    expect(selectPjskMv(pool2, "3dmv", titleCandidates("SEKAI"), ch).video?.id).toBe("enSekai3d")
    expect(selectPjskMv(pool2, "2dmv", titleCandidates("SEKAI"), ch).video).toBeNull()
  })
})

describe("processTrack with the playlists", () => {
  let root: string
  let cfg: DownloaderConfig
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bgdl-pl-"))
    cfg = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: ["UCdMGYXL38w6htx6Yf9YJa-w", "UCeWCjteIDYK34E7bCZBTcLA"], titleAliases: {}, dryRun: false }
  })
  const download = async (url: string, dest: string) => {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, url)
    return dest
  }

  it("downloads both MVs from the playlists without upload lists or searches", async () => {
    const c = new PjskPlaylistCache({ run: runFor([]), dir: mkdtempSync(join(tmpdir(), "pl-")) })
    const searched: string[] = []
    const listed: string[] = []
    const out = await processTrack(
      parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline), cfg,
      async (q) => (searched.push(q), []), download, [], async () => true, undefined,
      async (ch) => (listed.push(ch), []),
      (mv) => c.videos(mv),
    )
    expect(out.status).toBe("selected")
    expect(searched).toEqual([])
    expect(listed).toEqual([])
    expect(readFileSync(join(root, "pjsk", "2dmv", "DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm"), "utf8")).toBe("https://www.youtube.com/watch?v=jpDay2d")
    expect(readFileSync(join(root, "pjsk", "3dmv", "DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm"), "utf8")).toBe("https://www.youtube.com/watch?v=jpDay3d")
  })

  it("falls back to the upload lists when the playlists cannot be read", async () => {
    const listed: string[] = []
    await processTrack(
      parseCurrentlyPlaying(200, SPOTIFY.daybreak_frontline), cfg,
      async () => [], download, [], async () => true, undefined,
      async (ch) => (listed.push(ch), []),
      async () => {
        throw new Error("yt-dlp failed")
      },
    )
    expect(listed.length).toBeGreaterThan(0)
  })
})

describe("choosing between versions of the same song", () => {
  const JP = "UCdMGYXL38w6htx6Yf9YJa-w"
  const v = (id: string, title: string) => ({ id, title, channelId: JP, channelTitle: "", mv: "2dmv" as const })
  const pool = [
    v("another", "命に嫌われている。 / アナザーver. by 宵崎奏（25時、ナイトコードで。）"),
    v("vbs", "DAYBREAK FRONTLINE / Vivid BAD SQUAD × 初音ミク"),
    v("main", "命に嫌われている。 / 25時、ナイトコードで。 × 初音ミク"),
    v("mmj", "DAYBREAK FRONTLINE / MORE MORE JUMP！ × 初音ミク"),
  ]
  it("skips Another ver. unless the song asks for it", () => {
    expect(selectPjskMv(pool, "2dmv", titleCandidates("命に嫌われている。"), [JP]).video?.id).toBe("main")
    expect(selectPjskMv(pool, "2dmv", titleCandidates("命に嫌われている。 (Another Vocal Ver.)"), [JP]).video?.id).toBe("another")
  })
  it("prefers the version crediting the track's unit", () => {
    expect(selectPjskMv(pool, "2dmv", titleCandidates("DAYBREAK FRONTLINE"), [JP], undefined, ["MORE MORE JUMP!"]).video?.id).toBe("mmj")
    expect(selectPjskMv(pool, "2dmv", titleCandidates("DAYBREAK FRONTLINE"), [JP], undefined, ["Vivid BAD SQUAD"]).video?.id).toBe("vbs")
  })
})

describe("gameplay videos", () => {
  const JP = "UCdMGYXL38w6htx6Yf9YJa-w"
  const v = (id: string, title: string, mv?: "2dmv" | "3dmv") => ({ id, title, channelId: JP, channelTitle: "", ...(mv ? { mv } : {}) })
  it("rejects titles with a difficulty in any case", async () => {
    const { isGameplay } = await import("../src/lib/bgdl/match")
    for (const t of ["ロキ [MASTER 31]", "ロキ (Expert)", "ロキ hard 25", "ロキ APPEND 33", "ロキ Easy", "ロキ【NORMAL】"]) expect(isGameplay(t)).toBe(true)
    expect(isGameplay("ロキ / ワンダーランズ×ショウタイム × 鏡音リン【3DMV】")).toBe(false)
    expect(isGameplay("Hardcore / 2DMV")).toBe(false) // a word that only starts with one
    expect(isGameplay("Master of Puppets 2DMV", titleCandidates("Master of Puppets"))).toBe(false) // the song's own name
  })
  it("never picks one, even from the official lists", () => {
    const pool = [v("play", "ロキ [MASTER 31] 3DMV"), v("mv", "ロキ / ワンダーランズ×ショウタイム × 鏡音リン【3DMV】")]
    expect(selectPjskMv(pool, "3dmv", titleCandidates("ロキ"), [JP]).video?.id).toBe("mv")
    expect(selectPjskMv([v("play2", "ロキ expert", "2dmv")], "2dmv", titleCandidates("ロキ"), [JP]).video).toBeNull()
  })
})
