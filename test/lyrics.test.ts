import { describe, expect, it, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import app from "../src/index"
import { clearSpotifyCache, saveAccessToken } from "../src/lib/spotify"
import { clearLyricsCache } from "../src/lib/lyrics"
import { clearCustomLyricsIndex } from "../src/lib/lyrics/custom"
import { clearMusixmatchToken } from "../src/lib/lyrics/musixmatch"
import { parseLyricsfile } from "../src/lib/lyrics/lyricsfile"
import { parseSpicyLyrics, spicyAttribution } from "../src/lib/lyrics/spicylyrics"
import { parseTtml } from "../src/lib/lyrics/ttml"
import { parseYrc } from "../src/lib/lyrics/netease"
import { parseKrc } from "../src/lib/lyrics/kugou"
import { parseQrc } from "../src/lib/lyrics/qqmusic"
import { decryptQrc, encryptQrc } from "../src/lib/lyrics/qrc-decrypt"
import { stripCredits } from "../src/lib/lyrics/chinese-services"
import { detectScript, normalizeText, parseLrc, textMatches } from "../src/lib/lyrics/utils"

const get = (path: string) => app.handle(new Request(`http://localhost${path}`))

describe("Lyrics helpers", () => {
  it("parses LRC with tags, multiple timestamps and offset", () => {
    const parsed = parseLrc("[ti:เพลง]\n[ar:ศิลปิน]\n[offset:200]\n[00:01.50][00:10.00]สวัสดี\n[00:05.123]안녕하세요")
    expect(parsed.tags.ti).toBe("เพลง")
    expect(parsed.synced).toBe(true)
    expect(parsed.lines.map((l) => l.text)).toEqual(["สวัสดี", "안녕하세요", "สวัสดี"])
    expect(parsed.lines[0]).toEqual({ startTime: 1300, endTime: 4923, text: "สวัสดี" })
    expect(parsed.lines[2]!.endTime).toBeNull()
  })

  it("normalizes text across scripts", () => {
    expect(normalizeText("ＬＥＭＯＮ")).toBe("lemon")
    expect(normalizeText("ทางของฝุ่น")).toBe("ทางของฝุ่น")
    expect(textMatches("Lemon (feat. Someone)", "lemon")).toBe(true)
    expect(textMatches("夜に駆ける", "夜に駆ける")).toBe(true)
    expect(textMatches("Dynamite", "Butter")).toBe(false)
  })

  it("detects scripts", () => {
    expect(detectScript("ทางของฝุ่น")).toBe("thai")
    expect(detectScript("夢ならばどれほどよかったでしょう")).toBe("japanese")
    expect(detectScript("사랑해요")).toBe("korean")
    expect(detectScript("後來的我們")).toBe("chinese")
    expect(detectScript("Hello world")).toBe("latin")
  })

  it("parses Spicy Lyrics syllable bodies (times in seconds) and attribution", () => {
    const body = {
      Type: "Syllable",
      source: "spicy_lyrics",
      UploadAttribution: { Uploader: { username: "up", url: "https://spicylyrics.org/uid/1" } },
      Content: [
        {
          Type: "Vocal",
          OppositeAligned: true,
          Lead: {
            StartTime: 1,
            EndTime: 2.5,
            Syllables: [
              { Text: "Hel", StartTime: 1, EndTime: 1.4, IsPartOfWord: true },
              { Text: "lo", StartTime: 1.4, EndTime: 1.8, IsPartOfWord: false },
              { Text: "world", StartTime: 1.8, EndTime: 2.5, IsPartOfWord: false },
            ],
          },
          Background: [{ Syllables: [{ Text: "ooh", StartTime: 2, EndTime: 2.4, IsPartOfWord: false }] }],
        },
      ],
    }
    const parsed = parseSpicyLyrics(body)!
    expect(parsed.type).toBe("syllable")
    expect(parsed.lines[0]).toMatchObject({ startTime: 1000, endTime: 2500, text: "Hello world", oppositeAligned: true })
    expect(parsed.lines[0]!.syllables![1]).toEqual({ text: "lo", startTime: 1400, endTime: 1800, isPartOfWord: false })
    expect(parsed.lines[0]!.background![0]!.text).toBe("ooh")
    expect(spicyAttribution(body)).toEqual({
      provider: "Spicy Lyrics",
      url: "https://spicylyrics.org",
      uploader: { username: "up", url: "https://spicylyrics.org/uid/1" },
    })
    expect(spicyAttribution({ source: "apple_music" })).toEqual({ provider: "Apple Music", url: null })
  })

  it("parses Lyricsfile documents with word timing", () => {
    const parsed = parseLyricsfile(
      [
        "version: '1.0'",
        "metadata:",
        "  title: Dynamite",
        "  artist: BTS",
        "  duration_ms: 199054",
        "  language: en",
        "lines:",
        "  - text: \"'Cause, ah-ah\"",
        "    start_ms: 200",
        "    end_ms: 1484",
        "    words:",
        "      - { text: \"'Cause, \", start_ms: 200, end_ms: 544 }",
        "      - { text: 'ah-', start_ms: 544, end_ms: 1014 }",
        "      - { text: 'ah', start_ms: 1014 }",
        "  - text: ''",
        "    start_ms: 1484",
        "    end_ms: 2000",
        "plain: |",
        "  'Cause, ah-ah",
      ].join("\n"),
    )
    expect(parsed.metadata).toMatchObject({ title: "Dynamite", artist: "BTS", duration: 199.054, language: "en" })
    expect(parsed.type).toBe("syllable")
    expect(parsed.lines[0]!.syllables).toEqual([
      { text: "'Cause,", startTime: 200, endTime: 544, isPartOfWord: false },
      { text: "ah-", startTime: 544, endTime: 1014, isPartOfWord: true },
      { text: "ah", startTime: 1014, endTime: 1484, isPartOfWord: false },
    ])
    expect(parsed.lrc).toBe("[00:00.20]'Cause, ah-ah\n[00:01.48]")
    expect(parsed.plain).toBe("'Cause, ah-ah")

    const lineOnly = parseLyricsfile({ lines: [{ text: "a", start_ms: 0, end_ms: 9, words: [{ text: "a", start_ms: 0 }] }] })
    expect(lineOnly.type).toBe("line")
    expect(parseLyricsfile({ lines: [{ text: "unsynced" }] }).type).toBe("static")
  })
})

describe("TTML", () => {
  it("parses word timing, joined syllables, background vocals and duet sides", () => {
    const ttml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xml:lang="ja"><body><div>
      <p begin="0:01.000" end="0:03.000" ttm:agent="v1"><span begin="0:01.000" end="0:01.500">夜</span><span begin="0:01.500" end="0:02.000">に</span> <span begin="0:02.000" end="0:03.000">駆&amp;ける</span><span ttm:role="x-bg"><span begin="0:02.5" end="0:03">(ah)</span></span></p>
      <p begin="4.5s" end="6000ms" ttm:agent="v2">Second voice</p>
    </div></body></tt>`
    const parsed = parseTtml(ttml)
    expect(parsed.language).toBe("ja")
    expect(parsed.wordTimed).toBe(true)
    expect(parsed.lines[0]).toMatchObject({ startTime: 1000, endTime: 3000, text: "夜に 駆&ける" })
    expect(parsed.lines[0]!.syllables!.map((s) => [s.text, s.isPartOfWord])).toEqual([
      ["夜", true],
      ["に", false],
      ["駆&ける", false],
    ])
    expect(parsed.lines[0]!.background).toEqual([{ text: "(ah)", startTime: 2500, endTime: 3000, isPartOfWord: false }])
    expect(parsed.lines[0]!.oppositeAligned).toBeUndefined()
    expect(parsed.lines[1]).toEqual({ startTime: 4500, endTime: 6000, text: "Second voice", oppositeAligned: true })
  })
})

describe("Lyrics defaults and masked words", () => {
  it("searches custom first; LYRICS_PROVIDERS is optional", async () => {
    const { getDefaultProviders } = await import("../src/lib/lyrics")
    const saved = process.env.LYRICS_PROVIDERS
    try {
      delete process.env.LYRICS_PROVIDERS
      expect(getDefaultProviders()[0]).toBe("custom")
      expect(getDefaultProviders()).toHaveLength(9)
      process.env.LYRICS_PROVIDERS = "netease,custom,kugou"
      expect(getDefaultProviders()).toEqual(["custom", "netease", "kugou"])
      process.env.LYRICS_PROVIDERS = "lrclib"
      expect(getDefaultProviders()).toEqual(["custom", "lrclib"])
    } finally {
      if (saved === undefined) delete process.env.LYRICS_PROVIDERS
      else process.env.LYRICS_PROVIDERS = saved
    }
  })

  it("fills a partly masked word only when one known word fits", async () => {
    const { uncensor } = await import("../src/lib/lyrics/uncensor")
    const make = (text: string) => ({
      provider: "qqmusic" as const, track: { title: "t", artist: null, album: null, duration: null }, type: "line" as const,
      synced: true, instrumental: false, lines: [{ startTime: 0, endTime: null, text }], lrc: "", plain: text, source: null,
      attribution: { provider: "x", url: null },
    })
    expect(uncensor(make("B***H, sit down")).lines[0]!.text).toBe("BITCH, sit down")
    expect(uncensor(make("Smoke w**d")).lines[0]!.text).toBe("Smoke weed")
    // Each partial mask fits one listed word; a word that is all stars is left alone without a reference.
    expect(uncensor(make("d**n **** d**e")).lines[0]!.text).toBe("damn **** dope")
    expect(uncensor(make("No masks here")).lines[0]!.text).toBe("No masks here")
    // A reference copy fills masks whose star count is off by one.
    expect(uncensor(make("Starboy mother****king"), [make("Starboy motherfucking")]).lines[0]!.text).toBe("Starboy motherfucking")
  })
})

describe("NetEase and QQ Music helpers", () => {
  it("parses YRC word timing and skips JSON credit lines", () => {
    const lines = parseYrc('{"t":0,"c":[{"tx":"作词: "},{"tx":"Ayase"}]}\n[1000,2000](1000,300,0)wan(1300,200,0)ted (1500,500,0)you\n[3000,1000](3000,500,0)夜(3500,500,0)に')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ startTime: 1000, endTime: 3000, text: "wanted you" })
    expect(lines[0]!.syllables!.map((s) => [s.text, s.isPartOfWord])).toEqual([["wan", true], ["ted", false], ["you", false]])
    expect(lines[1]!.text).toBe("夜に")
  })

  it("drops credits and the leading Title - Artist line", () => {
    const line = (startTime: number, text: string) => ({ startTime, endTime: null, text })
    const kept = stripCredits(
      [line(0, "夜に駆ける - YOASOBI"), line(940, "词：Ayase"), line(1300, "作曲 : Ayase"), line(1800, "沈むように"), line(9200, "二人だけの")],
      { songName: "夜に駆ける", artist: "YOASOBI" },
    )
    expect(kept.map((l) => l.text)).toEqual(["沈むように", "二人だけの"])

    // KuGou leads with "Artist - Title"; a colon in a sung line is kept.
    const kugou = stripCredits(
      [line(0, "YOASOBI - 夜に駆ける"), line(500, "合声编写：Ayase"), line(900, "Lyrics by：Ayase"), line(1800, "沈むように"), line(5000, "Note: 曲")],
      { songName: "夜に駆ける", artist: "YOASOBI" },
    )
    expect(kugou.map((l) => l.text)).toEqual(["沈むように", "Note: 曲"])
  })

  it("round-trips QQ's non-standard triple DES and parses QRC", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>\n<QrcInfos><LyricInfo LyricCount="1"><Lyric_1 LyricType="1" LyricContent="[ti:x]\n[1000,1000]Don&apos;t (1000,400)stop (1400,600)\n[2000,500]夜(2000,250)に(2250,250)\n"/></LyricInfo></QrcInfos>`
    const hex = encryptQrc(xml)
    expect(hex).toMatch(/^[0-9A-F]+$/)
    // Standard 3DES would not decrypt this; check it is not just zlib in the clear.
    expect(hex.startsWith("78")).toBe(false)
    const lines = parseQrc(decryptQrc(hex))
    expect(lines[0]).toMatchObject({ startTime: 1000, endTime: 2000, text: "Don't stop" })
    expect(lines[0]!.syllables!.map((s) => [s.text, s.startTime, s.endTime])).toEqual([["Don't", 1000, 1400], ["stop", 1400, 2000]])
    expect(lines[1]!.syllables!.map((s) => [s.text, s.isPartOfWord])).toEqual([["夜", true], ["に", false]])
  })

  it("parses KRC word offsets relative to the line start", () => {
    const lines = parseKrc("[language:abc]\n[27672,2784]<0,200,0>I've <200,144,0>been <344,176,0>tryna\n[30456,500]<0,250,0>夜<250,250,0>に")
    expect(lines[0]).toMatchObject({ startTime: 27672, endTime: 30456, text: "I've been tryna" })
    expect(lines[0]!.syllables!.map((s) => [s.text, s.startTime, s.endTime])).toEqual([
      ["I've", 27672, 27872],
      ["been", 27872, 28016],
      ["tryna", 28016, 28192],
    ])
    expect(lines[1]!.syllables!.map((s) => [s.text, s.isPartOfWord])).toEqual([["夜", true], ["に", false]])
  })
})

describe("GET /v3/lyrics", () => {
  const originalEnv = { ...process.env }
  const origFetch = globalThis.fetch
  let dir: string

  beforeEach(() => {
    clearLyricsCache()
    clearCustomLyricsIndex()
    clearMusixmatchToken()
    process.env = { ...originalEnv }
    delete process.env.SPICYLYRICS_API_KEY
    delete process.env.MUSIXMATCH_USER_TOKEN
    delete process.env.LYRICS_PROVIDERS
    dir = mkdtempSync(join(tmpdir(), "lyrics-test-"))
    process.env.LYRICS_DIR = dir
    process.env.LYRICS_CACHE_DIR = join(dir, ".cache")
  })

  afterEach(() => {
    globalThis.fetch = origFetch
    process.env = { ...originalEnv }
    rmSync(dir, { recursive: true, force: true })
  })

  it("lists the endpoint in the root response", async () => {
    const json = await (await get("/")).json()
    expect(json.endpoints.lyrics).toContain("/v3/lyrics")
  })

  it("requires songName when autoget=false", async () => {
    const res = await get("/v3/lyrics?autoget=false")
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain("songName")
    expect((await get("/v3/lyrics?autoget=maybe")).status).toBe(400)
  })

  it("explains when autoget cannot read Spotify", async () => {
    delete process.env.SPOTIFY_CLIENT_ID
    delete process.env.SPOTIFY_CLIENT_SECRET
    const res = await get("/v3/lyrics")
    expect(res.status).toBe(503)
    expect((await res.json()).error).toContain("autoget")
  })

  it("autogets lyrics for the Spotify track playing now", async () => {
    clearSpotifyCache()
    process.env.SPOTIFY_CLIENT_ID = "id"
    process.env.SPOTIFY_CLIENT_SECRET = "secret"
    await saveAccessToken("spotify_token", 3600)
    const lyricsUrls: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes("api.spotify.com"))
        return Response.json({
          is_playing: true,
          progress_ms: 2500,
          device: { name: "PC", type: "Computer", volume_percent: 50 },
          item: {
            id: "spotify123",
            name: "夜に駆ける",
            duration_ms: 261013,
            artists: [{ name: "YOASOBI", id: "a" }, { name: "Guest", id: "b" }],
            album: { name: "THE BOOK", images: [] },
            external_urls: { spotify: "https://open.spotify.com/track/spotify123" },
          },
        })
      lyricsUrls.push(u)
      return Response.json([
        {
          id: 7,
          trackName: "夜に駆ける",
          artistName: "YOASOBI",
          albumName: "THE BOOK",
          duration: 261,
          instrumental: false,
          plainLyrics: "a\nb\nc",
          syncedLyrics: "[00:01.00]a\n[00:02.00]b\n[00:30.00]c",
        },
      ])
    }) as typeof fetch

    const res = await get("/v3/lyrics?provider=lrclib")
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.autoget).toBe(true)
    expect(json.query).toMatchObject({ songName: "夜に駆ける", artist: "YOASOBI", album: "THE BOOK", spotifyId: "spotify123" })
    expect(json.nowPlaying).toMatchObject({ isPlaying: true, current: true, currentLine: 1, track: { id: "spotify123", name: "夜に駆ける" } })
    expect(json.nowPlaying.progressMs).toBeGreaterThanOrEqual(2500)
    expect(json.data.provider).toBe("lrclib")
    expect(lyricsUrls[0]).toContain(`artist_name=YOASOBI`)

    // An explicit songName wins over autoget.
    const manual = await (await get("/v3/lyrics?songName=Other&provider=lrclib")).json()
    expect(manual.autoget).toBe(false)
    expect(manual.nowPlaying).toBeUndefined()
    clearSpotifyCache()
  })

  it("rejects unknown providers", async () => {
    const res = await get("/v3/lyrics?songName=x&provider=lrclib,genius")
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain("genius")
  })

  it("skips an LRCLIB upload whose synced lyrics are in a different script than its plain lyrics", async () => {
    const bad = {
      id: 1,
      trackName: "Hug me",
      artistName: "Karu",
      albumName: "Hug me",
      duration: 225,
      instrumental: false,
      plainLyrics: "น้องมีฮัก Hug Me หน่อย",
      syncedLyrics: "[00:01.11] ラブなんです ハグして",
    }
    const good = { ...bad, id: 2, artistName: "Karu, Algorhythm Project", syncedLyrics: "[00:00.69] น้องมีฮัก hug me หน่อย" }
    globalThis.fetch = (async (url: string | URL | Request) =>
      String(url).includes("/get") ? Response.json(bad) : Response.json([bad, good])) as typeof fetch

    const json = await (await get("/v3/lyrics?songName=Hug%20me&artist=Karu&duration=225&provider=lrclib")).json()
    expect(json.data.source).toContain("/get/2")
    expect(json.data.lines[0].text).toBe("น้องมีฮัก hug me หน่อย")

    // With only the bad upload, its plain Thai lyrics are used instead of the Japanese synced ones.
    clearLyricsCache()
    globalThis.fetch = (async (url: string | URL | Request) =>
      String(url).includes("/get") ? Response.json(bad) : Response.json([bad])) as typeof fetch
    const only = await (await get("/v3/lyrics?songName=Hug%20me&artist=Karu&duration=225&provider=lrclib")).json()
    expect(only.data.synced).toBe(false)
    expect(only.data.lines[0].text).toBe("น้องมีฮัก Hug Me หน่อย")
  })

  it("returns synced lyrics from LRCLIB for a Japanese title", async () => {
    const urls: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url))
      return Response.json({
        id: 42,
        trackName: "夜に駆ける",
        artistName: "YOASOBI",
        albumName: "THE BOOK",
        duration: 261,
        instrumental: false,
        plainLyrics: "沈むように溶けてゆくように",
        syncedLyrics: "[00:00.80]沈むように溶けてゆくように",
      })
    }) as typeof fetch

    const res = await get(`/v3/lyrics?songName=${encodeURIComponent("夜に駆ける")}&artist=YOASOBI&pick=first`)
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.success).toBe(true)
    expect(json.data.provider).toBe("lrclib")
    expect(json.data.synced).toBe(true)
    expect(json.data.script).toBe("japanese")
    expect(json.data.lines[0]).toEqual({ startTime: 800, endTime: null, timestamp: "[00:00.80]", text: "沈むように溶けてゆくように" })
    expect(json.attempts.map((a: any) => [a.provider, a.status])).toEqual([
      ["custom", "skipped"],
      ["unison", "not_found"],
      ["lrclib", "found"],
    ])
    expect(urls[0]).toContain("unison.boidu.dev/lyrics?")
    expect(urls[1]).toContain("/get?")
    expect(urls[1]).toContain(encodeURIComponent("夜に駆ける"))
  })

  it("takes TTML from Unison, and falls back to LRC when that is all it has", async () => {
    const ttml = `<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="0:01.000" end="0:02.000"><span begin="0:01.000" end="0:02.000">Hello</span></p></div></body></tt>`
    let format = "ttml"
    globalThis.fetch = (async (url: string | URL | Request) =>
      String(url).includes("unison")
        ? Response.json({ success: true, data: { song: "Hello", artist: "Adele", format, syncType: "richsync", lyrics: format === "ttml" ? ttml : "[00:01.00]Hello" } })
        : new Response("unexpected", { status: 500 })) as typeof fetch

    const json = await (await get("/v3/lyrics?songName=Hello&artist=Adele&provider=unison")).json()
    expect(json.data).toMatchObject({ provider: "unison", type: "syllable", synced: true, lrc: "[00:01.00]Hello" })
    expect(json.data.lines[0].syllables[0]).toMatchObject({ text: "Hello", startTime: 1000, endTime: 2000 })

    format = "lrc"
    const lrc = await (await get("/v3/lyrics?songName=Hello&artist=Adele&provider=unison&nocache=1")).json()
    expect(lrc.data).toMatchObject({ provider: "unison", type: "line", synced: true })
    expect(lrc.data.lines[0]).toMatchObject({ startTime: 1000, text: "Hello" })
  })

  it("takes word-timed YRC from NetEase, and QQ Music LRC for a matching track", async () => {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes("163.com/api/search/get"))
        return Response.json({ code: 200, result: { songs: [
          { id: 9, name: "Hello (Live)", duration: 300000, artists: [{ name: "Adele" }], album: { name: "Live" } },
          { id: 7, name: "Hello", duration: 295000, artists: [{ name: "Adele" }], album: { name: "25" } },
        ] } })
      if (u.includes("163.com/api/song/lyric/v1")) {
        expect(u).toContain("id=7")
        return Response.json({ code: 200, yrc: { lyric: "[1000,1000](1000,1000,0)Hello" }, lrc: { lyric: "[00:01.00]Hello" } })
      }
      if (u.includes("client_search_cp"))
        return Response.json({ code: 0, data: { song: { list: [{ songmid: "m1", songname: "Hello", interval: 295, singer: [{ name: "Adele" }], albumname: "25" }] } } })
      if (u.includes("fcg_query_lyric_new")) return Response.json({ retcode: 0, lyric: "[00:00.00]Hello - Adele\n[00:01.00]Hello, it&apos;s me" })
      return new Response("unexpected", { status: 500 })
    }) as typeof fetch

    const ne = await (await get("/v3/lyrics?songName=Hello&artist=Adele&duration=295&provider=netease")).json()
    expect(ne.data).toMatchObject({ provider: "netease", type: "syllable", synced: true })
    expect(ne.data.attribution.url).toBe("https://music.163.com/#/song?id=7")

    const qq = await (await get("/v3/lyrics?songName=Hello&artist=Adele&duration=295&provider=qqmusic")).json()
    expect(qq.data).toMatchObject({ provider: "qqmusic", type: "line", lrc: "[00:01.00]Hello, it's me" })
  })

  it("prefers QQ Music's encrypted QRC over its LRC", async () => {
    const qrc = encryptQrc(`<QrcInfos><LyricInfo><Lyric_1 LyricType="1" LyricContent="[0,900]Hello (0,400)- (400,100)Adele(500,400)\n[1000,1000]Hello (1000,500)there(1500,500)\n"/></LyricInfo></QrcInfos>`)
    let body: any
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      if (u.includes("client_search_cp"))
        return Response.json({ code: 0, data: { song: { list: [{ songmid: "m1", songid: 42, songname: "Hello", interval: 295, singer: [{ name: "Adele" }], albumname: "25" }] } } })
      if (u.includes("musicu.fcg")) {
        body = JSON.parse(String(init?.body))
        return Response.json({ req: { code: 0, data: { qrc: 1, crypt: 1, lyric: qrc } } })
      }
      return new Response("unexpected", { status: 500 })
    }) as typeof fetch

    const json = await (await get("/v3/lyrics?songName=Hello&artist=Adele&duration=295&provider=qqmusic")).json()
    expect(body.req.param).toMatchObject({ songID: 42, qrc: 1 })
    expect(json.data).toMatchObject({ provider: "qqmusic", type: "syllable", lrc: "[00:01.00]Hello there" })
    expect(json.data.lines[0].syllables.map((x: any) => x.text)).toEqual(["Hello", "there"])
  })

  it("decrypts KuGou KRC, and sends search spaces as %20", async () => {
    const { deflateSync } = await import("node:zlib")
    const key = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69]
    const body = deflateSync(Buffer.from("[ti:Hello]\n[0,900]<0,900,0>Adele - Hello\n[1000,1000]<0,500,0>Hello <500,500,0>there"))
    const krc = Buffer.concat([Buffer.from("krc1"), Buffer.from(body.map((b, i) => b ^ key[i % 16]!))]).toString("base64")
    const urls: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
      urls.push(u)
      if (u.includes("/api/v3/search/song"))
        return Response.json({ status: 1, data: { info: [{ hash: "h1", songname: "Hello", singername: "Adele", duration: 295, album_name: "25" }] } })
      if (u.includes("krcs.kugou.com")) return Response.json({ status: 200, candidates: [{ id: "7", accesskey: "k" }] })
      if (u.includes("fmt=krc")) return Response.json({ status: 200, content: krc })
      return new Response("unexpected", { status: 500 })
    }) as typeof fetch

    const json = await (await get("/v3/lyrics?songName=Hello&artist=Adele&duration=295&provider=kugou")).json()
    expect(json.data).toMatchObject({ provider: "kugou", type: "syllable", lrc: "[00:01.00]Hello there" })
    expect(json.data.lines[0].syllables.map((x: any) => x.text)).toEqual(["Hello", "there"])
    expect(urls[0]).toContain("keyword=Hello%20Adele")
  })

  it("asks every provider and picks word-by-word over line-by-line, earlier provider breaking ties", async () => {
    const ttml = `<tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="0:01.000" end="0:02.000"><span begin="0:01.000" end="0:02.000">Hello</span></p></div></body></tt>`
    const lrclib = { id: 1, trackName: "Hello", artistName: "Adele", albumName: "25", duration: 295, instrumental: false, plainLyrics: "Hello", syncedLyrics: "[00:01.00]Hello" }
    let unisonFormat = "ttml"
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes("lrclib")) return Response.json(lrclib)
      if (u.includes("unison"))
        return Response.json({ success: true, data: { song: "Hello", artist: "Adele", format: unisonFormat, lyrics: unisonFormat === "ttml" ? ttml : "[00:01.00]Hello" } })
      return new Response("down", { status: 500 })
    }) as typeof fetch

    // Unison comes after LRCLIB in this order, but it is word timed, so it wins.
    const best = await (await get("/v3/lyrics?songName=Hello&artist=Adele&provider=lrclib,unison,kugou")).json()
    expect(best.pick).toBe("best")
    expect(best.data).toMatchObject({ provider: "unison", type: "syllable" })
    expect(best.attempts).toEqual([
      { provider: "lrclib", status: "found", type: "line" },
      { provider: "unison", status: "found", type: "syllable", selected: true },
      { provider: "kugou", status: "error", message: "KuGou responded with status 500" },
    ])

    // Both line timed: the earlier provider wins.
    unisonFormat = "lrc"
    const tie = await (await get("/v3/lyrics?songName=Hello&artist=Adele&provider=lrclib,unison&nocache=1")).json()
    expect(tie.data.provider).toBe("lrclib")

    // pick=first stops at the first provider with lyrics.
    unisonFormat = "ttml"
    const first = await (await get("/v3/lyrics?songName=Hello&artist=Adele&provider=lrclib,unison&pick=first&nocache=1")).json()
    expect(first.data.provider).toBe("lrclib")
    expect(first.attempts.map((a: any) => a.provider)).toEqual(["lrclib"])

    const bad = await get("/v3/lyrics?songName=Hello&pick=fastest")
    expect(bad.status).toBe(400)
  })

  it("keeps found lyrics in LYRICS_CACHE_DIR and answers from the file after a restart", async () => {
    const { readdirSync, readFileSync, writeFileSync: write } = await import("node:fs")
    const cacheDir = process.env.LYRICS_CACHE_DIR!
    let calls = 0
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls++
      if (String(url).includes("nothing")) return new Response("[]", { status: String(url).includes("/get") ? 404 : 200 })
      return Response.json({ id: 5, trackName: "Cached", artistName: "Artist", albumName: null, duration: 100, instrumental: false, plainLyrics: "x", syncedLyrics: "[00:01.00]From the network" })
    }) as typeof fetch

    const url = "/v3/lyrics?songName=Cached&artist=Artist&provider=lrclib"
    expect((await (await get(url)).json()).cached).toBe(false)
    const files = readdirSync(cacheDir).filter((f) => f.endsWith(".json"))
    expect(files).toHaveLength(1)
    const before = calls

    // A restart empties memory; the file answers without asking LRCLIB again.
    clearLyricsCache({ files: false })
    const again = await (await get(url)).json()
    expect(again.cached).toBe(true)
    expect(again.data.lines[0].text).toBe("From the network")
    expect(calls).toBe(before)

    // An expired file is not used, and is removed.
    const path = join(cacheDir, files[0]!)
    const file = JSON.parse(readFileSync(path, "utf8"))
    write(path, JSON.stringify({ ...file, savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }))
    clearLyricsCache({ files: false })
    expect((await (await get(url)).json()).cached).toBe(false)
    expect(calls).toBeGreaterThan(before)

    // Misses are not written to disk.
    await get("/v3/lyrics?songName=nothing&provider=lrclib")
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(1)

    // LYRICS_CACHE_DIR=off turns the file cache off.
    clearLyricsCache()
    process.env.LYRICS_CACHE_DIR = "off"
    await get(url)
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(0)
  })

  it("searches custom files first, then falls through the online providers in order", async () => {
    writeFileSync(
      join(dir, "song.yaml"),
      [
        "version: '1.0'",
        "metadata:",
        "  title: 後來的我們",
        "  artist: 五月天",
        "  duration_ms: 333000",
        "  language: zh-Hant",
        "  aliases: [后来的我们]",
        "  artist_aliases: [Mayday]",
        "lines:",
        "  - text: 然後呢",
        "    start_ms: 12500",
        "    end_ms: 15000",
        "  - text: 他們說",
        "    start_ms: 15000",
      ].join("\n"),
    )
    writeFileSync(join(dir, "Atom - ทางของฝุ่น.lrc"), "[00:01.00]บรรทัดแรก")

    const seen: string[] = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
      seen.push(u)
      if (u.includes("lrclib")) return new Response("[]", { status: u.includes("/get") ? 404 : 200 })
      if (u.includes("lrc.red")) return Response.json({ hits: [], next: null })
      if (u.includes("unison")) return Response.json({ success: false, code: "NOT_FOUND" }, { status: 404 })
      if (u.includes("music.163.com")) return Response.json({ code: 200, result: { songs: [] } })
      if (u.includes("y.qq.com")) return Response.json({ code: 0, data: { song: { list: [] } } })
      if (u.includes("kugou.com")) return Response.json({ status: 1, data: { info: [] } })
      if (u.includes("token.get")) return Response.json({ message: { header: { status_code: 401, hint: "captcha" } } })
      return new Response("unexpected", { status: 500 })
    }) as typeof fetch

    const res = await get(`/v3/lyrics?songName=${encodeURIComponent("后来的我们")}&artist=Mayday`)
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.data.provider).toBe("custom")
    expect(json.data.track).toMatchObject({ title: "後來的我們", duration: 333, language: "zh-Hant" })
    expect(json.data.attribution).toEqual({ provider: "Custom", url: null })
    expect(json.data.lines).toEqual([
      { startTime: 12500, endTime: 15000, timestamp: "[00:12.50]", text: "然後呢" },
      { startTime: 15000, endTime: null, timestamp: "[00:15.00]", text: "他們說" },
    ])
    expect(json.data.lrc).toBe("[00:12.50]然後呢\n[00:15.00]他們說")
    // A custom file answers before any online provider is asked.
    expect(json.attempts).toEqual([{ provider: "custom", status: "found", type: "line", selected: true }])
    expect(seen).toEqual([])

    const miss = await get(`/v3/lyrics?songName=${encodeURIComponent("沒有這首歌")}&artist=Mayday`)
    expect(miss.status).toBe(404)
    expect((await miss.json()).attempts.map((a: any) => [a.provider, a.status])).toEqual([
      ["custom", "not_found"],
      ["unison", "not_found"],
      ["lrclib", "not_found"],
      ["lrcred", "not_found"],
      ["spicylyrics", "skipped"],
      ["musixmatch", "error"],
      ["netease", "not_found"],
      ["qqmusic", "not_found"],
      ["kugou", "not_found"],
    ])

    const thai = await (await get(`/v3/lyrics?songName=${encodeURIComponent("ทางของฝุ่น")}&provider=custom`)).json()
    expect(thai.data.track).toMatchObject({ title: "ทางของฝุ่น", artist: "Atom" })
    expect(thai.data.script).toBe("thai")
  })

  it("parses Musixmatch richsync-less subtitles", async () => {
    process.env.MUSIXMATCH_USER_TOKEN = "tok"
    globalThis.fetch = (async () =>
      Response.json({
        message: {
          header: { status_code: 200 },
          body: {
            macro_calls: {
              "matcher.track.get": {
                message: { header: { status_code: 200 }, body: { track: { track_name: "Dynamite", artist_name: "BTS", track_length: 199, instrumental: 0 } } },
              },
              "track.subtitles.get": {
                message: {
                  header: { status_code: 200 },
                  body: { subtitle_list: [{ subtitle: { subtitle_body: JSON.stringify([{ text: "Cause I-I-I'm in the stars tonight", time: { total: 4.2 } }]) } }] },
                },
              },
            },
          },
        },
      })) as typeof fetch

    const json = await (await get("/v3/lyrics?songName=Dynamite&artist=BTS&provider=musixmatch")).json()
    expect(json.data.provider).toBe("musixmatch")
    expect(json.data.lines[0].startTime).toBe(4200)
    expect(json.data.lrc).toBe("[00:04.20]Cause I-I-I'm in the stars tonight")
  })

  it("fetches word-synced lyrics from lrc.red", async () => {
    const urls: string[] = []
    const agents: (string | null)[] = []
    process.env.LRC_RED_CONTACT_EMAIL = "test@test.example"
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      urls.push(u)
      agents.push(new Headers(init?.headers).get("user-agent"))
      if (u.includes("/search.json"))
        return Response.json({
          hits: [
            { isrc: "XX0000000001", title: "Butter", artist: "BTS", duration: 164 },
            { isrc: "QM7282022872", title: "Dynamite", artist: "BTS", album: "BE", duration: 199.054 },
          ],
        })
      return new Response(
        "version: '1.0'\nmetadata:\n  title: Dynamite\n  artist: BTS\n  duration_ms: 199054\n  language: en\n" +
          "lines:\n  - text: Shining through the city\n    start_ms: 1000\n    end_ms: 2000\n    words:\n" +
          "      - { text: 'Shining ', start_ms: 1000, end_ms: 1400 }\n      - { text: 'through ', start_ms: 1400, end_ms: 1600 }\n" +
          "      - { text: 'the ', start_ms: 1600, end_ms: 1700 }\n      - { text: city, start_ms: 1700, end_ms: 2000 }\n",
      )
    }) as typeof fetch

    const json = await (await get("/v3/lyrics?songName=Dynamite&artist=BTS&provider=lrcred")).json()
    expect(json.data.provider).toBe("lrcred")
    expect(json.data.type).toBe("syllable")
    expect(json.data.track).toMatchObject({ title: "Dynamite", isrc: "QM7282022872", language: "en" })
    expect(json.data.lines[0].syllables).toHaveLength(4)
    expect(json.data.attribution).toEqual({ provider: "lrc.red", url: "https://lrc.red/s/QM7282022872" })
    expect(urls[1]).toBe("https://lrc.red/s/QM7282022872.lyricsfile.yaml")
    expect(agents.every((a) => a === "yuki-api/1.0 (test@test.example)")).toBe(true)
  })

  it("searches Spicy Lyrics v1 with the secret key and only trusts exact matches", async () => {
    process.env.SPICYLYRICS_API_KEY = "sl_sk_test"
    const calls: { url: string; auth: string | null }[] = []
    let tier = "exact"
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      calls.push({ url: u, auth: new Headers(init?.headers).get("authorization") })
      if (u.includes("/v1/tracks/search"))
        return Response.json({
          Body: { results: [{ id: "4PTG3Z6ehGkBFwjybzWkR8", title: "Never Gonna Give You Up", artists: ["Rick Astley"], album: "Whenever You Need Somebody", duration: 213.573, tier }] },
          Status: 200,
        })
      return Response.json({
        Body: {
          id: "4PTG3Z6ehGkBFwjybzWkR8",
          ids: { spotify: "4PTG3Z6ehGkBFwjybzWkR8", isrc: "GBARL9300135" },
          source: "apple_music",
          Type: "Line",
          Content: [{ Type: "Vocal", Text: "We're no strangers to love", StartTime: 18.5, EndTime: 22.1 }],
        },
        Status: 200,
      })
    }) as typeof fetch

    const res = await get("/v3/lyrics?songName=Never%20Gonna%20Give%20You%20Up&artist=Rick%20Astley&duration=213.573&provider=spicylyrics")
    const json = await res.json()
    expect(json.data.provider).toBe("spicylyrics")
    expect(json.data.lines[0]).toEqual({ startTime: 18500, endTime: 22100, timestamp: "[00:18.50]", text: "We're no strangers to love" })
    expect(json.data.track).toMatchObject({ title: "Never Gonna Give You Up", artist: "Rick Astley", isrc: "GBARL9300135" })
    expect(json.data.attribution).toEqual({ provider: "Apple Music", url: null })
    expect(calls[0]!.url).toContain("/v1/tracks/search?title=Never+Gonna+Give+You+Up&limit=5&artist=Rick+Astley")
    expect(calls[0]!.url).toContain("duration=213.573")
    expect(calls[1]!.url).toBe("https://api.spicylyrics.org/v1/lyrics/4PTG3Z6ehGkBFwjybzWkR8")
    expect(calls.every((c) => c.auth === "Bearer sl_sk_test")).toBe(true)

    tier = "version"
    const miss = await get("/v3/lyrics?songName=Never%20Gonna%20Give%20You%20Up&artist=Rick%20Astley&provider=spicylyrics&nocache=1")
    expect(miss.status).toBe(404)
  })

  it("returns each line's LRC timestamp", async () => {
    writeFileSync(join(dir, "Artist - Timed.lrc"), "[00:02.10]first\n[01:05.5]second\n[61:00.00]long")
    writeFileSync(join(dir, "Artist - Plain.lrc"), "no timestamps here")
    const timed = await (await get("/v3/lyrics?songName=Timed&artist=Artist&provider=custom&autoget=false")).json()
    expect(timed.data.lines.map((l: any) => l.timestamp)).toEqual(["[00:02.10]", "[01:05.50]", "[61:00.00]"])
    expect(Object.keys(timed.data.lines[0])).toEqual(["startTime", "endTime", "timestamp", "text"])
    const plain = await (await get("/v3/lyrics?songName=Plain&artist=Artist&provider=custom&autoget=false")).json()
    expect(plain.data.lines[0].timestamp).toBeNull()
  })

  it("returns 404 with attempts when nothing matches", async () => {
    globalThis.fetch = (async (url: string | URL | Request) =>
      new Response("[]", { status: String(url).includes("/get") ? 404 : 200 })) as typeof fetch
    const res = await get("/v3/lyrics?songName=nothing&provider=lrclib,custom")
    expect(res.status).toBe(404)
    const json = await res.json()
    expect(json.success).toBe(false)
    // custom is searched first even when listed after lrclib.
    expect(json.attempts.map((a: any) => [a.provider, a.status])).toEqual([["custom", "skipped"], ["lrclib", "not_found"]])
  })

  it("restores masked words from another provider's copy, and prefers the unmasked copy", async () => {
    const lrclib = { id: 1, trackName: "Song", artistName: "Artist", albumName: null, duration: 200, instrumental: false, plainLyrics: "x", syncedLyrics: "[00:01.00]Shake it, bitch, don't stop\n[00:03.00]Damn right" }
    const yrc = "[1000,2000](1000,500,0)Shake (1500,500,0)it, (2000,500,0)b***h, (2500,250,0)don't (2750,250,0)stop\n[3000,1000](3000,500,0)**** (3500,500,0)right"
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.includes("lrclib")) return Response.json(lrclib)
      if (u.includes("163.com/api/search/get"))
        return Response.json({ code: 200, result: { songs: [{ id: 7, name: "Song", duration: 200000, artists: [{ name: "Artist" }], album: { name: "A" } }] } })
      if (u.includes("163.com/api/song/lyric/v1")) return Response.json({ code: 200, yrc: { lyric: yrc } })
      return new Response("down", { status: 500 })
    }) as typeof fetch

    // NetEase is word timed, so it wins, with its masks filled in from LRCLIB's copy.
    const json = await (await get("/v3/lyrics?songName=Song&artist=Artist&provider=lrclib,netease")).json()
    expect(json.data.provider).toBe("netease")
    expect(json.data.lines.map((l: any) => l.text)).toEqual(["Shake it, bitch, don't stop", "Damn right"])
    expect(json.data.lines[0].syllables[2].text).toBe("bitch,")
    expect(json.data.lines[1].syllables[0].text).toBe("Damn")
    expect(json.data.lrc).toContain("Damn right")

    const off = await (await get("/v3/lyrics?songName=Song&artist=Artist&provider=lrclib,netease&uncensor=false")).json()
    expect(off.data.lines[1].text).toBe("**** right")
  })
})
