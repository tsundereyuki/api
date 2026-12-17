/**
 * Project SEKAI 2DMVs from the game's own files, served by MoeSekai's asset viewer
 * (https://pjsk.moe/en-us/asset-viewer/), instead of YouTube.
 *
 * Song data is the game's master data from Sekai-World's sekai-master-db-diff (the same data
 * pjsk.moe and sekai.best show). The files come from storage.pjsk.moe (backup:
 * storage.exmeaning.com), where a 2DMV is two files:
 *
 *   video  live/2dmode/sekai_mv/{dir}/{dir}.mp4   silent; {dir} is the zero-padded music ID, or a
 *                                                 per-vocal variant from musicAssetVariants
 *   audio  music/long/{vocal}/{vocal}.mp3         the chosen vocal version (セカイver., バーチャル・シンガーver.…)
 *
 * A folder URL returns a JSON listing with each file's size and SHA-256, which every download
 * is checked against. The downloader finds the music by title, picks the vocal that matches the
 * Spotify credits, and muxes both into one WebM with FFmpeg. Nothing is matched loosely: the
 * title must equal one of the track's titles, and an ambiguous title (two songs with the same
 * name and no credited creator to tell them apart) is refused.
 *
 * MoeSekai hosts these files free for non-commercial use and asks clients not to bulk-scrape:
 * this fetches one MV per new song, and folder listings are cached.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createLogger } from "../logger"
import { PJSK_CHARACTERS, PJSK_UNITS, cleanTitle, normalizeForMatch, stripVersion, type PjskInfo } from "./match"

const log = createLogger("PjskMoe")

export const DEFAULT_MASTER_URL = "https://sekai-world.github.io/sekai-master-db-diff"
export const DEFAULT_MASTER_EN_URL = "https://sekai-world.github.io/sekai-master-db-en-diff"
export const DEFAULT_I18N_URL = "https://i18n-json.sekai.best"
export const DEFAULT_ASSET_URLS = ["https://storage.pjsk.moe/sekai-jp-assets", "https://storage.exmeaning.com/sekai-jp-assets"]
const USER_AGENT = "personal-api-background-downloader (+https://github.com/rnnve/api)"
const DB_TTL_MS = 6 * 3600_000
const LISTING_TTL_MS = 3600_000

export class PjskAssetError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = "PjskAssetError"
  }
}

export interface SekaiMusic {
  id: number
  title: string
  pronunciation?: string
  lyricist?: string
  composer?: string
  arranger?: string
}

export interface SekaiVocal {
  id: number
  musicId: number
  musicVocalType: string
  caption?: string
  characters: { characterType: string; characterId: number }[]
  assetbundleName: string
}

export interface SekaiAssetVariant {
  musicVocalId: number
  musicAssetType: string
  assetbundleName: string
}

export interface SekaiDb {
  musics: SekaiMusic[]
  vocals: SekaiVocal[]
  variants: SekaiAssetVariant[]
  /** Other titles by music ID: English master data and sekai.best's translations. */
  altTitles: Map<number, string[]>
}

export type FetchFn = (url: string) => Promise<Response>

export interface PjskAssetOptions {
  masterUrl?: string
  masterEnUrl?: string
  i18nUrl?: string
  /** Asset mirrors, tried in order: each is a base URL followed by the game's asset path. */
  assetUrls?: string[]
  /** Also accept the song's original (non-SEKAI) MV when no SEKAI 2DMV exists. */
  allowOriginalMv?: boolean
  /** Mux the vocal audio into the WebM (default true); false leaves the video silent. */
  audio?: boolean
  fetch?: FetchFn
}

const trimSlash = (s: string) => s.replace(/\/+$/, "")

