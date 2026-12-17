/**
 * Project SEKAI song database from pjsk.moe (MoeSekai), used to identify a Spotify track
 * before its MV is searched on the official YouTube channels.
 *
 *   metadata.pjsk.moe/jp/master/musics.json   Japanese titles, lyricist/composer/arranger
 *   metadata.pjsk.moe/en/master/musics.json   English (global server) titles
 *   moe.exmeaning.com/data/music_alias/…      community aliases ("roki" for ロキ)
 *
 * metadata.exmeaning.com is the backup mirror. The song must match one of the track's titles
 * exactly (Japanese or English title first; aliases only when no title matches), and an
 * ambiguous match (two songs, no credited creator to tell them apart) is refused. The game's
 * Japanese and English titles then become the YouTube search terms, which is far more reliable
 * than Spotify's title ("Hated by Life Itself" → 命に嫌われている。).
 */
import { createLogger } from "../logger"
import { cleanTitle, normalizeForMatch, stripVersion } from "./match"

const log = createLogger("PjskMoe")

export const DEFAULT_METADATA_URLS = ["https://metadata.pjsk.moe", "https://metadata.exmeaning.com"]
export const DEFAULT_ALIAS_URL = "https://moe.exmeaning.com/data/music_alias/music_aliases.json"
const USER_AGENT = "personal-api-background-downloader (+https://github.com/tsundereyuki/api)"
const DB_TTL_MS = 6 * 3600_000
/** Aliases shorter than this (after normalizing) are too vague to identify a song. */
const MIN_ALIAS_LENGTH = 3

export class PjskDbError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PjskDbError"
  }
}

export interface PjskMusic {
  id: number
  title: string
  lyricist?: string
  composer?: string
  arranger?: string
}

export interface PjskDb {
  musics: PjskMusic[]
  /** English (global server) title by music ID, when it has one. */
  english: Map<number, string>
  /** Community aliases by music ID. */
  aliases: Map<number, string[]>
}

/** A Project SEKAI song identified in the database. */
export interface PjskSong {
  id: number
  /** Japanese title, as in the game. */
  title: string
  /** English title on the global server, or null. */
  titleEn: string | null
  reason: string
}

export type FetchFn = (url: string) => Promise<Response>

export interface PjskDbOptions {
  /** Metadata mirrors, tried in order. */
  metadataUrls?: string[]
  /** Alias list URL; "" turns aliases off. */
  aliasUrl?: string
  fetch?: FetchFn
}

const trimSlash = (s: string) => s.replace(/\/+$/, "")

export function pjskDbOptionsFromEnv(): PjskDbOptions {
  const urls = (process.env.PJSK_METADATA_URLS || "").split(",").map((u) => u.trim()).filter(Boolean)
  return {
    metadataUrls: urls.length ? urls : DEFAULT_METADATA_URLS,
    aliasUrl: process.env.PJSK_ALIAS_URL ?? DEFAULT_ALIAS_URL,
  }
}

// ---------------------------------------------------------------------------------------------
// Matching (pure)

const titleForms = (t: string) => [...new Set([cleanTitle(t), stripVersion(cleanTitle(t))].map(normalizeForMatch).filter(Boolean))]

/** Credited creators (lyricist, composer, arranger) of a music, normalized. */
function creators(m: PjskMusic): string[] {
  return [m.lyricist, m.composer, m.arranger]
    .flatMap((c) => (c ?? "").split(/\s*(?:[、,／/&＆・]|\band\b)\s*/u))
    .map(normalizeForMatch)
    .filter((c) => c && c !== "-")
}

function pick(hits: PjskMusic[], artists: string[], how: string): { music: PjskMusic | null; reason: string } | null {
  if (hits.length === 0) return null
  if (hits.length === 1) return { music: hits[0]!, reason: `${how} (music ${hits[0]!.id})` }
  const credited = artists.map(normalizeForMatch)
  const byCreator = hits.filter((m) => creators(m).some((c) => credited.includes(c)))
  if (byCreator.length === 1) return { music: byCreator[0]!, reason: `${how} and creator (music ${byCreator[0]!.id})` }
  return { music: null, reason: `ambiguous ${how}: music ${hits.map((m) => m.id).join(", ")}` }
}

/**
 * The song whose Japanese or English title equals one of the candidates (normalized, as from
 * titleCandidates); when no title matches, one whose alias does. Several matches are narrowed
 * by the credited artists; if that does not leave exactly one, nothing is returned.
 */
