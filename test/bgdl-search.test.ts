/**
 * Project SEKAI search: title extraction, query plans, matching, and the YouTube client's
 * caching, rate limiting and quota handling. All YouTube responses are mocked.
 */
import { beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findVideo, normalQueries, pjskQueries, processTrack, type DownloaderConfig } from "../src/lib/bgdl"
import { cleanTitle, detectPjsk, selectNormalMv, selectPjskMv, titleCandidates, titleMatches, titleScore, type Video } from "../src/lib/bgdl/match"
import { parseCurrentlyPlaying } from "../src/lib/bgdl/spotify"
import { YouTubeClient, YouTubeError, YouTubeQuotaError, nextQuotaReset, relevanceLanguage } from "../src/lib/bgdl/youtube"

const PJSK = "UCdMGYXL38w6htx6Yf9YJa-w"
const FAN = "UCfanmade000000000000000"
const VBS_DAYBREAK = "DAYBREAK FRONTLINE (feat. 小豆沢こはね&白石杏&東雲彰人&青柳冬弥&初音ミク)"
const VBS = ["Vivid BAD SQUAD"]
const v = (id: string, title: string, channelId = PJSK, channelTitle = "プロジェクトセカイ カラフルステージ！ feat. 初音ミク"): Video => ({ id, title, channelId, channelTitle })

function spotifyTrack(id: string, name: string, artists: string[]) {
  return parseCurrentlyPlaying(200, {
    is_playing: true,
    currently_playing_type: "track",
    item: { type: "track", id, name, artists: artists.map((a) => ({ name: a })) },
  })
}

describe("1. DAYBREAK FRONTLINE (feat. 小豆沢こはね&白石杏&東雲彰人&青柳冬弥&初音ミク)", () => {
  it("extracts the song title and detects Vivid BAD SQUAD", () => {
    expect(cleanTitle(VBS_DAYBREAK)).toBe("DAYBREAK FRONTLINE")
    expect(titleCandidates(VBS_DAYBREAK)[0]).toBe("daybreak frontline")
    const info = detectPjsk(VBS_DAYBREAK, VBS)
    expect(info.units).toEqual(["Vivid BAD SQUAD"])
    expect(info.characters).toEqual(["Azusawa Kohane", "Shiraishi An", "Shinonome Akito", "Aoyagi Toya"])
  })

  it("plans short, progressive queries without character names", () => {
    const info = detectPjsk(VBS_DAYBREAK, VBS)
    expect(pjskQueries("DAYBREAK FRONTLINE", "2dmv", info)).toEqual([
      "DAYBREAK FRONTLINE 2DMV",
      "DAYBREAK FRONTLINE Project SEKAI 2DMV",
      "DAYBREAK FRONTLINE プロセカ 2DMV",
      "DAYBREAK FRONTLINE Vivid BAD SQUAD",
      "DAYBREAK FRONTLINE",
    ])
    expect(pjskQueries("DAYBREAK FRONTLINE", "3dmv", info)[0]).toBe("DAYBREAK FRONTLINE 3DMV")
    for (const q of pjskQueries("DAYBREAK FRONTLINE", "2dmv", info)) expect(q).not.toContain("Kohane")
    // Characters only help when no unit is credited.
    expect(pjskQueries("X", "2dmv", { units: [], characters: ["Hoshino Ichika", "Tenma Saki", "Mochizuki Honami"] })).toContain("X Hoshino Ichika Tenma Saki")
    expect(normalQueries("Example Song", ["Example Artist"], ["例の歌"])).toEqual(["Example Song Example Artist official mv", "Example Song Example Artist", "例の歌 Example Artist"])
    expect(normalQueries("Masquerade", ["Illusion", "Algorhythm Project", "Third"])).toEqual([
      "Masquerade Illusion Algorhythm Project official mv",
      "Masquerade Illusion official mv",
      "Masquerade Illusion Algorhythm Project",
      "Masquerade Illusion",
    ])
  })

  it("finds the official 2DMV and 3DMV independently and stops after a confident match", async () => {
    const results: Record<string, Video[]> = {
      "DAYBREAK FRONTLINE 2DMV": [
        v("vbs3d", "【Vivid BAD SQUAD × 初音ミク】DAYBREAK FRONTLINE【3DMV】"),
        v("vbs2d", "【Vivid BAD SQUAD × 初音ミク】DAYBREAK FRONTLINE【2DMV/『プロジェクトセカイ カラフルステージ！ feat. 初音ミク』】"),
      ],
      "DAYBREAK FRONTLINE 3DMV": [v("vbs3d", "【Vivid BAD SQUAD × 初音ミク】DAYBREAK FRONTLINE【3DMV】")],
    }
    const queries: string[] = []
    const search = async (q: string) => {
      queries.push(q)
      return results[q] ?? []
    }
    const root = mkdtempSync(join(tmpdir(), "vbs-"))
    const cfg: DownloaderConfig = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: [PJSK], titleAliases: {}, dryRun: true }
    const out = await processTrack(spotifyTrack("vbsDaybreak", VBS_DAYBREAK, VBS), cfg, search, async (u, d) => d)
    expect(out.status).toBe("dry_run")
    expect(queries).toEqual(["DAYBREAK FRONTLINE 2DMV", "DAYBREAK FRONTLINE 3DMV"])
  })
})