export function pjskAssetOptionsFromEnv(): PjskAssetOptions {
  const flag = (v: string | undefined, dflt: boolean) => (v === undefined || v === "" ? dflt : /^(1|true|yes|on)$/i.test(v))
  const urls = (process.env.PJSK_ASSET_URLS || "").split(",").map((u) => u.trim()).filter(Boolean)
  return {
    masterUrl: process.env.SEKAI_MASTER_URL || DEFAULT_MASTER_URL,
    masterEnUrl: process.env.SEKAI_MASTER_EN_URL || DEFAULT_MASTER_EN_URL,
    i18nUrl: process.env.SEKAI_I18N_URL || DEFAULT_I18N_URL,
    assetUrls: urls.length ? urls : DEFAULT_ASSET_URLS,
    allowOriginalMv: flag(process.env.PJSK_ORIGINAL_MV, false),
    audio: flag(process.env.PJSK_MV_AUDIO, true),
  }
}

// ---------------------------------------------------------------------------------------------
// Matching (pure)

/** Game character IDs 1–20 follow PJSK_CHARACTERS' order; 21–26 are the virtual singers. */
const CHARACTER_IDS: Record<string, number> = Object.fromEntries(Object.keys(PJSK_CHARACTERS).map((name, i) => [name, i + 1]))
const UNIT_CHARACTER_IDS: Record<string, number[]> = Object.fromEntries(
  Object.keys(PJSK_UNITS).map((unit, u) => [unit, [1, 2, 3, 4].map((n) => u * 4 + n)]),
)

const titleForms = (t: string) => [...new Set([cleanTitle(t), stripVersion(cleanTitle(t))].map(normalizeForMatch).filter(Boolean))]

/** Credited creators (lyricist, composer, arranger) of a music, normalized. */
function creators(m: SekaiMusic): string[] {
  return [m.lyricist, m.composer, m.arranger]
    .flatMap((c) => (c ?? "").split(/\s*(?:[、,／/&＆・]|\band\b)\s*/u))
    .map(normalizeForMatch)
    .filter((c) => c && c !== "-")
}

export interface MusicMatch {
  music: SekaiMusic | null
  reason: string
}

/**
 * The music whose title (Japanese, English or translated) equals one of the candidates
 * (normalized, as from titleCandidates). Several matches are narrowed by the credited artists;
 * if that does not leave exactly one, nothing is returned.
 */
export function matchMusic(db: SekaiDb, candidates: string[], artists: string[]): MusicMatch {
  const wanted = new Set(candidates)
  const hits = db.musics.filter((m) => [m.title, ...(db.altTitles.get(m.id) ?? [])].some((t) => titleForms(t).some((f) => wanted.has(f))))
  if (hits.length === 0) return { music: null, reason: "no Project SEKAI song has this title" }
  if (hits.length === 1) return { music: hits[0]!, reason: `title match (music ${hits[0]!.id})` }
  const credited = artists.map(normalizeForMatch)
  const byCreator = hits.filter((m) => creators(m).some((c) => credited.includes(c)))
  if (byCreator.length === 1) return { music: byCreator[0]!, reason: `title and creator match (music ${byCreator[0]!.id})` }
  return { music: null, reason: `ambiguous title: music ${hits.map((m) => m.id).join(", ")}` }
}

/**
 * The vocal version matching the Spotify credits: the one whose singers overlap most with the
 * credited units and characters. SEKAI versions win ties for Project SEKAI songs.
 */
export function pickVocal(vocals: SekaiVocal[], pjsk: Pick<PjskInfo, "units" | "characters">): SekaiVocal | null {
  if (vocals.length === 0) return null
  const wanted = new Set<number>()
  for (const c of pjsk.characters) if (CHARACTER_IDS[c]) wanted.add(CHARACTER_IDS[c]!)
  for (const u of pjsk.units) for (const id of UNIT_CHARACTER_IDS[u] ?? []) wanted.add(id)
  const order = ["sekai", "original_song", "virtual_singer", "another_vocal"]
  const typeRank = (t: string) => (order.includes(t) ? order.indexOf(t) : order.length)
  const score = (v: SekaiVocal) =>
    v.characters.filter((c) => c.characterType === "game_character" && wanted.has(c.characterId)).length
  return [...vocals].sort((a, b) => score(b) - score(a) || typeRank(a.musicVocalType) - typeRank(b.musicVocalType) || a.id - b.id)[0]!
}

