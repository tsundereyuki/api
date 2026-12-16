/**
 * CLI for the background downloader.
 *
 *   bun run download-bg                  once, for the track playing now
 *   bun run download-bg --watch 15 -v    keep following Spotify
 *   bun run download-bg --dry-run        search only: no downloads, no background_use.json update
 *   bun run download-bg --allow-paused   also use a paused current track
 *
 * Uses the same .env as the API (Bun loads it automatically).
 */
import { createLogger } from "./lib/logger"
import { loadConfig, runOnce, startWatcher } from "./lib/bgdl"

const args = process.argv.slice(2)
if (args.includes("-h") || args.includes("--help")) {
  console.log("Usage: bun run download-bg [--watch SECONDS] [--dry-run] [--allow-paused] [-v]")
  process.exit(0)
}
if (args.includes("-v") || args.includes("--verbose")) process.env.VERBOSE_LOGGING = "true"
const dryRun = args.includes("--dry-run")
const requirePlaying = !args.includes("--allow-paused")
const watchAt = args.indexOf("--watch")
const watch = watchAt >= 0 ? Number(args[watchAt + 1]) : 0

const log = createLogger("Downloader")

// Redis holds the Spotify token when you logged in through /v2/spotify/login; connect when configured.
if (process.env.REDIS_URL) {
  const { validateEnv } = await import("./types/env")
  const { connectAll, disconnectAll } = await import("./redis/client")
  try {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 5000))
    await Promise.race([connectAll(validateEnv()), timeout])
  } catch (err: any) {
    log.warn("Redis is unavailable; using SPOTIFY_REFRESH_TOKEN from .env", { error: err?.message })
    // Drop the clients so token lookups fall back to .env instead of waiting on Redis.
    await disconnectAll().catch(() => {})
  }
}

if (watchAt >= 0) {
  if (!Number.isFinite(watch) || watch <= 0) {
    log.error("--watch needs a number of seconds")
    process.exit(2)
  }
  startWatcher(watch, { requirePlaying, dryRun })
} else {
  try {
    const cfg = await loadConfig(dryRun)
    const { ok } = await runOnce(cfg, requirePlaying)
    process.exit(ok ? 0 : 1)
  } catch (err: any) {
    log.error(err?.message || String(err))
    process.exit(2)
  }
}
