/**
 * Background downloader: finds the current Spotify track's background video, downloads it
 * as WebM, and selects it in background_use.json.
 *
 *   Normal songs:   data/{song} - {artists}.webm
 *   Project SEKAI:  data/pjsk/2dmv/… first, then data/pjsk/3dmv/… when an official 3DMV exists
 */
import { readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { BackgroundNameError, PJSK_MV_TYPES, backgroundPath, getBackgroundDataDir, getBackgroundUseFile, type PjskMvType } from "../backgrounds"
import { createLogger } from "../logger"
import { SpotifyApiError, SpotifyAuthError, SpotifyConfigError } from "../spotify"
import { downloadWebm } from "./download"
import { cleanTitle, detectPjsk, normalizeForMatch, selectNormalMv, selectPjskMv, titleCandidates, videoUrl, type Choice, type Video } from "./match"
import { buildSelection, writeSelection, type Selection } from "./selection"
import { TrackNotIdentified, getCurrentTrack, localizedTitles, type CurrentTrack } from "./spotify"
import { YouTubeError, loadOfficialChannels, searchYouTube } from "./youtube"

const log = createLogger("Downloader")

export type SearchFn = (query: string, channelId: string | null) => Promise<Video[]>
export type DownloadFn = (url: string, dest: string) => Promise<string>

export interface DownloaderConfig {
  dataDir: string
  useFile: string
  preferredMv: PjskMvType
  maxHeight: number
  officialChannels: string[]
  titleAliases: Record<string, string[]>
  dryRun: boolean
}

export interface Outcome {
  status: "selected" | "unchanged" | "no_video" | "track_changed" | "dry_run"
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
  const channelsFile = resolve(process.env.PJSK_OFFICIAL_CHANNELS_FILE || join("config", "official_channels.json"))
  return {
    dataDir: getBackgroundDataDir(),
    useFile: getBackgroundUseFile(),
    preferredMv: preferred as PjskMvType,
    maxHeight,
    officialChannels: await loadOfficialChannels(channelsFile, !dryRun || Boolean(process.env.YOUTUBE_API_KEY)),
    titleAliases,
    dryRun,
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

async function searchAll(search: SearchFn, query: string, channels: (string | null)[]): Promise<Video[]> {
  const results: Video[] = []
  const seen = new Set<string>()
  for (const ch of channels) {
    let batch: Video[] = []
    try {
      batch = await search(query, ch)
    } catch (err: any) {
      log.error("YouTube search failed", { error: err?.message })
      continue
    }
    for (const v of batch) if (!seen.has(v.id)) {
      seen.add(v.id)
      results.push(v)
    }
  }
  return results
}

async function find(search: SearchFn, queries: string[], channels: (string | null)[], pick: (r: Video[]) => Choice): Promise<Choice> {
  let last: Choice = { video: null, reason: "no search was made" }
  for (const q of queries) {
    last = pick(await searchAll(search, q, channels))
    if (last.video) return last
    log.info("No suitable result", { q, reason: last.reason })
  }
  return last
}

const note = (message: string, v: Video) => log.debug(message, { title: v.title, id: v.id, channel: v.channelTitle })

export async function processTrack(
  track: CurrentTrack,
  cfg: DownloaderConfig,
  search: SearchFn,
  download: DownloadFn,
  localized: string[] = [],
  stillCurrent: () => Promise<boolean> = async () => true,
): Promise<Outcome> {
  const song = track.title
  const artistString = track.artistString
  const aliases = dedupeTerms([...localized, ...(cfg.titleAliases[song] ?? []), ...(cfg.titleAliases[cleanTitle(song)] ?? [])])
  const candidates = titleCandidates(song, aliases)
  const altTitles = aliases.filter((a) => normalizeForMatch(cleanTitle(a)) !== normalizeForMatch(cleanTitle(song)))
  const pjsk = detectPjsk(song, track.artists)
  const downloaded: string[] = []
  log.info("Matching titles", { candidates })

  const fetchVideo = async (dest: string, choice: Choice, label: string) => {
    log.info(`Selected ${label}`, { title: choice.video!.title, url: videoUrl(choice.video!), reason: choice.reason })
    if (cfg.dryRun) return
    try {
      downloaded.push(await download(videoUrl(choice.video!), dest))
    } catch (err: any) {
      log.error(`Download of ${label} failed`, { error: err?.message })
    }
  }
  const pathFor = (mv: PjskMvType | null) => backgroundPath(song, artistString, mv, cfg.dataDir)
  let selection: Selection
  let dest: string

  if (pjsk.isPjsk) {
    log.info("Project SEKAI song detected", { units: pjsk.units, characters: pjsk.characters })
    const channels = [...cfg.officialChannels].sort()
    if (channels.length === 0) log.error("No official Project SEKAI channels configured; refusing to download unverified MVs")
    const base = cleanTitle(song)
    for (const mv of PJSK_MV_TYPES) {
      // 2DMV first, then 3DMV.
      const target = pathFor(mv)
      if (await isCompleteFile(target)) {
        log.info(`${mv.toUpperCase()} already downloaded`, { file: target.split("/").pop() })
        continue
      }
      if (channels.length === 0) continue
      const label = mv.toUpperCase()
      const queries = [buildQuery(base, track.artists, pjsk.units, pjsk.characters, label)]
      for (const alt of altTitles.slice(0, 1)) queries.push(buildQuery(cleanTitle(alt), [], pjsk.units, [], label))
      const choice = await find(search, queries, channels, (r) => selectPjskMv(r, mv, candidates, channels, note))
      if (choice.video) await fetchVideo(target, choice, label)
      else log.warn(`No ${label} found`, { song, reason: choice.reason })
    }
    const order = [cfg.preferredMv, ...PJSK_MV_TYPES.filter((m) => m !== cfg.preferredMv)]
    let chosen: PjskMvType | null = null
    for (const mv of order) if (await isCompleteFile(pathFor(mv))) {
      chosen = mv
      break
    }
    if (!chosen) {
      log.warn("No Project SEKAI MV is available; background_use.json is left unchanged", { song })
      return { status: cfg.dryRun ? "dry_run" : "no_video", selection: null, downloaded }
    }
    dest = pathFor(chosen)
    selection = buildSelection(song, artistString, chosen)
  } else {
    dest = pathFor(null)
    if (await isCompleteFile(dest)) log.info("Background already downloaded", { file: dest.split("/").pop() })
    else {
      const queries = [buildQuery(cleanTitle(song), track.artists, [], [], "official music video")]
      for (const alt of altTitles.slice(0, 1)) queries.push(buildQuery(cleanTitle(alt), track.artists, [], [], "MV"))
      const choice = await find(search, queries, [null], (r) => selectNormalMv(r, candidates, track.artists, note))
      if (choice.video) await fetchVideo(dest, choice, "music video")
      else log.warn("No music video found", { song, reason: choice.reason })
    }
    if (!(await isCompleteFile(dest))) {
      if (!cfg.dryRun) log.warn("No background is available; background_use.json is left unchanged", { song })
      return { status: cfg.dryRun ? "dry_run" : "no_video", selection: null, downloaded }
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
  const changed = await writeSelection(cfg.useFile, selection)
  return { status: changed ? "selected" : "unchanged", selection, downloaded }
}

/** One pass for the track playing now. Returns the processed track ID, or null. */
export async function runOnce(cfg: DownloaderConfig, requirePlaying = true): Promise<{ ok: boolean; trackId: string | null }> {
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
    )
    log.info("Result", { status: outcome.status })
    return { ok: ["selected", "unchanged", "dry_run"].includes(outcome.status), trackId: track.id }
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
export function startWatcher(intervalSeconds: number, opts: { requirePlaying?: boolean; dryRun?: boolean } = {}): () => void {
  const interval = Math.max(5, intervalSeconds) * 1000
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastId: string | null = null
  let cfg: DownloaderConfig | null = null

  const tick = async () => {
    try {
      cfg ??= await loadConfig(opts.dryRun)
      const track = await getCurrentTrack(opts.requirePlaying ?? true)
      if (track.id !== lastId) lastId = (await runOnce(cfg, opts.requirePlaying ?? true)).trackId ?? lastId
      else log.debug("Still playing", { title: track.title })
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
