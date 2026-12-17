/**
 * Background downloader: finds the current Spotify track's background video, downloads it
 * as WebM, and selects it in background_use.json.
 *
 *   Normal songs:   data/{song} - {artists}.webm
 *   Project SEKAI:  data/pjsk/2dmv/… (pjsk.moe game files, else YouTube) first, then data/pjsk/3dmv/… when an official 3DMV exists
 */
import { readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { BackgroundNameError, PJSK_MV_TYPES, backgroundPath, getBackgroundAutoFile, getBackgroundDataDir, type PjskMvType } from "../backgrounds"
import { createLogger } from "../logger"
import { SpotifyApiError, SpotifyAuthError, SpotifyConfigError } from "../spotify"
import { downloadWebm } from "./download"
import { CONFIDENT_SCORE, PJSK_CHARACTERS, cleanTitle, detectPjsk, normalizeForMatch, selectNormalMv, selectPjskMv, titleCandidates, videoUrl, type Choice, type Evaluation, type PjskInfo, type Video } from "./match"
import { buildSelection, writeSelection, type Selection } from "./selection"
import { TrackNotIdentified, getCurrentTrack, localizedTitles, type CurrentTrack } from "./spotify"
import { PjskAssetClient, PjskAssetError, downloadSekaiMv, findSekaiMv, pjskAssetOptionsFromEnv } from "./pjskmoe"
import { YouTubeError, YouTubeQuotaError, loadOfficialChannels, searchYouTube, youtube } from "./youtube"

const log = createLogger("Downloader")

export type SearchFn = (query: string, channelId: string | null) => Promise<Video[]>
export type DownloadFn = (url: string, dest: string) => Promise<string>
/**
 * Fetches a Project SEKAI 2DMV from the game's files (pjsk.moe) into dest. "found" is a dry
 * run's hit; "failed" means the files could not be fetched, so the YouTube search runs instead.
 */
export type SekaiFn = (req: { candidates: string[]; artists: string[]; pjsk: PjskInfo; dest: string; dryRun: boolean }) => Promise<"downloaded" | "found" | "not_found" | "failed">

export const PJSK_SOURCES = ["pjskmoe", "youtube"] as const
export type PjskSource = (typeof PJSK_SOURCES)[number]

export interface DownloaderConfig {
  dataDir: string
  /** Where the automatic selection is written: background_auto.json, never background_use.json. */
  autoFile: string
  preferredMv: PjskMvType
  maxHeight: number
  officialChannels: string[]
  titleAliases: Record<string, string[]>
  dryRun: boolean
  /**
   * Where Project SEKAI MVs come from, in order (PJSK_MV_SOURCES, default pjskmoe only).
   * pjsk.moe has 2DMVs; 3DMVs exist only on YouTube, so without "youtube" none is fetched.
   */
  pjskSources?: PjskSource[]
}

export interface Outcome {
  /** search_failed / quota_exceeded: YouTube could not be searched, so whether an MV exists is unknown. */
  status: "selected" | "unchanged" | "no_video" | "track_changed" | "dry_run" | "search_failed" | "quota_exceeded"
  selection: Selection | null
  downloaded: string[]
}

export async function isCompleteFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null)
  return Boolean(info?.isFile() && info.size > 0)
}