/** The MV folder: a per-vocal variant when the game has one, else the zero-padded music ID. */
export function mvDirectory(db: SekaiDb, music: SekaiMusic, vocal: SekaiVocal | null): string {
  const variant = vocal && db.variants.find((v) => v.musicVocalId === vocal.id && v.musicAssetType === "mv")
  return variant?.assetbundleName || String(music.id).padStart(4, "0")
}

export interface AssetFile {
  /** Path inside the asset bucket, e.g. live/2dmode/sekai_mv/0596/0596.mp4. */
  key: string
  size?: number
  sha256?: string
}

/**
 * Files in a folder listing. MoeSekai answers a folder URL with
 * { format: "directory-listing", files: [{ name, size, sha256 }] }; an S3 ListObjectsV2 XML
 * answer (other mirrors) is also understood.
 */
export function parseListing(body: string, prefix: string): AssetFile[] {
  const text = body.trim()
  if (text.startsWith("{")) {
    const doc = JSON.parse(text)
    if (doc?.format !== "directory-listing" || !Array.isArray(doc.files)) throw new PjskAssetError(`unsupported folder listing: format ${String(doc?.format)}`)
    return doc.files
      .filter((f: any) => typeof f?.name === "string")
      .map((f: any) => ({
        key: prefix + f.name,
        size: typeof f.size === "number" ? f.size : undefined,
        sha256: typeof f.sha256 === "string" ? f.sha256.toLowerCase() : undefined,
      }))
  }
  if (text.startsWith("<")) return parseS3Keys(text).map((key) => ({ key }))
  throw new PjskAssetError("unrecognized folder listing")
}

/** Object keys from an S3 ListObjectsV2 XML response. */
export function parseS3Keys(xml: string): string[] {
  const decode = (s: string) =>
    s
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
  return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => decode(m[1]!))
}

// ---------------------------------------------------------------------------------------------
// Network

export class PjskAssetClient {
  private db: { value: SekaiDb; at: number } | null = null
  private loading: Promise<SekaiDb> | null = null
  private listings = new Map<string, { files: AssetFile[]; at: number }>()
  readonly opts: Required<Omit<PjskAssetOptions, "fetch">>
  private readonly fetchFn: FetchFn

  constructor(opts: PjskAssetOptions = {}) {
    this.opts = {
      masterUrl: trimSlash(opts.masterUrl ?? DEFAULT_MASTER_URL),
      masterEnUrl: trimSlash(opts.masterEnUrl ?? DEFAULT_MASTER_EN_URL),
      i18nUrl: trimSlash(opts.i18nUrl ?? DEFAULT_I18N_URL),
      assetUrls: (opts.assetUrls?.length ? opts.assetUrls : DEFAULT_ASSET_URLS).map(trimSlash),
      allowOriginalMv: opts.allowOriginalMv ?? false,
      audio: opts.audio ?? true,
    }
    this.fetchFn = opts.fetch ?? ((url) => fetch(url, { headers: { "User-Agent": USER_AGENT } }))
  }

  private async get(url: string): Promise<Response> {
    let res: Response
    try {
      res = await this.fetchFn(url)
    } catch (err: any) {
      throw new PjskAssetError(`request failed for ${url}: ${err?.message || err}`)
    }
    if (!res.ok) throw new PjskAssetError(`HTTP ${res.status} for ${url}`, res.status)
    return res
  }

  /**
   * Runs a request against each asset mirror in turn. A 404 is an answer (the file does not
   * exist) and is not retried elsewhere; other failures move on to the next mirror.
   */
  private async fromMirrors<T>(path: string, use: (res: Response, url: string) => Promise<T>): Promise<T> {
    let last: unknown
    for (const base of this.opts.assetUrls) {
      const url = `${base}/${path}`
      try {
        return await use(await this.get(url), url)
      } catch (err: any) {
        if (err instanceof PjskAssetError && err.status === 404) throw err
        last = err
        log.warn("Asset mirror failed", { url, error: err?.message })
      }
    }
    throw last instanceof Error ? last : new PjskAssetError(String(last))
  }

