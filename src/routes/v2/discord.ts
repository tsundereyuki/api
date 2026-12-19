import { Elysia, redirect, t } from "elysia"
import { websocket } from "elysia/websocket"
import type { Redis } from "ioredis"
import type { RedisService } from "../../redis/service"
import { PRESENCE_CHANNEL } from "../../redis/service"
import type { DiscordUserPayload, DiscordProfile, ApiResponse } from "../../types/discord"

interface SSEClient {
  userId: string
  controller: ReadableStreamDefaultController
  heartbeat: ReturnType<typeof setInterval>
}

interface DiscordTargetPluginOptions {
  redis: RedisService
  prefix: string
  clients: Map<string, SSEClient>
  resolve: (params: Record<string, string>) => string | null
  paramName?: string
}

export interface BotTarget {
  alias: string
  id: string
}

export interface DiscordTargets {
  user1?: string
  user2?: string
  bots: BotTarget[]
}

const USER1_PREFIX = "/v2/discord/user/1"
const USER2_PREFIX = "/v2/discord/user/2"
const BOT_PREFIX = "/v2/bot"

const detail = (summary: string, description: string, tags = ["Discord"]) => ({
  detail: { summary, description, tags },
})

function createTargetPlugin({ redis, prefix, clients, resolve, paramName }: DiscordTargetPluginOptions) {
  const root = paramName ? `/:${paramName}` : "/"
  const sub = (path: string) => (paramName ? `/:${paramName}/${path}` : `/${path}`)

  function createSSEStream(request: Request, targetUserId: string): ReadableStream {
    return new ReadableStream({
      start: (controller) => {
        const sid = Math.random().toString(36).slice(2, 10)
        const heartbeat = setInterval(() => {
          try {
            controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"))
          } catch {
            clearInterval(heartbeat)
            clients.delete(sid)
          }
        }, 30000)

        clients.set(sid, { userId: targetUserId, controller, heartbeat })

        controller.enqueue(new TextEncoder().encode(": connected\n\n"))

        redis.getUser(targetUserId).then((user) => {
          if (user) {
            const event = `event: presence_update\ndata: ${JSON.stringify({ success: true, data: user })}\n\n`
            try {
              controller.enqueue(new TextEncoder().encode(event))
            } catch {
              /* client disconnected */
            }
          }
        })

        request.signal.addEventListener("abort", () => {
          clearInterval(heartbeat)
          clients.delete(sid)
        }, { once: true })
      },
    })
  }

  return new Elysia({ prefix })
    .get(
      root,
      detail("Get tracked target", "Returns cached data for the configured tracked target."),
      async ({ params }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) return { success: false, error: "Unknown tracked target" }
        const user = await redis.getUser(targetUserId)
        if (!user) return { success: false, error: "No cached data for tracked target" }
        return { success: true, data: user } satisfies ApiResponse<DiscordUserPayload>
      },
    )
    .get(
      sub("profile"),
      detail("Get tracked target profile", "Returns cached profile information (username, avatar, banner, accent color, badges, guild)."),
      async ({ params, set }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) {
          set.status = 404
          return { success: false, error: "Unknown tracked target" }
        }
        const profile = await redis.getProfile(targetUserId)
        if (!profile) {
          set.status = 404
          return { success: false, error: "No cached data for tracked target" }
        }
        return { success: true, data: profile } satisfies ApiResponse<DiscordProfile>
      },
    )
    .get(
      sub("presence"),
      detail("Get tracked target presence", "Returns cached presence data (status, activities, Spotify, devices)."),
      async ({ params, set }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) {
          set.status = 404
          return { success: false, error: "Unknown tracked target" }
        }
        const presence = await redis.getPresence(targetUserId)
        if (!presence) {
          set.status = 404
          return { success: false, error: "No cached data for tracked target" }
        }
        return { success: true, data: presence }
      },
    )
    .get(
      sub("status"),
      detail("Get tracked target status", "Returns a lightweight payload with only target ID and current status."),
      async ({ params, set }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) {
          set.status = 404
          return { success: false, error: "Unknown tracked target" }
        }
        const user = await redis.getUser(targetUserId)
        if (!user) {
          set.status = 404
          return { success: false, error: "No cached data for tracked target" }
        }
        return {
          success: true,
          data: { id: user.id, status: user.status },
        }
      },
    )
    .get(
      sub("badges"),
      detail("Get tracked target badges", "Returns the target's Discord badges (resolved names) and raw public_flags bitfield."),
      async ({ params, set }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) {
          set.status = 404
          return { success: false, error: "Unknown tracked target" }
        }
        const user = await redis.getUser(targetUserId)
        if (!user) {
          set.status = 404
          return { success: false, error: "No cached data for tracked target" }
        }
        return {
          success: true,
          data: {
            id: user.id,
            badges: user.badges,
            publicFlags: user.publicFlags,
          },
        }
      },
    )
    .get(
      sub("guild"),
      detail("Get tracked target guild info", "Returns the target's current guild context and primary guild (clan) tag."),
      async ({ params, set }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) {
          set.status = 404
          return { success: false, error: "Unknown tracked target" }
        }
        const user = await redis.getUser(targetUserId)
        if (!user) {
          set.status = 404
          return { success: false, error: "No cached data for tracked target" }
        }
        return {
          success: true,
          data: {
            id: user.id,
            guildId: user.guildId,
            guildName: user.guildName,
            primaryGuild: user.primaryGuild,
          },
        }
      },
    )
    .get(
      sub("live"),
      detail(
        "Live presence stream (SSE)",
        "Opens a Server-Sent Events connection that streams presence updates in real time. " +
          "Emits `presence_update` events when the target's presence changes. " +
          "Includes a heartbeat comment every 30 seconds.",
      ),
      ({ request, params }) => {
        const targetUserId = resolve(params)
        if (!targetUserId) {
          return new Response(JSON.stringify({ success: false, error: "Unknown tracked target" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          })
        }
        const stream = createSSEStream(request, targetUserId)
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          },
        })
      },
    )
}