export async function loadConfig(dryRun = false): Promise<DownloaderConfig> {
  const preferred = (process.env.PJSK_PREFERRED_MV || "2dmv").trim().toLowerCase()
  if (!(PJSK_MV_TYPES as readonly string[]).includes(preferred)) throw new Error(`PJSK_PREFERRED_MV must be 2dmv or 3dmv, not "${preferred}"`)
  const maxHeight = Number(process.env.BACKGROUND_MAX_HEIGHT || 1080)
  if (!Number.isFinite(maxHeight)) throw new Error("BACKGROUND_MAX_HEIGHT must be a number")
  let titleAliases: Record<string, string[]> = {}
  const aliasFile = resolve(process.env.TITLE_ALIASES_FILE || join("config", "title_aliases.json"))
  try {
    const raw = JSON.parse(await readFile(aliasFile, "utf8"))?.aliases ?? {}
    for (const [k, v] of Object.entries(raw)) if (Array.isArray(v)) titleAliases[k] = v.filter((x): x is string => typeof x === "string")
  } catch (err: any) {
    if (err?.code !== "ENOENT") log.warn("Ignoring title_aliases.json: invalid JSON", { error: err?.message })
  }
  const pjskSources = (process.env.PJSK_MV_SOURCES || "pjskmoe")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  for (const s of pjskSources) if (!(PJSK_SOURCES as readonly string[]).includes(s)) throw new Error(`PJSK_MV_SOURCES: unknown source "${s}" (use pjskmoe, youtube)`)
  const channelsFile = resolve(process.env.PJSK_OFFICIAL_CHANNELS_FILE || join("config", "official_channels.json"))
  return {
    dataDir: getBackgroundDataDir(),
    autoFile: getBackgroundAutoFile(),
    preferredMv: preferred as PjskMvType,
    maxHeight,
    // Resolving channel handles costs YouTube quota: only when YouTube is a Project SEKAI source.
    officialChannels: pjskSources.includes("youtube") ? await loadOfficialChannels(channelsFile, !dryRun || Boolean(process.env.YOUTUBE_API_KEY)) : [],
    titleAliases,
    dryRun,
    pjskSources: [...new Set(pjskSources)] as PjskSource[],
  }
}

function dedupeTerms(terms: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const t of terms) {
    const n = normalizeForMatch(t)
    if (n && !seen.has(n)) {
      seen.add(n)
      out.push(t.trim())
    }
  }
  return out
}

/** Search query: song title, Spotify artists, detected units/characters, then the suffix. */
export function buildQuery(title: string, artists: string[], units: string[] = [], characters: string[] = [], suffix = ""): string {
  let q = dedupeTerms([title, ...artists, ...units, ...characters]).join(" ")
  if (q.length > 180) q = q.slice(0, 180).replace(/\s+\S*$/, "")
  return `${q} ${suffix}`.trim()
}

/**
 * Short queries for a Project SEKAI MV, most specific first:
 *   "{title} 2DMV", "{title} Project SEKAI 2DMV", "{title} プロセカ 2DMV", "{title} {unit}", "{title}",
 *   then "{alternative title} 2DMV". Character names are used only when no unit is credited.
 */
export function pjskQueries(title: string, mv: PjskMvType, pjsk: Pick<PjskInfo, "units" | "characters">, altTitles: string[] = []): string[] {
  const label = mv.toUpperCase()
  const extra = pjsk.units.length ? pjsk.units.slice(0, 1) : pjsk.characters.slice(0, 2)
  const queries = [
    `${title} ${label}`,
    `${title} Project SEKAI ${label}`,
    `${title} プロセカ ${label}`,
    ...(extra.length ? [`${title} ${extra.join(" ")}`] : []),
    title,
    ...altTitles.slice(0, 3).map((alt) => `${alt} ${label}`),
  ]
  return dedupeTerms(queries)
}

/** Queries for a normal song: "{title} {artist}", then alternative titles. */
export function normalQueries(title: string, artists: string[], altTitles: string[] = []): string[] {
  const artist = artists[0] ?? ""
  return dedupeTerms([`${title} ${artist}`, ...altTitles.slice(0, 3).map((alt) => `${alt} ${artist}`)])
}

export interface FindResult extends Choice {
  /** Set when a search failed: the result says nothing about whether the MV exists. */
  error?: YouTubeError
  queries: number
}

/**
 * Runs queries one at a time, pooling every result, and stops as soon as a confident match
 * is found. A failed search is reported as an error, never as "not found"; when quota or rate
 * limits block YouTube, no further queries are tried.
 */
