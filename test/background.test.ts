import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import app from "../src/index"
import { BackgroundNameError, backgroundFileName, backgroundPath, findBackground, looseStem, oneLetterApart, validateBackgroundUse } from "../src/lib/backgrounds"
import { redact } from "../src/lib/logger"
import { safeQuery } from "../src/lib/request-logger"
import { parseRange } from "../src/routes/v3/background"

const fixture = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "background-filenames.json"), "utf8")) as {
  valid: { name: string; song: string; artist: string; expected: string }[]
  invalid: { name: string; song: string; artist: string }[]
}

const request = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  app.handle(new Request(`http://localhost${path}`, { method, headers }))

/** Like a browser: follows /v3/background's redirect to the file's own URL. */
async function get(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Response> {
  let res = await request(path, headers, method)
  for (let hops = 0; hops < 3 && res.status === 302; hops++) res = await request(res.headers.get("location")!, headers, method)
  return res
}

const bgUrl = (song: string, artist: string, pjsk?: string) =>
  `/v3/background?songName=${encodeURIComponent(song)}&artist=${encodeURIComponent(artist)}${pjsk !== undefined ? `&pjsk=${encodeURIComponent(pjsk)}` : ""}`

let root: string
let dataDir: string
let outside: string
const bytes = new Uint8Array(4096).map((_, i) => i % 251)

function put(rel: string, content: Uint8Array | string = bytes) {
  const full = join(dataDir, rel)
  mkdirSync(join(full, ".."), { recursive: true })
  writeFileSync(full, content)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "bg-test-"))
  dataDir = join(root, "data")
  outside = join(root, "secret")
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, "secret.webm"), "top secret")
  process.env.BACKGROUND_DATA_DIR = dataDir
  delete process.env.BACKGROUND_USE_FILE

  put("Example Song - Example Artist.webm")
  put("Example Song - Example Artist.mp4", "old mp4")
  put("pjsk/2dmv/DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm", "2dmv")
  put("pjsk/3dmv/DAYBREAK FRONTLINE - Orangestar, MORE MORE JUMP!.webm", "3dmv!")
  put("pjsk/2dmv/命に嫌われている。 - 25時、ナイトコードで。, Leo⧸need.webm", "jp")
  put("Empty - File.webm", "")
  put("pjsk/2dmv/DAYBREAK FRONTLINE - Vivid BAD SQUAD.mp4", "mp4")
  put("D⧸N⧸A - Slash Artist.webm", "dna")
  put("ทดสอบ - ศิลปิน.webm", "thai")
  put("Both - Types.webm", "webm")
  put("Both - Types.mp4", "mp4")
  put("ล็อคเป้า - Poru, Algorhythm Project.webm", "near")
  put("Part 1 - Series.webm", "part 1")
  put("Twin Song - Twins.webm", "twin a")
  put("Twin Song! - Twins.webm", "twin b")
  put("Twin Sang - Twins.webm", "twin c")
  symlinkSync(join(outside, "secret.webm"), join(dataDir, "Link - Out.webm"))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  delete process.env.BACKGROUND_DATA_DIR
})

describe("Background file names (shared with the Python downloader)", () => {
  for (const c of fixture.valid) {
    it(`valid: ${c.name}`, () => expect(backgroundFileName(c.song, c.artist)).toBe(c.expected))
  }
  for (const c of fixture.invalid) {
    it(`invalid: ${c.name}`, () => expect(() => backgroundFileName(c.song, c.artist)).toThrow(BackgroundNameError))
  }

  it("keeps paths inside their folder", () => {
    const p = backgroundPath("../../etc/passwd", "..", "2dmv", "/srv/data")
    expect(p.startsWith("/srv/data/pjsk/2dmv/")).toBe(true)
    expect(backgroundPath("A", "B", null, "/srv/data")).toBe("/srv/data/A - B.webm")
  })
})

describe("parseRange", () => {
  it("parses single ranges", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 })
    expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 })
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 })
    expect(parseRange("bytes=990-5000", 1000)).toEqual({ start: 990, end: 999 })
    expect(parseRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 })
  })
  it("rejects or ignores bad ranges", () => {
    expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable")
    expect(parseRange("bytes=50-10", 1000)).toBe("unsatisfiable")
    expect(parseRange("bytes=-0", 1000)).toBe("unsatisfiable")
    expect(parseRange("bytes=0-1,5-6", 1000)).toBeNull()
    expect(parseRange("items=0-1", 1000)).toBeNull()
    expect(parseRange(null, 1000)).toBeNull()
  })
})