describe("2-5. Titles", () => {
  it("2. Japanese titles", () => {
    const c = titleCandidates("命に嫌われている。")
    expect(titleScore("【25時、ナイトコードで。 × 初音ミク】命に嫌われている。【3DMV】", c).score).toBe(1)
    expect(titleScore("【25時、ナイトコードで。 × 初音ミク】ロストアンブレラ【3DMV】", c).score).toBeLessThan(0.8)
  })

  it("3. English titles, with case and full-width differences", () => {
    const c = titleCandidates("Tell Your World")
    expect(titleScore("ＴＥＬＬ　ＹＯＵＲ　ＷＯＲＬＤ / livetune feat. 初音ミク", c).score).toBe(1)
  })

  it("4. featured artists are removed and never taken for the title", () => {
    expect(cleanTitle("Song Title (feat. Hatsune Miku & Kagamine Rin)")).toBe("Song Title")
    expect(cleanTitle("Song Title [ft. Someone]")).toBe("Song Title")
    expect(cleanTitle("Song Title（feat. 星乃一歌）")).toBe("Song Title")
    expect(titleCandidates("Song Title (feat. Someone)")).toEqual(["song title"])
  })

  it("5. punctuation and alternative spellings", () => {
    const c = titleCandidates("DAYBREAK FRONTLINE")
    expect(titleScore("DAYBREAK FRONT LINE", c).score).toBeGreaterThanOrEqual(0.9)
    expect(titleScore("Daybreak Front-Line 2DMV", c).score).toBeGreaterThanOrEqual(0.9)
    expect(titleScore("【Vivid BAD SQUAD】DAYBREAK・FRONTLINE!!", c).score).toBeGreaterThanOrEqual(0.9)
    // A known alternative title is matched too.
    expect(titleScore("ロストアンブレラ / 25時、ナイトコードで。", titleCandidates("Lost Umbrella", ["ロストアンブレラ"])).score).toBe(1)
  })
})