export async function findVideo(search: SearchFn, queries: string[], channels: (string | null)[], pick: (r: Video[]) => Choice): Promise<FindResult> {
  const pool: Video[] = []
  const seen = new Set<string>()
  let choice: Choice = { video: null, reason: "no search was made" }
  let error: YouTubeError | undefined
  let ran = 0
  outer: for (const q of queries) {
    for (const ch of channels) {
      let batch: Video[]
      try {
        ran++
        batch = await search(q, ch)
      } catch (err: any) {
        error = err instanceof YouTubeError ? err : new YouTubeError(err?.message || String(err))
        log.error("YouTube search failed", { q, error: error.message })
        if (error instanceof YouTubeQuotaError) break outer
        continue
      }
      for (const v of batch) if (!seen.has(v.id)) {
        seen.add(v.id)
        pool.push(v)
      }
    }
    choice = pick(pool)
    if (choice.video && (choice.score ?? 0) >= CONFIDENT_SCORE) {
      log.info("Confident match; skipping remaining queries", { q, score: choice.score?.toFixed(2), skipped: queries.length - queries.indexOf(q) - 1 })
      return { ...choice, queries: ran }
    }
    log.info(choice.video ? "Match found; trying more queries for a better one" : "No suitable result yet", { q, reason: choice.reason })
  }
  if (choice.video) return { ...choice, queries: ran }
  if (error) return { video: null, reason: `YouTube search failed: ${error.message}`, error, queries: ran }
  return { ...choice, queries: ran }
}

function PJSK_CHARACTER_KANJI(characters: string[]): Record<string, string> {
  return Object.fromEntries(characters.map((c) => [c, PJSK_CHARACTERS[c] ?? ""]))
}

const note = (e: Evaluation) =>
  log.debug(e.accepted ? "Candidate accepted" : "Candidate rejected", {
    title: e.video.title,
    id: e.video.id,
    channel: e.video.channelTitle,
    channelId: e.video.channelId,
    score: e.score.toFixed(2),
    mv: e.mv,
    official: e.official,
    reason: e.reason,
  })

