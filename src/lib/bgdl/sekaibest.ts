/**
 * Project SEKAI 2DMVs from the sekai.best database viewer, instead of YouTube.
 *
 * sekai.best reads the game's master data from Sekai-World's sekai-master-db-diff and its
 * assets from an S3-style bucket (storage.sekai.best). Its music page plays a 2DMV as two files:
 *
 *   video  live/2dmode/sekai_mv/{dir}/…mp4     silent; {dir} is the zero-padded music ID, or a
 *                                              per-vocal variant from musicAssetVariants
 *   audio  music/long/{vocal}/{vocal}.mp3      the chosen vocal version (セカイver., バーチャル・シンガーver.…)
 *
 * The downloader finds the music by title, picks the vocal that matches the Spotify credits,
 * and muxes both into one WebM with FFmpeg. Nothing is matched loosely: the title must equal
 * one of the track's titles, and an ambiguous title (two songs with the same name and no
 * credited creator to tell them apart) is refused.
 */
import { spawn } from "node:child_process"
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createLogger } from "../logger"
import { PJSK_CHARACTERS, PJSK_UNITS, cleanTitle, normalizeForMatch, stripVersion, type PjskInfo } from "./match"

const log = createLogger("SekaiBest")

export const DEFAULT_MASTER_URL = "https://sekai-world.github.io/sekai-master-db-diff"
export const DEFAULT_MASTER_EN_URL = "https://sekai-world.github.io/sekai-master-db-en-diff"
export const DEFAULT_I18N_URL = "https://i18n-json.sekai.best"
export const DEFAULT_ASSET_URL = "https://storage.sekai.best/sekai-jp-assets"
const USER_AGENT = "personal-api-background-downloader (+https://github.com/rnnve/api)"
const DB_TTL_MS = 6 * 3600_000

export class SekaiBestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = "SekaiBestError"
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

export interface SekaiBestOptions {
  masterUrl?: string
  masterEnUrl?: string
  i18nUrl?: string
  assetUrl?: string
  /** Also accept the song's original (non-SEKAI) MV when no SEKAI 2DMV exists. */
  allowOriginalMv?: boolean
  /** Mux the vocal audio into the WebM (default true); false leaves the video silent. */
  audio?: boolean
  fetch?: FetchFn
}

const trimSlash = (s: string) => s.replace(/\/+$/, "")

export function sekaiBestOptionsFromEnv(): SekaiBestOptions {
  const flag = (v: string | undefined, dflt: boolean) => (v === undefined || v === "" ? dflt : /^(1|true|yes|on)$/i.test(v))
  return {
    masterUrl: process.env.SEKAI_MASTER_URL || DEFAULT_MASTER_URL,
    masterEnUrl: process.env.SEKAI_MASTER_EN_URL || DEFAULT_MASTER_EN_URL,
    i18nUrl: process.env.SEKAI_I18N_URL || DEFAULT_I18N_URL,
    assetUrl: process.env.SEKAI_BEST_ASSET_URL || DEFAULT_ASSET_URL,
    allowOriginalMv: flag(process.env.SEKAI_BEST_ORIGINAL_MV, false),
    audio: flag(process.env.SEKAI_BEST_AUDIO, true),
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
  if (hits.length === 0) return { music: null, reason: "no song on sekai.best has this title" }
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

export class SekaiBestClient {
  private db: { value: SekaiDb; at: number } | null = null
  private loading: Promise<SekaiDb> | null = null
  readonly opts: Required<Omit<SekaiBestOptions, "fetch">>
  private readonly fetchFn: FetchFn

  constructor(opts: SekaiBestOptions = {}) {
    this.opts = {
      masterUrl: trimSlash(opts.masterUrl ?? DEFAULT_MASTER_URL),
      masterEnUrl: trimSlash(opts.masterEnUrl ?? DEFAULT_MASTER_EN_URL),
      i18nUrl: trimSlash(opts.i18nUrl ?? DEFAULT_I18N_URL),
      assetUrl: trimSlash(opts.assetUrl ?? DEFAULT_ASSET_URL),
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
      throw new SekaiBestError(`request failed: ${err?.message || err}`)
    }
    if (!res.ok) {
      const hint = res.status === 403 ? " (refused; SEKAI_BEST_ASSET_URL can point at another mirror of the assets)" : ""
      throw new SekaiBestError(`HTTP ${res.status} for ${url}${hint}`, res.status)
    }
    return res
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
      log.info("Loaded sekai.best master data", { musics: musics.length, vocals: vocals.length })
      return value
    })().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  /** Keys under a folder of the asset bucket. */
  async list(prefix: string): Promise<string[]> {
    const q = new URLSearchParams({ "list-type": "2", delimiter: "/", "max-keys": "500", prefix })
    return parseS3Keys(await (await this.get(`${this.opts.assetUrl}/?${q}`)).text())
  }

  assetUrl(key: string): string {
    return `${this.opts.assetUrl}/${key.split("/").map(encodeURIComponent).join("/")}`
  }

  async downloadTo(url: string, file: string): Promise<number> {
    const res = await this.get(url)
    if (!res.body) throw new SekaiBestError(`empty response for ${url}`)
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(file))
    return (await stat(file)).size
  }
}