describe("6-8. Selection", () => {
  const cands = titleCandidates("DAYBREAK FRONTLINE")
  const ignore = ["Vivid BAD SQUAD"]

  it("6. keeps 2DMV and 3DMV apart", () => {
    const results = [v("3d", "DAYBREAK FRONTLINE 3DMV"), v("2d", "DAYBREAK FRONTLINE 2DMV"), v("plain", "DAYBREAK FRONTLINE")]
    expect(selectPjskMv(results, "2dmv", cands, [PJSK], undefined, ignore).video?.id).toBe("2d")
    expect(selectPjskMv(results, "3dmv", cands, [PJSK], undefined, ignore).video?.id).toBe("3d")
    expect(selectPjskMv([results[0]!, results[2]!], "2dmv", cands, [PJSK]).video?.id).toBe("plain")
    expect(selectPjskMv([results[1]!, results[2]!], "3dmv", cands, [PJSK]).video).toBeNull()
    expect(selectPjskMv([v("both", "DAYBREAK FRONTLINE 2DMV 3DMV")], "2dmv", cands, [PJSK]).video).toBeNull()
  })

  it("6b. without a 2DMV marker, the first official matching result is the 2DMV", () => {
    const results = [
      v("other", "【Vivid BAD SQUAD × 初音ミク】Ready Steady"),
      v("first", "【Vivid BAD SQUAD × 初音ミク】DAYBREAK FRONTLINE"),
      v("second", "DAYBREAK FRONTLINE"),
      v("3d", "【Vivid BAD SQUAD × 初音ミク】DAYBREAK FRONTLINE【3DMV】"),
    ]
    const choice = selectPjskMv(results, "2dmv", cands, [PJSK], undefined, ignore)
    expect(choice.video?.id).toBe("first")
    expect(choice.reason).toContain("unmarked")
  })

  it("7. only official channels count", () => {
    const fan = [v("fan", "【Vivid BAD SQUAD × 初音ミク】DAYBREAK FRONTLINE【2DMV】", FAN, "Project SEKAI Official (fan)")]
    const choice = selectPjskMv(fan, "2dmv", cands, [PJSK])
    expect(choice.video).toBeNull()
    expect(choice.reason).toContain("no official 2DMV")
  })

  it("8. similar titles, unit-only titles and unrelated songs are not confused", () => {
    const hibana = titleCandidates("Hibana")
    expect(selectPjskMv([v("r", "【Vivid BAD SQUAD】Hibana -Reloaded-【2DMV】")], "2dmv", hibana, [PJSK]).video).toBeNull()
    expect(selectPjskMv([v("u", "【Vivid BAD SQUAD × 初音ミク】Vivid BAD SQUAD【2DMV】")], "2dmv", cands, [PJSK], undefined, ignore).video).toBeNull()
    expect(selectPjskMv([v("o", "【Vivid BAD SQUAD × 初音ミク】Ready Steady【2DMV】")], "2dmv", cands, [PJSK], undefined, ignore).video).toBeNull()
    expect(selectNormalMv([v("l", "Lemonade (Official Video)", "c", "Example Artist")], titleCandidates("Lemon"), ["Example Artist"]).video).toBeNull()
    expect(titleScore("Tell Your World Reprise", titleCandidates("Tell Your World")).score).toBeLessThan(0.8)
  })
})

function mockFetch(responses: Array<{ status: number; body?: any; headers?: Record<string, string> }>) {
  const calls: string[] = []
  const fn = (async (url: string, init?: RequestInit) => {
    calls.push(url)
    expect(url).not.toContain("key=")
    expect((init?.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("test-key")
    const r = responses[Math.min(calls.length - 1, responses.length - 1)]!
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: r.headers })
  }) as unknown as typeof fetch
  return { fn, calls }
}

const ok = (ids: string[]) => ({
  status: 200,
  body: { items: ids.map((id) => ({ id: { videoId: id }, snippet: { title: `T ${id}`, channelId: PJSK, channelTitle: "c" } })) },
})
const rate = (headers?: Record<string, string>) => ({ status: 429, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } }, headers })
const quota = { status: 403, body: { error: { errors: [{ reason: "quotaExceeded" }] } } }

function client(responses: Parameters<typeof mockFetch>[0], extra: Record<string, unknown> = {}) {
  let now = 1_800_000_000_000
  const sleeps: number[] = []
  const m = mockFetch(responses)
  const c = new YouTubeClient({
    fetch: m.fn,
    apiKey: () => "test-key",
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    random: () => 0.5,
    minIntervalMs: 1000,
    maxRetries: 3,
    ...extra,
  })
  return { c, calls: m.calls, sleeps, advance: (ms: number) => (now += ms) }
}