  private async json<T>(url: string): Promise<T> {
    return (await (await this.get(url)).json()) as T
  }

  /** Master data, cached for six hours; concurrent callers share one load. */
  async loadDb(): Promise<SekaiDb> {
    if (this.db && Date.now() - this.db.at < DB_TTL_MS) return this.db.value
    this.loading ??= (async () => {
      const { masterUrl, masterEnUrl, i18nUrl } = this.opts
      const [musics, vocals, variants] = await Promise.all([
        this.json<SekaiMusic[]>(`${masterUrl}/musics.json`),
        this.json<SekaiVocal[]>(`${masterUrl}/musicVocals.json`),
        this.json<SekaiAssetVariant[]>(`${masterUrl}/musicAssetVariants.json`).catch(() => [] as SekaiAssetVariant[]),
      ])
      const altTitles = new Map<number, string[]>()
      const add = (id: number, t: unknown) => {
        if (typeof t !== "string" || !t.trim()) return
        const list = altTitles.get(id) ?? []
        if (!list.includes(t)) altTitles.set(id, [...list, t])
      }
      // Optional: English server titles and sekai.best's translations.
      const [en, i18n] = await Promise.all([
        this.json<SekaiMusic[]>(`${masterEnUrl}/musics.json`).catch((err) => (log.debug("No English master data", { error: err?.message }), [])),
        this.json<Record<string, string>>(`${i18nUrl}/en/music_titles.json`).catch((err) => (log.debug("No title translations", { error: err?.message }), {})),
      ])
      for (const m of en) add(m.id, m.title)
      for (const [id, t] of Object.entries(i18n)) add(Number(id), t)
      const value = { musics, vocals, variants, altTitles }
      this.db = { value, at: Date.now() }
      log.info("Loaded Project SEKAI master data", { musics: musics.length, vocals: vocals.length })
      return value
    })().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  /** Files in an asset folder (prefix ends with "/"); a missing folder is an empty list. Cached for an hour. */
  async list(prefix: string): Promise<AssetFile[]> {
    const hit = this.listings.get(prefix)
    if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.files
    const path = prefix.split("/").map(encodeURIComponent).join("/")
    let files: AssetFile[]
    try {
      files = await this.fromMirrors(path, async (res) => parseListing(await res.text(), prefix))
    } catch (err) {
      if (!(err instanceof PjskAssetError && err.status === 404)) throw err
      files = []
    }
    this.listings.set(prefix, { files, at: Date.now() })
    return files
  }

  /** Downloads a file, checking its size and SHA-256 when the listing gave them. */
  async downloadTo(file: AssetFile, dest: string): Promise<string> {
    const path = file.key.split("/").map(encodeURIComponent).join("/")
    return this.fromMirrors(path, async (res, url) => {
      if (!res.body) throw new PjskAssetError(`empty response for ${url}`)
      const hash = createHash("sha256")
      const tap = new Transform({
        transform(chunk, _enc, done) {
          hash.update(chunk)
          done(null, chunk)
        },
      })
      await pipeline(Readable.fromWeb(res.body as any), tap, createWriteStream(dest))
      const size = (await stat(dest)).size
      if (file.size !== undefined && size !== file.size) throw new PjskAssetError(`size mismatch for ${url}: got ${size}, expected ${file.size}`)
      const digest = hash.digest("hex")
      if (file.sha256 && digest !== file.sha256) throw new PjskAssetError(`SHA-256 mismatch for ${url}`)
      return url
    })
  }
}

export interface SekaiMvPlan {
  music: SekaiMusic
  vocal: SekaiVocal | null
  kind: "sekai_mv" | "original_mv"
  video: AssetFile
  audio: AssetFile | null
}

/** Finds the 2DMV for a track, or returns null with the reason logged. Throws PjskAssetError when the files cannot be reached. */
export async function findSekaiMv(client: PjskAssetClient, candidates: string[], artists: string[], pjsk: Pick<PjskInfo, "units" | "characters">): Promise<SekaiMvPlan | null> {
  const db = await client.loadDb()
  const match = matchMusic(db, candidates, artists)
  if (!match.music) {
    log.info("Not in the Project SEKAI song list", { reason: match.reason, candidates })
    return null
  }
  const music = match.music
  const vocal = pickVocal(
    db.vocals.filter((v) => v.musicId === music.id),
    pjsk,
  )
  const dir = mvDirectory(db, music, vocal)
  log.info("Project SEKAI song", { id: music.id, title: music.title, vocal: vocal?.caption ?? null, vocalAsset: vocal?.assetbundleName ?? null, mv: dir, reason: match.reason })
  const kinds: SekaiMvPlan["kind"][] = client.opts.allowOriginalMv ? ["sekai_mv", "original_mv"] : ["sekai_mv"]
  for (const kind of kinds) {
    const video = (await client.list(`live/2dmode/${kind}/${dir}/`)).find((f) => f.key.toLowerCase().endsWith(".mp4"))
    if (!video) {
      log.info(`No ${kind} in the game files`, { music: music.id, dir })
      continue
    }
    let audio: AssetFile | null = null
    if (client.opts.audio && vocal) {
      const name = `${vocal.assetbundleName}.mp3`
      audio = (await client.list(`music/long/${vocal.assetbundleName}/`)).find((f) => f.key.endsWith(`/${name}`)) ?? null
      if (!audio) throw new PjskAssetError(`vocal audio music/long/${vocal.assetbundleName}/${name} is missing`)
    }
    return { music, vocal, kind, video, audio }
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// Muxing

export function ffmpegArgs(video: string, audio: string | null, out: string, maxHeight: number): string[] {
  const scale = maxHeight > 0 ? ["-vf", `scale=-2:'min(ih,${Math.floor(maxHeight)})'`] : []
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-i", video,
    ...(audio ? ["-i", audio, "-map", "0:v:0", "-map", "1:a:0"] : ["-map", "0:v:0"]),
    ...scale,
    "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1",
    ...(audio ? ["-c:a", "libopus", "-b:a", "160k", "-shortest"] : ["-an"]),
    out,
  ]
}

function runFfmpeg(args: string[]): Promise<void> {
  const bin = process.env.FFMPEG_PATH || "ffmpeg"
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString()).slice(-2000)))
    child.on("error", (err: NodeJS.ErrnoException) => reject(new PjskAssetError(err.code === "ENOENT" ? "ffmpeg not found (set FFMPEG_PATH or install FFmpeg)" : err.message)))
    child.on("close", (code) => (code === 0 ? resolve() : reject(new PjskAssetError(`ffmpeg exited with code ${code}: ${stderr.trim().split("\n").pop() ?? ""}`))))
  })
}