function createRedirects(firstBotAlias?: string) {
  return new Elysia()
    .get("/v2/discord", () => redirect("/v2/discord/user/1", 308))
    .get("/v2/discord/*", ({ params }) => redirect(`/v2/discord/user/1/${params["*"]}`, 308))
    .get("/v2/nd/discord", () => redirect("/v2/discord/user/2", 308))
    .get("/v2/nd/discord/*", ({ params }) => redirect(`/v2/discord/user/2/${params["*"]}`, 308))
    .get("/v2/discord/bot", () => {
      if (!firstBotAlias) return { success: false, error: "No bots configured" }
      return redirect(`/v2/bot/${firstBotAlias}`, 308)
    })
    .get("/v2/bot", () => {
      if (!firstBotAlias) return { success: false, error: "No bots configured" }
      return redirect(`/v2/bot/${firstBotAlias}`, 308)
    })
}

export function createDiscordRoutes(redis: RedisService, subscriber: Redis, targets: DiscordTargets) {
  const clients = new Map<string, SSEClient>()
  const sockets = new Map<string, { userId: string; socket: { send(data: unknown): unknown; close(code?: number, reason?: string): void }; updated: boolean }>()
  const botIdByAlias = new Map(targets.bots.map((bot) => [bot.alias, bot.id]))
  const resolveTarget = (target = "user1") => {
    if (target === "user1") return targets.user1
    if (target === "user2") return targets.user2
    return botIdByAlias.get(target)
  }

  subscriber.subscribe(PRESENCE_CHANNEL, (err) => {
    if (err) console.error("[Discord streams] Redis subscribe error:", err)
    else console.log(`[Discord streams] Subscribed to ${PRESENCE_CHANNEL}`)
  })

  const onMessage = (channel: string, message: string) => {
    if (channel !== PRESENCE_CHANNEL) return

    let payload: DiscordUserPayload
    try {
      payload = JSON.parse(message)
      if (!payload || typeof payload.id !== "string") return
    } catch {
      return
    }

    const event = `event: presence_update\ndata: ${JSON.stringify({ success: true, data: payload })}\n\n`
    const encoded = new TextEncoder().encode(event)

    for (const [id, client] of clients) {
      if (client.userId !== payload.id) continue
      try {
        client.controller.enqueue(encoded)
      } catch {
        clearInterval(client.heartbeat)
        clients.delete(id)
      }
    }
    for (const [id, client] of sockets) {
      if (client.userId !== payload.id) continue
      client.updated = true
      try {
        client.socket.send({ success: true, data: payload })
      } catch {
        sockets.delete(id)
      }
    }
  }
  subscriber.on("message", onMessage)

  const app = new Elysia()
    .use(websocket())
    .ws("/ws/discord", {
      query: t.Object({ target: t.Optional(t.String({ description: "user1 (default), user2, or a configured bot alias" })) }),
      beforeHandle({ query, set }) {
        if (!resolveTarget(query.target)) {
          set.status = 404
          return { success: false, error: "Unknown or unconfigured tracked target" }
        }
      },
      async open(socket) {
        const client = { userId: resolveTarget(socket.query.target)!, socket, updated: false }
        sockets.set(socket.id, client)
        try {
          const user = await redis.getUser(client.userId)
          // A live event may have arrived while the cached snapshot was loading.
          if (sockets.get(socket.id) !== client || client.updated) return
          socket.send(user
            ? { success: true, data: user }
            : { success: false, error: "No cached data for tracked target" })
        } catch {
          if (sockets.get(socket.id) === client && !client.updated) {
            socket.send({ success: false, error: "Unable to load Discord status" })
          }
        }
      },
      close(socket) { sockets.delete(socket.id) },
      maxPayloadLength: 1024,
      backpressureLimit: 64 * 1024,
      closeOnBackpressureLimit: true,
      ...detail(
        "Discord profile and status (WebSocket)",
        "Sends { success: true, data } with the full cached Discord profile and presence on connection, " +
        "then pushes updates from Redis as profile or presence changes. Select ?target=user1 (default), user2, or a configured bot alias. " +
        "Includes online status, custom status, activities, Spotify activity, and device presence. No client messages are required.",
      ),
    })
    .onStop(async () => {
      subscriber.off("message", onMessage)
      await subscriber.unsubscribe(PRESENCE_CHANNEL)
      for (const client of clients.values()) {
        clearInterval(client.heartbeat)
        try { client.controller.close() } catch { /* already closed */ }
      }
      clients.clear()
      for (const client of sockets.values()) client.socket.close(1001, "Server shutting down")
      sockets.clear()
    })
  if (targets.user1) {
    app.use(createTargetPlugin({
      redis,
      prefix: USER1_PREFIX,
      clients,
      resolve: () => targets.user1!,
    }))
  }
  if (targets.user2) {
    app.use(createTargetPlugin({
      redis,
      prefix: USER2_PREFIX,
      clients,
      resolve: () => targets.user2!,
    }))
  }
  if (targets.bots.length > 0) {
    app.use(createTargetPlugin({
      redis,
      prefix: BOT_PREFIX,
      clients,
      resolve: ({ alias }) => botIdByAlias.get(alias) ?? null,
      paramName: "alias",
    }))
  }
  app.use(createRedirects(targets.bots[0]?.alias))
  return app
}