describe("9-12. YouTube client", () => {
  it("9. caches identical queries (normalized) and shares concurrent requests", async () => {
    const { c, calls } = client([ok(["a"])])
    const [r1, r2] = await Promise.all([c.search("DAYBREAK FRONTLINE 2DMV", PJSK), c.search("daybreak  frontline 2dmv", PJSK)])
    await c.search("DAYBREAK FRONTLINE 2DMV", PJSK)
    expect(calls.length).toBe(1)
    expect(r1).toEqual(r2)
    expect(c.stats).toMatchObject({ requests: 1, cacheHits: 2 })
    // A different channel is a different search.
    await c.search("DAYBREAK FRONTLINE 2DMV", "UCother")
    expect(calls.length).toBe(2)
  })

  it("9b. caches empty results for a shorter time, and throttles sequential requests", async () => {
    const { c, calls, sleeps, advance } = client([{ status: 200, body: { items: [] } }, ok(["b"]), { status: 200, body: { items: [] } }])
    await c.search("nothing", PJSK)
    await c.search("something", PJSK)
    expect(sleeps).toEqual([1000])
    advance(5 * 3600_000)
    await c.search("nothing", PJSK)
    expect(calls.length).toBe(2)
    advance(2 * 3600_000) // past the 6 h negative cache
    await c.search("nothing", PJSK)
    expect(calls.length).toBe(3)
    await c.search("something", PJSK) // successful results last 24 h
    expect(calls.length).toBe(3)
  })

  it("10. retries HTTP 429 with backoff and Retry-After, then succeeds", async () => {
    const { c, calls, sleeps } = client([rate(), rate({ "Retry-After": "7" }), ok(["a"])])
    const videos = await c.search("q", PJSK)
    expect(videos.map((x) => x.id)).toEqual(["a"])
    expect(calls.length).toBe(3)
    expect(sleeps[0]).toBe(2000) // 2 s × 2^0 × (0.5 + jitter 0.5)
    expect(sleeps[1]).toBe(7000) // Retry-After
    expect(c.stats.retries).toBe(2)
  })

  it("10b. gives up after the retry limit and pauses instead of hammering", async () => {
    const { c, calls, advance } = client([rate(), rate(), rate(), rate(), ok(["after"])])
    const err = await c.search("q", PJSK).catch((e) => e)
    expect(err).toBeInstanceOf(YouTubeQuotaError)
    expect(err.kind).toBe("rate_limit")
    expect(calls.length).toBe(4) // 1 + 3 retries
    await expect(c.search("other", PJSK)).rejects.toBeInstanceOf(YouTubeQuotaError)
    expect(calls.length).toBe(4)
    advance(11 * 60_000)
    expect((await c.search("other", PJSK)).map((x) => x.id)).toEqual(["after"])
    expect(calls.length).toBe(5)
  })

  it("11. stops at once on daily quota exhaustion until the Pacific-time reset", async () => {
    const { c, calls } = client([quota])
    const err = await c.search("q", PJSK).catch((e) => e)
    expect(err).toBeInstanceOf(YouTubeQuotaError)
    expect(err.kind).toBe("quota")
    expect(calls.length).toBe(1)
    for (let i = 0; i < 5; i++) await c.search(`q${i}`, PJSK).catch(() => {})
    expect(calls.length).toBe(1)
    expect(c.blockedUntil()?.kind).toBe("quota")
    const reset = nextQuotaReset(Date.parse("2026-12-16T10:00:00Z")) // 02:00 PST
    expect(new Date(reset).toISOString()).toBe("2026-12-17T08:01:00.000Z")
  })

  it("11b. a per-minute search quota waits for the next minute instead of the daily reset", async () => {
    const perMinute = {
      status: 403,
      body: {
        error: {
          message: "Quota exceeded for quota metric 'Search queries' and limit 'Search queries per minute' of service 'youtube.googleapis.com'",
          errors: [{ reason: "quotaExceeded" }],
        },
      },
    }
    const { c, calls, sleeps } = client([perMinute, ok(["a"])])
    expect((await c.search("q", PJSK)).map((x) => x.id)).toEqual(["a"])
    expect(calls.length).toBe(2)
    expect(sleeps[0]).toBe(60_000 - (1_800_000_000_000 % 60_000) + 500) // rest of the minute + jitter
    expect(c.blockedUntil()).toBeNull()
  })

  it("11d. 'Search queries per day' pauses searches until the daily reset, but not other requests", async () => {
    const perDay = { status: 403, body: { error: { message: "Quota exceeded for quota metric 'Search queries' and limit 'Search queries per day'", errors: [{ reason: "quotaExceeded" }] } } }
    const { c, calls } = client([perDay, { status: 200, body: { items: [] } }])
    const err = await c.search("q", PJSK).catch((e) => e)
    expect(err.kind).toBe("quota")
    expect(calls.length).toBe(1)
    expect(c.blockedUntil("search")?.kind).toBe("quota")
    expect(c.blockedUntil()).toBeNull()
    expect((await c.search("other", PJSK).catch((e) => e)).kind).toBe("quota") // no request sent
    expect(calls.length).toBe(1)
    expect((await c.uploadsPage(PJSK)).videos).toEqual([])
    expect(calls.length).toBe(2)
  })

  it("11c. per-minute quota that never clears pauses briefly, not until the daily reset", async () => {
    const perMinute = { status: 403, body: { error: { message: "limit 'Search queries per minute'", errors: [{ reason: "quotaExceeded" }] } } }
    const { c, calls } = client([perMinute, perMinute, perMinute, perMinute])
    const err = await c.search("q", PJSK).catch((e) => e)
    expect(err.kind).toBe("rate_limit")
    expect(calls.length).toBe(4)
  })

  it("12. a failed search is reported as a failure, not as 'no MV'", async () => {
    const cands = titleCandidates("DAYBREAK FRONTLINE")
    const pick = (r: Video[]) => selectPjskMv(r, "2dmv", cands, [PJSK])
    const queries = pjskQueries("DAYBREAK FRONTLINE", "2dmv", { units: VBS, characters: [] })

    let calls = 0
    const quotaSearch = async () => {
      calls++
      throw new YouTubeQuotaError("YouTube daily quota exhausted (quotaExceeded)", "quota", 0)
    }
    const failed = await findVideo(quotaSearch, queries, [PJSK], pick)
    expect(failed.video).toBeNull()
    expect(failed.error).toBeInstanceOf(YouTubeQuotaError)
    expect(failed.reason).toContain("YouTube search failed")
    expect(calls).toBe(1) // no further queries once blocked

    const empty = await findVideo(async () => [], queries, [PJSK], pick)
    expect(empty.error).toBeUndefined()
    expect(empty.reason).toContain("no official 2DMV")
    expect(empty.queries).toBe(queries.length)
  })

  it("12b. processTrack reports quota_exceeded and leaves background_use.json alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "quota-"))
    const cfg: DownloaderConfig = { dataDir: root, autoFile: join(root, "background_auto.json"), preferredMv: "2dmv", maxHeight: 1080, officialChannels: [PJSK], titleAliases: {}, dryRun: false }
    let calls = 0
    const search = async () => {
      calls++
      throw new YouTubeQuotaError("quota", "quota", 0)
    }
    const out = await processTrack(spotifyTrack("x", VBS_DAYBREAK, VBS), cfg, search, async (u, d) => d)
    expect(out.status).toBe("quota_exceeded")
    expect(calls).toBe(1) // the 3DMV search is skipped too
    expect(existsSync(cfg.autoFile)).toBe(false)

    const netSearch = async () => {
      throw new YouTubeError("YouTube request failed: TypeError")
    }
    expect((await processTrack(spotifyTrack("x", "Example Song", ["Example Artist"]), cfg, netSearch, async (u, d) => d)).status).toBe("search_failed")
  })
})

describe("Thai and Japanese searches", () => {
  it("matches Thai titles, which have no spaces between words", () => {
    expect(titleMatches("ทดสอบเพลง Official MV", ["ทดสอบเพลง"])).toBe(true)
    expect(titleMatches("【MV】ทดสอบเพลง - ศิลปิน", ["ทดสอบเพลง"], ["ศิลปิน"])).toBe(true)
    expect(titleMatches("เพลงอื่นทั้งหมด", ["ทดสอบเพลง"])).toBe(false)
  })

  it("asks YouTube for results in the query's language", async () => {
    expect(relevanceLanguage("ทดสอบเพลง ศิลปิน")).toBe("th")
    expect(relevanceLanguage("命に嫌われている。 カンザキイオリ")).toBe("ja")
    expect(relevanceLanguage("DAYBREAK FRONTLINE")).toBeNull()
    const { c, calls } = client([ok(["a"])])
    await c.search("ทดสอบเพลง", null)
    expect(new URL(calls[0]!).searchParams.get("relevanceLanguage")).toBe("th")
  })
})