/** Downloads video and audio into a staging folder, muxes them to WebM, and moves the result into place. */
export async function downloadSekaiMv(client: PjskAssetClient, plan: SekaiMvPlan, dest: string, maxHeight = 1080): Promise<string> {
  if (!dest.endsWith(".webm")) throw new PjskAssetError("destination must be a .webm file")
  await mkdir(dirname(dest), { recursive: true })
  const staging = await mkdtemp(join(dirname(dest), ".partial-"))
  const started = Date.now()
  try {
    const video = join(staging, "video.mp4")
    const audio = plan.audio ? join(staging, "audio.mp3") : null
    log.info("Downloading the game's 2DMV", { file: basename(dest), video: plan.video.key, audio: plan.audio?.key ?? null })
    await client.downloadTo(plan.video, video)
    if (audio && plan.audio) await client.downloadTo(plan.audio, audio)
    const out = join(staging, "out.webm")
    await runFfmpeg(ffmpegArgs(video, audio, out, maxHeight))
    const info = await stat(out).catch(() => null)
    if (!info || info.size === 0) throw new PjskAssetError("ffmpeg did not produce a WebM file")
    await rename(out, dest)
    log.info("Download complete", { file: basename(dest), size: `${(info.size / 1048576).toFixed(1)} MiB`, seconds: ((Date.now() - started) / 1000).toFixed(1) })
    return dest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