export interface SekaiMvPlan {
  music: SekaiMusic
  vocal: SekaiVocal | null
  kind: "sekai_mv" | "original_mv"
  videoUrl: string
  audioUrl: string | null
  /** sekai.best page, for the logs. */
  page: string
}

/** Finds the 2DMV for a track, or returns null with the reason logged. Throws SekaiBestError when sekai.best cannot be reached. */
export async function findSekaiMv(client: SekaiBestClient, candidates: string[], artists: string[], pjsk: Pick<PjskInfo, "units" | "characters">): Promise<SekaiMvPlan | null> {
  const db = await client.loadDb()
  const match = matchMusic(db, candidates, artists)
  if (!match.music) {
    log.info("No sekai.best match", { reason: match.reason, candidates })
    return null
  }
  const music = match.music
  const vocal = pickVocal(
    db.vocals.filter((v) => v.musicId === music.id),
    pjsk,
  )
  const dir = mvDirectory(db, music, vocal)
  log.info("sekai.best song", { id: music.id, title: music.title, vocal: vocal?.caption ?? null, vocalAsset: vocal?.assetbundleName ?? null, mv: dir, reason: match.reason })
  const kinds: SekaiMvPlan["kind"][] = client.opts.allowOriginalMv ? ["sekai_mv", "original_mv"] : ["sekai_mv"]
  for (const kind of kinds) {
    const key = (await client.list(`live/2dmode/${kind}/${dir}/`)).find((k) => k.toLowerCase().endsWith(".mp4"))
    if (!key) {
      log.info(`No ${kind} on sekai.best`, { music: music.id, dir })
      continue
    }
    const audioUrl = client.opts.audio && vocal ? client.assetUrl(`music/long/${vocal.assetbundleName}/${vocal.assetbundleName}.mp3`) : null
    return { music, vocal, kind, videoUrl: client.assetUrl(key), audioUrl, page: `https://sekai.best/music/${music.id}` }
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
    child.on("error", (err: NodeJS.ErrnoException) => reject(new SekaiBestError(err.code === "ENOENT" ? "ffmpeg not found (set FFMPEG_PATH or install FFmpeg)" : err.message)))
    child.on("close", (code) => (code === 0 ? resolve() : reject(new SekaiBestError(`ffmpeg exited with code ${code}: ${stderr.trim().split("\n").pop() ?? ""}`))))
  })
}

/** Downloads video and audio into a staging folder, muxes them to WebM, and moves the result into place. */
export async function downloadSekaiMv(client: SekaiBestClient, plan: SekaiMvPlan, dest: string, maxHeight = 1080): Promise<string> {
  if (!dest.endsWith(".webm")) throw new SekaiBestError("destination must be a .webm file")
  await mkdir(dirname(dest), { recursive: true })
  const staging = await mkdtemp(join(dirname(dest), ".partial-"))
  const started = Date.now()
  try {
    const video = join(staging, "video.mp4")
    const audio = plan.audioUrl ? join(staging, "audio.mp3") : null
    log.info("Downloading from sekai.best", { file: basename(dest), video: plan.videoUrl, audio: plan.audioUrl })
    await client.downloadTo(plan.videoUrl, video)
    if (audio && plan.audioUrl) {
      try {
        await client.downloadTo(plan.audioUrl, audio)
      } catch (err: any) {
        throw new SekaiBestError(`vocal audio unavailable: ${err?.message}`)
      }
    }
    const out = join(staging, "out.webm")
    await runFfmpeg(ffmpegArgs(video, audio, out, maxHeight))
    const info = await stat(out).catch(() => null)
    if (!info || info.size === 0) throw new SekaiBestError("ffmpeg did not produce a WebM file")
    await rename(out, dest)
    log.info("Download complete", { file: basename(dest), size: `${(info.size / 1048576).toFixed(1)} MiB`, seconds: ((Date.now() - started) / 1000).toFixed(1) })
    return dest
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