describe("GET /v3/background", () => {
  it("streams a normal background as inline video/webm", async () => {
    const res = await get(bgUrl("Example Song", "Example Artist"))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("video/webm")
    expect(res.headers.get("content-disposition")).toStartWith("inline;")
    expect(res.headers.get("accept-ranges")).toBe("bytes")
    expect(res.headers.get("content-length")).toBe("4096")
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(res.headers.get("etag")).toBeTruthy()
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it("serves Project SEKAI 2DMV and 3DMV from their folders", async () => {
    const two = await get(bgUrl("DAYBREAK FRONTLINE", "Orangestar, MORE MORE JUMP!", "2dmv"))
    const three = await get(bgUrl("DAYBREAK FRONTLINE", "Orangestar, MORE MORE JUMP!", "3DMV"))
    expect([two.status, await two.text()]).toEqual([200, "2dmv"])
    expect([three.status, await three.text()]).toEqual([200, "3dmv!"])
    const none = await get(bgUrl("DAYBREAK FRONTLINE", "Orangestar, MORE MORE JUMP!"))
    expect(none.status).toBe(404)
  })

  it("serves an .mp4 as video/mp4 when there is no .webm", async () => {
    const res = await get(bgUrl("DAYBREAK FRONTLINE", "Vivid BAD SQUAD", "2dmv"))
    expect([res.status, await res.text()]).toEqual([200, "mp4"])
    expect(res.headers.get("content-type")).toBe("video/mp4")
    const both = await get(bgUrl("Both", "Types"))
    expect([await both.text(), both.headers.get("content-type")]).toEqual(["webm", "video/webm"])
  })

  it("handles Japanese, punctuation and a slash in the artist", async () => {
    const res = await get(bgUrl("命に嫌われている。", "25時、ナイトコードで。, Leo/need", "2dmv"))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("jp")
    expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''")
  })

  it("supports Range requests for seeking", async () => {
    const res = await get(bgUrl("Example Song", "Example Artist"), { range: "bytes=100-199" })
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe("bytes 100-199/4096")
    expect(res.headers.get("content-length")).toBe("100")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(100, 200))

    const tail = await get(bgUrl("Example Song", "Example Artist"), { range: "bytes=-10" })
    expect(tail.status).toBe(206)
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.slice(4086))

    const bad = await get(bgUrl("Example Song", "Example Artist"), { range: "bytes=5000-" })
    expect(bad.status).toBe(416)
    expect(bad.headers.get("content-range")).toBe("bytes */4096")
  })

  it("revalidates with ETag and honours If-Range", async () => {
    const first = await get(bgUrl("Example Song", "Example Artist"))
    const etag = first.headers.get("etag")!
    expect((await get(bgUrl("Example Song", "Example Artist"), { "if-none-match": etag })).status).toBe(304)
    const stale = await get(bgUrl("Example Song", "Example Artist"), { range: "bytes=0-9", "if-range": '"stale"' })
    expect(stale.status).toBe(200)
    const fresh = await get(bgUrl("Example Song", "Example Artist"), { range: "bytes=0-9", "if-range": etag })
    expect(fresh.status).toBe(206)
  })

  it("answers HEAD without a body", async () => {
    const res = await get(bgUrl("Example Song", "Example Artist"), {}, "HEAD")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("video/webm")
    expect((await res.arrayBuffer()).byteLength).toBe(0)
  })

  it("returns 404 for missing, empty, or outside-the-folder files", async () => {
    for (const url of [
      bgUrl("Missing", "Nobody"),
      bgUrl("Empty", "File"),
      bgUrl("Link", "Out"),
      bgUrl("../secret/secret", "x"),
      bgUrl("..", ".."),
    ]) {
      const res = await get(url)
      expect(res.status).toBe(404)
      const body = await res.json()
      expect(body.success).toBe(false)
      expect(JSON.stringify(body)).not.toContain(root)
    }
  })

  it("rejects invalid parameters", async () => {
    expect((await get(bgUrl("Example Song", "Example Artist", "4dmv"))).status).toBe(400)
    expect((await get(bgUrl("Example Song", "Example Artist", "../2dmv"))).status).toBe(400)
    expect((await get("/v3/background?artist=A")).status).toBe(400)
    expect((await get("/v3/background?songName=A")).status).toBe(400)
    expect((await get(bgUrl(" ", "A"))).status).toBe(400)
    expect((await get(bgUrl("x".repeat(501), "A"))).status).toBe(400)
  })

  it("redirects to a cacheable file URL that ends in the file's extension", async () => {
    const res = await request(bgUrl("Example Song", "Example Artist"))
    expect(res.status).toBe(302)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(res.headers.get("access-control-allow-origin")).toBe("*")
    const location = res.headers.get("location")!
    expect(location).toMatch(/^\/v3\/background\/file\/[0-9a-f]+-[0-9a-f]+\/normal\/Example%20Song%20-%20Example%20Artist\.webm$/)
    const pjsk = (await request(bgUrl("命に嫌われている。", "25時、ナイトコードで。, Leo/need", "2dmv"))).headers.get("location")!
    expect(pjsk).toContain("/2dmv/")
    expect(pjsk).toEndWith(".webm")
    const mp4 = (await request(bgUrl("DAYBREAK FRONTLINE", "Vivid BAD SQUAD", "2dmv"))).headers.get("location")!
    expect(mp4).toEndWith(".mp4")
    // HEAD is redirected the same way.
    expect((await request(bgUrl("Example Song", "Example Artist"), {}, "HEAD")).headers.get("location")).toBe(location)
  })

  it("gives a replaced file a new URL, and sends the old one on to it", async () => {
    put("Replaced - Song.webm", "first")
    const first = (await request(bgUrl("Replaced", "Song"))).headers.get("location")!
    put("Replaced - Song.webm", "second version")
    const second = (await request(bgUrl("Replaced", "Song"))).headers.get("location")!
    expect(second).not.toBe(first)
    const old = await request(first)
    expect([old.status, old.headers.get("location")]).toEqual([302, second])
    expect(await (await get(first)).text()).toBe("second version")
  })

  it("serves file URLs only for real files inside their folder", async () => {
    const version = (await request(bgUrl("Example Song", "Example Artist"))).headers.get("location")!.split("/")[4]
    for (const path of [
      `/v3/background/file/${version}/normal/Missing%20-%20Nobody.webm`,
      `/v3/background/file/${version}/normal/Link%20-%20Out.webm`,
      `/v3/background/file/${version}/normal/Empty%20-%20File.webm`,
      `/v3/background/file/${version}/normal/..%2Fsecret%2Fsecret.webm`,
      `/v3/background/file/${version}/normal/background_use.json`,
      `/v3/background/file/${version}/4dmv/Example%20Song%20-%20Example%20Artist.webm`,
      `/v3/background/file/${version}/normal/Example%20Song%20-%20Example%20Artist.webm/extra`,
      `/v3/background/file/${version}/normal/.hidden.webm`,
    ]) {
      const res = await request(path)
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(await res.text()).not.toContain("top secret")
    }
  })

  it("never touches existing MP4 files", async () => {
    await get(bgUrl("Example Song", "Example Artist"))
    expect(readFileSync(join(dataDir, "Example Song - Example Artist.mp4"), "utf8")).toBe("old mp4")
  })
})