export function matchSong(db: PjskDb, candidates: string[], artists: string[]): PjskSong | { reason: string } {
  const wanted = new Set(candidates)
  const has = (t: string | undefined) => Boolean(t) && titleForms(t!).some((f) => wanted.has(f))
  const byTitle = pick(db.musics.filter((m) => has(m.title) || has(db.english.get(m.id))), artists, "title match")
  const result =
    byTitle ??
    pick(
      db.musics.filter((m) =>
        (db.aliases.get(m.id) ?? []).some((a) => {
          const n = normalizeForMatch(a)
          return n.replace(/ /g, "").length >= MIN_ALIAS_LENGTH && wanted.has(n)
        }),
      ),
      artists,
      "alias match",
    )
  if (!result) return { reason: "no Project SEKAI song has this title" }
  if (!result.music) return { reason: result.reason }
  const m = result.music
  return { id: m.id, title: m.title, titleEn: db.english.get(m.id) ?? null, reason: result.reason }
}

// ---------------------------------------------------------------------------------------------
// Network

export class PjskDbClient {
  private db: { value: PjskDb; at: number } | null = null
  private loading: Promise<PjskDb> | null = null
  private readonly metadataUrls: string[]
  private readonly aliasUrl: string
  private readonly fetchFn: FetchFn

  constructor(opts: PjskDbOptions = {}) {
    this.metadataUrls = (opts.metadataUrls?.length ? opts.metadataUrls : DEFAULT_METADATA_URLS).map(trimSlash)
    this.aliasUrl = opts.aliasUrl ?? DEFAULT_ALIAS_URL
    this.fetchFn = opts.fetch ?? ((url) => fetch(url, { headers: { "User-Agent": USER_AGENT } }))
  }

  private async json<T>(url: string): Promise<T> {
    let res: Response
    try {
      res = await this.fetchFn(url)
    } catch (err: any) {
      throw new PjskDbError(`request failed for ${url}: ${err?.message || err}`)
    }
    if (!res.ok) throw new PjskDbError(`HTTP ${res.status} for ${url}`)
    try {
      return (await res.json()) as T
    } catch {
      throw new PjskDbError(`invalid JSON from ${url}`)
    }
  }

  /** A master-data file from the first mirror that answers. */
  private async master<T>(region: string, file: string): Promise<T> {
    let last: unknown
    for (const base of this.metadataUrls) {
      try {
        const data = await this.json<T>(`${base}/${region}/master/${file}`)
        if (!Array.isArray(data)) throw new PjskDbError(`${base}/${region}/master/${file} is not a list`)
        return data
      } catch (err: any) {
        last = err
        log.warn("pjsk.moe metadata mirror failed", { base, file: `${region}/${file}`, error: err?.message })
      }
    }
    throw last instanceof Error ? last : new PjskDbError(String(last))
  }

  /** The song list, cached for six hours; concurrent callers share one load. */
  async load(): Promise<PjskDb> {
    if (this.db && Date.now() - this.db.at < DB_TTL_MS) return this.db.value
    this.loading ??= (async () => {
      const musics = await this.master<PjskMusic[]>("jp", "musics.json")
      const english = new Map<number, string>()
      const aliases = new Map<number, string[]>()
      // English titles and aliases are extras: the Japanese list alone still works.
      const [en, alias] = await Promise.all([
        this.master<PjskMusic[]>("en", "musics.json").catch(() => [] as PjskMusic[]),
        this.aliasUrl
          ? this.json<{ musics?: { music_id: number; aliases?: string[] }[] }>(this.aliasUrl).catch((err) => {
              log.debug("No alias list", { error: err?.message })
              return { musics: [] }
            })
          : { musics: [] },
      ])
      for (const m of en) if (typeof m?.title === "string" && m.title.trim()) english.set(m.id, m.title)
      for (const a of alias.musics ?? []) {
        if (typeof a?.music_id === "number" && Array.isArray(a.aliases)) aliases.set(a.music_id, a.aliases.filter((x): x is string => typeof x === "string"))
      }
      const value = { musics, english, aliases }
      this.db = { value, at: Date.now() }
      log.info("Loaded the pjsk.moe song list", { songs: musics.length, english: english.size, aliases: aliases.size })
      return value
    })().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  /** Identifies a song, or returns null with the reason logged. Throws PjskDbError when pjsk.moe cannot be reached. */
  async lookup(candidates: string[], artists: string[]): Promise<PjskSong | null> {
    const r = matchSong(await this.load(), candidates, artists)
    if (!("id" in r)) {
      log.info("Not found in the pjsk.moe song list", { reason: r.reason, candidates })
      return null
    }
    log.info("pjsk.moe song", { id: r.id, title: r.title, titleEn: r.titleEn, reason: r.reason })
    return r
  }
}
