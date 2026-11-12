import { describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { Elysia } from "elysia"
import type { Redis } from "ioredis"
import { createDiscordRoutes } from "../src/routes/v2/discord"
import { PRESENCE_CHANNEL, type RedisService } from "../src/redis/service"
import type { DiscordUserPayload } from "../src/types/discord"

const user = (id: string, status: DiscordUserPayload["status"] = "online"): DiscordUserPayload => ({
  id, status, username: `user-${id}`, displayName: "Test", globalName: null,
  avatar: null, banner: null, accentColor: null, badges: [], premiumType: null,
  premiumBadge: null, boostBadge: null, boostedSince: null, customStatus: "Working",
  spotify: null, activities: [], mobile: false, desktop: true, web: false,
  guildId: null, guildName: null, primaryGuild: null, publicFlags: 0,
  createdAt: null, updatedAt: 1,
})

function setup(getUser: (id: string) => Promise<DiscordUserPayload | null> = async (id) => user(id)) {
  const subscriber = Object.assign(new EventEmitter(), {
    subscribe(_channel: string, callback: (err: null) => void) { callback(null) },
    async unsubscribe() {},
  })
  const app = new Elysia().use(createDiscordRoutes(
    { getUser } as RedisService,
    subscriber as unknown as Redis,
    { user1: "one", user2: "two", bots: [{ alias: "helper", id: "bot" }] },
  )).listen({ port: 0, hostname: "127.0.0.1" })
  return { app, subscriber, origin: `http://127.0.0.1:${app.server!.port}` }
}

function connect(origin: string, query = "") {
  const socket = new WebSocket(`${origin.replace("http:", "ws:")}/ws/discord${query}`)
  const messages: any[] = []
  socket.onmessage = (event) => messages.push(JSON.parse(String(event.data)))
  return {
    socket,
    async next() {
      const deadline = Date.now() + 2000
      while (!messages.length) {
        if (Date.now() > deadline) throw new Error("No Discord WebSocket message")
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      return messages.shift()
    },
  }
}

describe("Discord WebSocket", () => {
  it("sends profile snapshots, filters live updates by target, and cleans up on shutdown", async () => {
    const { app, subscriber, origin } = setup()
    const first = connect(origin)
    const second = connect(origin, "?target=user2")
    const bot = connect(origin, "?target=helper")
    try {
      expect(await first.next()).toEqual({ success: true, data: user("one") })
      expect(await second.next()).toEqual({ success: true, data: user("two") })
      expect(await bot.next()).toEqual({ success: true, data: user("bot") })
      subscriber.emit("message", PRESENCE_CHANNEL, "invalid JSON")
      subscriber.emit("message", PRESENCE_CHANNEL, "null")
      subscriber.emit("message", "other-channel", JSON.stringify(user("one", "idle")))
      subscriber.emit("message", PRESENCE_CHANNEL, JSON.stringify(user("two", "dnd")))
      subscriber.emit("message", PRESENCE_CHANNEL, JSON.stringify(user("one", "offline")))
      subscriber.emit("message", PRESENCE_CHANNEL, JSON.stringify({ ...user("bot"), username: "Renamed bot" }))
      expect((await first.next()).data.status).toBe("offline")
      expect((await second.next()).data.status).toBe("dnd")
      expect((await bot.next()).data.username).toBe("Renamed bot")
    } finally {
      first.socket.close()
      second.socket.close()
      bot.socket.close()
      await app.stop(true)
    }
    expect(subscriber.listenerCount("message")).toBe(0)
  })

  it("rejects unknown targets before upgrading", async () => {
    const { app, origin } = setup()
    try {
      const response = await fetch(`${origin}/ws/discord?target=unknown`, {
        headers: {
          connection: "Upgrade", upgrade: "websocket",
          "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ success: false })
    } finally {
      await app.stop(true)
    }
  })

  it("keeps listening after a missing cache or a Redis read error", async () => {
    for (const fails of [false, true]) {
      const { app, subscriber, origin } = setup(async () => {
        if (fails) throw new Error("Redis unavailable")
        return null
      })
      const client = connect(origin)
      try {
        expect(await client.next()).toMatchObject({ success: false })
        subscriber.emit("message", PRESENCE_CHANNEL, JSON.stringify(user("one")))
        expect(await client.next()).toEqual({ success: true, data: user("one") })
      } finally {
        client.socket.close()
        await app.stop(true)
      }
    }
  })

  it("does not overwrite live events with a stale initial snapshot", async () => {
    let resolve!: (payload: DiscordUserPayload) => void
    let reading!: () => void
    const started = new Promise<void>((done) => { reading = done })
    const { app, subscriber, origin } = setup(() => {
      reading()
      return new Promise((done) => { resolve = done })
    })
    const client = connect(origin)
    try {
      await started
      subscriber.emit("message", PRESENCE_CHANNEL, JSON.stringify(user("one", "dnd")))
      resolve(user("one", "offline"))
      expect((await client.next()).data.status).toBe("dnd")
      subscriber.emit("message", PRESENCE_CHANNEL, JSON.stringify(user("one", "idle")))
      expect((await client.next()).data.status).toBe("idle")
    } finally {
      client.socket.close()
      await app.stop(true)
    }
  })
})