describe("GET /v3/usebg", () => {
  const useFile = () => join(dataDir, "background_use.json")
  const writeAtomic = (value: string) => {
    const tmp = join(dataDir, `.background_use.${Math.random().toString(36).slice(2)}.tmp`)
    writeFileSync(tmp, value)
    renameSync(tmp, useFile())
  }

  const autoFile = () => join(dataDir, "background_auto.json")
  beforeEach(() => {
    rmSync(useFile(), { force: true })
    rmSync(autoFile(), { force: true })
  })

  it("accepts a list of entries and returns the one for the playing song", async () => {
    writeAtomic(
      JSON.stringify([
        { song: "Masquerade", artists: "Illusion, Algorhythm Project", pjsk_mvtype: "", offset: 3 },
        { song: "Bent", artists: "41, Kyle Richh, Jenn Carter, TaTa", pjsk_mvtype: "", offset: 13 },
      ]),
    )
    writeFileSync(autoFile(), JSON.stringify({ song: "Bent", artists: "41, Kyle Richh, Jenn Carter, TaTa", pjsk_mvtype: "" }))
    expect((await (await get("/v3/usebg")).json()).offset).toBe(13)
    writeFileSync(autoFile(), JSON.stringify({ song: "Masquerade", artists: "Illusion, Algorhythm Project", pjsk_mvtype: "" }))
    expect((await (await get("/v3/usebg")).json()).offset).toBe(3)
    writeFileSync(autoFile(), JSON.stringify({ song: "Other", artists: "X", pjsk_mvtype: "2dmv" }))
    expect(await (await get("/v3/usebg")).json()).toEqual({ song: "Other", artists: "X", pjsk_mvtype: "2dmv", offset: 0 })
    writeAtomic(JSON.stringify([{ song: "S", artists: "A" }, { song: "", artists: 1 }]))
    expect((await get("/v3/usebg")).status).toBe(503)
  })

  it("keeps your background_use.json for its song, and uses the automatic pick for other songs", async () => {
    writeAtomic(JSON.stringify({ song: "Mine", artists: "Me", pjsk_mvtype: "3dmv", offset: 12 }))
    writeFileSync(autoFile(), JSON.stringify({ song: "Mine", artists: "Me", pjsk_mvtype: "2dmv" }))
    expect(await (await get("/v3/usebg")).json()).toEqual({ song: "Mine", artists: "Me", pjsk_mvtype: "3dmv", offset: 12 })
    writeFileSync(autoFile(), JSON.stringify({ song: "Next", artists: "Them", pjsk_mvtype: "" }))
    expect((await (await get("/v3/usebg")).json()).song).toBe("Next")
    // Your file is untouched and wins again when its song comes back.
    writeFileSync(autoFile(), JSON.stringify({ song: "Mine", artists: "Me", pjsk_mvtype: "2dmv" }))
    expect((await (await get("/v3/usebg")).json()).offset).toBe(12)
    rmSync(useFile())
    expect((await (await get("/v3/usebg")).json()).pjsk_mvtype).toBe("2dmv")
  })

  it("returns 404 when no file exists", async () => {
    const res = await get("/v3/usebg")
    expect(res.status).toBe(404)
    expect((await res.json()).success).toBe(false)
  })

  it("returns the file contents as JSON, uncached", async () => {
    writeAtomic(JSON.stringify({ song: "DAYBREAK FRONTLINE", artists: "Orangestar, MORE MORE JUMP!", pjsk_mvtype: "2dmv" }))
    const res = await get("/v3/usebg")
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(await res.json()).toEqual({ song: "DAYBREAK FRONTLINE", artists: "Orangestar, MORE MORE JUMP!", pjsk_mvtype: "2dmv", offset: 0 })
  })

  it("reflects changes on the next request without a restart", async () => {
    writeAtomic(JSON.stringify({ song: "Example Song", artists: "Example Artist", pjsk_mvtype: "" }))
    expect((await (await get("/v3/usebg")).json()).song).toBe("Example Song")
    writeAtomic(JSON.stringify({ song: "命に嫌われている。", artists: "25時、ナイトコードで。", pjsk_mvtype: "3dmv" }))
    expect(await (await get("/v3/usebg")).json()).toEqual({ song: "命に嫌われている。", artists: "25時、ナイトコードで。", pjsk_mvtype: "3dmv", offset: 0 })
    writeFileSync(useFile(), JSON.stringify({ song: "In Place", artists: "Edit", pjsk_mvtype: null }))
    expect(await (await get("/v3/usebg")).json()).toEqual({ song: "In Place", artists: "Edit", pjsk_mvtype: null, offset: 0 })
  })

  it("returns the intro offset in seconds", async () => {
    writeAtomic(JSON.stringify({ song: "S", artists: "A", pjsk_mvtype: "", offset: 3.5 }))
    expect((await (await get("/v3/usebg")).json()).offset).toBe(3.5)
  })

  it("returns a controlled 503 for malformed or invalid files, never old data", async () => {
    writeAtomic(JSON.stringify({ song: "Old", artists: "Data", pjsk_mvtype: "" }))
    await get("/v3/usebg")
    for (const bad of ['{"song": "Half', "[]", '{"song": 1, "artists": "A"}', '{"song": "S", "artists": "A", "pjsk_mvtype": "4dmv"}', '{"song": "S", "artists": ""}', '{"song": "S", "artists": "A", "offset": -1}', '{"song": "S", "artists": "A", "offset": "3"}']) {
      writeFileSync(useFile(), bad)
      const res = await get("/v3/usebg")
      expect(res.status).toBe(503)
      const text = await res.text()
      expect(text).not.toContain("Old")
      expect(text).not.toContain(root)
    }
  })

  it("never exposes partial JSON while the file is replaced atomically", async () => {
    const a = JSON.stringify({ song: "A".repeat(20000), artists: "A", pjsk_mvtype: "" })
    const b = JSON.stringify({ song: "B".repeat(20000), artists: "B", pjsk_mvtype: "2dmv" })
    writeAtomic(a)
    let writing = true
    const writer = (async () => {
      for (let i = 0; i < 200; i++) {
        writeAtomic(i % 2 ? a : b)
        if (i % 10 === 0) await Bun.sleep(0)
      }
      writing = false
    })()
    const statuses: number[] = []
    while (writing) {
      const res = await get("/v3/usebg")
      statuses.push(res.status)
      const body = await res.json()
      expect([body.artists, body.song[0]]).toEqual(body.artists === "A" ? ["A", "A"] : ["B", "B"])
    }
    await writer
    expect(statuses.every((s) => s === 200)).toBe(true)
  })

  it("validates structure", () => {
    expect(validateBackgroundUse({ song: "", artists: "", pjsk_mvtype: "" })).toBeNull()
    expect(validateBackgroundUse({ song: "S", artists: "A" })).toBeNull()
    expect(validateBackgroundUse(null)).not.toBeNull()
    expect(validateBackgroundUse({ song: "S", artists: ["A"] })).not.toBeNull()
  })
})