export async function processTrack(
  track: CurrentTrack,
  cfg: DownloaderConfig,
  search: SearchFn,
  download: DownloadFn,
  localized: string[] = [],
  stillCurrent: () => Promise<boolean> = async () => true,
  sekai?: SekaiFn,
): Promise<Outcome> {
  const song = track.title
  const artistString = track.artistString
  const aliases = dedupeTerms([...localized, ...(cfg.titleAliases[song] ?? []), ...(cfg.titleAliases[cleanTitle(song)] ?? [])])
  const candidates = titleCandidates(song, aliases)
  const altTitles = aliases.filter((a) => normalizeForMatch(cleanTitle(a)) !== normalizeForMatch(cleanTitle(song)))
  const pjsk = detectPjsk(song, track.artists)
  const downloaded: string[] = []
  log.info("Matching titles", { spotifyTitle: song, extractedTitle: cleanTitle(song), candidates })

  let searchError: YouTubeError | undefined
  const fetchVideo = async (dest: string, choice: Choice, label: string) => {
    log.info(`Selected ${label}`, { title: choice.video!.title, url: videoUrl(choice.video!), channelId: choice.video!.channelId, score: choice.score?.toFixed(2), reason: choice.reason })
    if (cfg.dryRun) return
    try {
      downloaded.push(await download(videoUrl(choice.video!), dest))
    } catch (err: any) {
      log.error(`Download of ${label} failed`, { error: err?.message })
    }
  }
  const failedStatus = (): Outcome["status"] => (searchError instanceof YouTubeQuotaError ? "quota_exceeded" : "search_failed")
  const pathFor = (mv: PjskMvType | null) => backgroundPath(song, artistString, mv, cfg.dataDir)
  let selection: Selection
  let dest: string

  if (pjsk.isPjsk) {
    log.info("Project SEKAI song detected", { units: pjsk.units, characters: pjsk.characters })
    const sources = cfg.pjskSources ?? ["youtube"]
    const channels = [...cfg.officialChannels].sort()
    if (channels.length === 0) log.error("No official Project SEKAI channels configured; refusing to download unverified MVs")
    const ignore = [...track.artists, ...pjsk.units, ...pjsk.characters, ...Object.values(PJSK_CHARACTER_KANJI(pjsk.characters))]
    const base = cleanTitle(song)
    for (const mv of PJSK_MV_TYPES) {
      // 2DMV first, then 3DMV, each searched and validated on its own.
      const target = pathFor(mv)
      if (await isCompleteFile(target)) {
        log.info(`${mv.toUpperCase()} already downloaded`, { file: target.split("/").pop() })
        continue
      }
      if (mv === "2dmv" && sekai && sources.includes("pjskmoe")) {
        const r = await sekai({ candidates, artists: track.artists, pjsk, dest: target, dryRun: cfg.dryRun })
        if (r === "downloaded" || r === "found") continue
        log.info(r === "failed" ? "pjsk.moe download failed; searching YouTube" : "No 2DMV in the game files; searching YouTube")
      }
      if (!sources.includes("youtube")) continue
      if (channels.length === 0) continue
      if (searchError instanceof YouTubeQuotaError) {
        log.warn(`Skipping the ${mv.toUpperCase()} search: YouTube is blocked`, { reason: searchError.message })
        continue
      }
      const label = mv.toUpperCase()
      const queries = pjskQueries(base, mv, pjsk, altTitles.map(cleanTitle))
      log.info(`${label} search plan`, { queries })
      const found = await findVideo(search, queries, channels, (r) => selectPjskMv(r, mv, candidates, channels, note, ignore))
      if (found.video) await fetchVideo(target, found, label)
      else if (found.error) {
        searchError = found.error
        log.warn(`${label} search failed; it is unknown whether one exists`, { song, reason: found.reason })
      } else log.warn(`No ${label} found`, { song, reason: found.reason, queries: found.queries })
    }
    const order = [cfg.preferredMv, ...PJSK_MV_TYPES.filter((m) => m !== cfg.preferredMv)]
    let chosen: PjskMvType | null = null
    for (const mv of order) if (await isCompleteFile(pathFor(mv))) {
      chosen = mv
      break
    }
    if (!chosen) {
      if (!cfg.dryRun) log.warn("No Project SEKAI MV is available; background_use.json is left unchanged", { song })
      return { status: cfg.dryRun ? "dry_run" : searchError ? failedStatus() : "no_video", selection: null, downloaded }
    }
    dest = pathFor(chosen)
    selection = buildSelection(song, artistString, chosen)
  } else {
    dest = pathFor(null)
    if (await isCompleteFile(dest)) log.info("Background already downloaded", { file: dest.split("/").pop() })
    else {
      const queries = normalQueries(cleanTitle(song), track.artists, altTitles.map(cleanTitle))
      log.info("Music video search plan", { queries })
      const found = await findVideo(search, queries, [null], (r) => selectNormalMv(r, candidates, track.artists, note))
      if (found.video) await fetchVideo(dest, found, "music video")
      else if (found.error) {
        searchError = found.error
        log.warn("Music video search failed; it is unknown whether one exists", { song, reason: found.reason })
      } else log.warn("No music video found", { song, reason: found.reason })
    }
    if (!(await isCompleteFile(dest))) {
      if (!cfg.dryRun) log.warn("No background is available; background_use.json is left unchanged", { song })
      return { status: cfg.dryRun ? "dry_run" : searchError ? failedStatus() : "no_video", selection: null, downloaded }
    }
    selection = buildSelection(song, artistString, "")
  }

  if (cfg.dryRun) {
    log.info("Dry run: would select", { ...selection })
    return { status: "dry_run", selection, downloaded }
  }
  // Never point the selection at a missing or incomplete file.
  if (!(await isCompleteFile(dest))) {
    log.error("Selected file is missing; not updating background_use.json")
    return { status: "no_video", selection: null, downloaded }
  }
  if (!(await stillCurrent())) {
    log.warn("The Spotify track changed during the download; not selecting it", { song })
    return { status: "track_changed", selection, downloaded }
  }
  const changed = await writeSelection(cfg.autoFile, selection)
  return { status: changed ? "selected" : "unchanged", selection, downloaded }
}

let sekaiClient: PjskAssetClient | null = null

/** The pjsk.moe source used by runOnce, built from the environment on first use. */
export function sekaiFetcher(cfg: DownloaderConfig): SekaiFn {
  return async ({ candidates, artists, pjsk, dest, dryRun }) => {
    sekaiClient ??= new PjskAssetClient(pjskAssetOptionsFromEnv())
    try {
      const plan = await findSekaiMv(sekaiClient, candidates, artists, pjsk)
      if (!plan) return "not_found"
      log.info("Selected 2DMV from the game files", { music: plan.music.id, kind: plan.kind, video: plan.video.key, vocal: plan.vocal?.caption ?? null })
      if (dryRun) return "found"
      await downloadSekaiMv(sekaiClient, plan, dest, cfg.maxHeight)
      return "downloaded"
    } catch (err: any) {
      log.error(err instanceof PjskAssetError ? `pjsk.moe: ${err.message}` : "pjsk.moe download failed", { error: err?.message || String(err) })
      return "failed"
    }
  }
}

/** One pass for the track playing now. Returns the processed track ID, or null. */
export async function runOnce(cfg: DownloaderConfig, requirePlaying = true): Promise<{ ok: boolean; trackId: string | null; retry?: boolean }> {
  let track: CurrentTrack
  try {
    track = await getCurrentTrack(requirePlaying)
  } catch (err: any) {
    if (err instanceof TrackNotIdentified) {
      log.warn("Current Spotify track could not be identified reliably; nothing downloaded", { reason: err.message })
      return { ok: false, trackId: null }
    }
    throw err
  }
  log.info("Current Spotify track", { title: track.title, artists: track.artistString, id: track.id, playing: track.isPlaying })

  const stillCurrent = async () => {
    try {
      const now = await getCurrentTrack(false)
      return now.id === track.id && now.title === track.title
    } catch (err: any) {
      log.warn("Could not re-check the current track", { error: err?.message })
      return false
    }
  }
  try {
    const outcome = await processTrack(
      track,
      cfg,
      (q, ch) => searchYouTube(q, ch),
      (url, dest) => downloadWebm(url, dest, cfg.maxHeight),
      await localizedTitles(track.id),
      stillCurrent,
      sekaiFetcher(cfg),
    )
    log.info("Result", { status: outcome.status, apiRequests: youtube.stats.requests, cacheHits: youtube.stats.cacheHits, retries: youtube.stats.retries })
    // A search that failed says nothing about the track, so it is tried again later.
    const retry = outcome.status === "search_failed" || outcome.status === "quota_exceeded"
    return { ok: ["selected", "unchanged", "dry_run"].includes(outcome.status), trackId: track.id, retry }
  } catch (err) {
    if (err instanceof BackgroundNameError) {
      log.error("Cannot build a file name for this track", { title: track.title, error: err.message })
      return { ok: false, trackId: track.id }
    }
    throw err
  }
}

/**
 * Follows Spotify, processing each new track once. Returns a stop function.
 * Errors are logged and the loop continues.
 */
const RETRY_FAILED_SEARCH_MS = 5 * 60_000

export function startWatcher(intervalSeconds: number, opts: { requirePlaying?: boolean; dryRun?: boolean } = {}): () => void {
  const interval = Math.max(5, intervalSeconds) * 1000
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastId: string | null = null
  let retryAt: { id: string; at: number } | null = null
  let cfg: DownloaderConfig | null = null

  const tick = async () => {
    try {
      cfg ??= await loadConfig(opts.dryRun)
      // No pause while YouTube is blocked: Project SEKAI songs come from pjsk.moe, and a
      // normal song's blocked search is reported as quota_exceeded and retried later.
      const track = await getCurrentTrack(opts.requirePlaying ?? true)
      const waitingRetry = retryAt && retryAt.id === track.id && Date.now() < retryAt.at
      if (track.id !== lastId && !waitingRetry) {
        const result = await runOnce(cfg, opts.requirePlaying ?? true)
        if (result.retry && result.trackId) {
          // The search failed (not "no MV"): try this track again later, not on every tick.
          retryAt = { id: result.trackId, at: Date.now() + RETRY_FAILED_SEARCH_MS }
          log.info("Will retry this track's search later", { title: track.title, at: new Date(retryAt.at).toISOString() })
        } else {
          lastId = result.trackId ?? lastId
          retryAt = null
        }
      } else log.debug(waitingRetry ? "Waiting to retry the failed search" : "Still playing", { title: track.title })
    } catch (err: any) {
      if (err instanceof TrackNotIdentified) log.debug("No track", { reason: err.message })
      else if (err instanceof SpotifyConfigError || err instanceof SpotifyAuthError || err instanceof SpotifyApiError || err instanceof YouTubeError) {
        log.error(err.message)
      } else log.error("Unexpected downloader error; continuing", { error: err?.message || String(err) })
    }
    if (!stopped) timer = setTimeout(tick, interval)
  }
  log.info("Background downloader started", { everySeconds: interval / 1000 })
  void tick()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