describe("Log redaction", () => {
  it("hides secret query values and fields", () => {
    const url = new URL("http://x/v2/spotify/callback?code=abc&state=1&api_key=k&access_token=t&songName=Lemon")
    expect(safeQuery(url)).toBe("code=[redacted]&state=1&api_key=[redacted]&access_token=[redacted]&songName=Lemon")
    expect(redact({ authorization: "Bearer x", refresh_token: "y", song: "z" })).toEqual({
      authorization: "[redacted]",
      refresh_token: "[redacted]",
      song: "z",
    })
  })
})

describe("Existing endpoints", () => {
  it("still respond", async () => {
    expect((await get("/health")).status).toBe(200)
    const root = await (await get("/")).json()
    expect(root.endpoints.background.selected).toBe("/v3/usebg")
    expect(root.endpoints.lyrics).toBeTruthy()
  })
})

describe("loose background lookup", () => {
  it("finds a file saved with slashes when the title is requested without them", async () => {
    expect((await findBackground("DNA", "Slash Artist", null))?.name).toBe("D⧸N⧸A - Slash Artist.webm")
    expect((await findBackground("D/N/A", "Slash Artist", null))?.name).toBe("D⧸N⧸A - Slash Artist.webm")
    expect(looseStem("D⧸N⧸A - X")).toBe(looseStem("dna - x"))
  })

  it("serves Thai titles", async () => {
    expect((await findBackground("ทดสอบ", "ศิลปิน", null))?.name).toBe("ทดสอบ - ศิลปิน.webm")
    expect(await findBackground("ทดสอบอื่น", "ศิลปิน", null)).toBeNull()
  })

  it("finds a title spelled one letter differently by the same artists", async () => {
    // Spotify spells it with ก, the downloaded file with ค.
    expect((await findBackground("ล็อกเป้า", "Poru, Algorhythm Project", null))?.name).toBe("ล็อคเป้า - Poru, Algorhythm Project.webm")
    expect((await findBackground("ล็อกเป้า", "Algorhythm Project, Poru", null))?.name).toBe("ล็อคเป้า - Poru, Algorhythm Project.webm")
    expect((await get(bgUrl("ล็อกเป้า", "Poru, Algorhythm Project"))).status).toBe(200)
  })

  it("never guesses across other artists, digits, short titles or several near files", async () => {
    expect(await findBackground("ล็อกเป้า", "Poru", null)).toBeNull()
    expect(await findBackground("ล็อกเป้า", "Poru, Algorhythm Project, Someone", null)).toBeNull()
    expect(await findBackground("Part 2", "Series", null)).toBeNull()
    expect(await findBackground("Bot", "Types", null)).toBeNull()
    // "Twin Sung" is one letter from both "Twin Song" and "Twin Sang".
    expect(await findBackground("Twin Sung", "Twins", null)).toBeNull()
  })

  it("compares titles one letter at a time", () => {
    expect(oneLetterApart("ล็อกเป้า", "ล็อคเป้า")).toBe(true)
    expect(oneLetterApart("colour", "color")).toBe(true)
    expect(oneLetterApart("song", "song")).toBe(false)
    expect(oneLetterApart("song", "sing!")).toBe(false)
    expect(oneLetterApart("part 1", "part 2")).toBe(false)
    expect(oneLetterApart("part 1", "part")).toBe(false)
  })
})
