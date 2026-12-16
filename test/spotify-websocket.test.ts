import { describe, expect, it } from "bun:test"
import { Elysia } from "elysia"
import { createSpotifyWebSocketRoute } from "../src/routes/v2/spotify"
import { SpotifyAuthError } from "../src/lib/spotify"
import { SpotifyStatusStream, type SpotifyStatusMessage } from "../src/lib/spotify-status-stream"
import type { SpotifyCurrentlyPlaying } from "../src/types/spotify"

const idle: SpotifyCurrentlyPlaying = {
  isPlaying: false, track: null, progressMs: null, device: null,
  startedAt: null, endsAt: null, contextType: null, contextUrl: null,
}
const snapshot: SpotifyStatusMessage = { success: true, data: idle }
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("Spotify status stream", () => {
  it("shares an in-flight poll and cached snapshots, then stops after the last disconnect", async () => {
    let calls = 0
    let resolve!: (message: SpotifyStatusMessage) => void
    const stream = new SpotifyStatusStream(() => {
      calls++
      return new Promise((done) => { resolve = done })
    }, 20)
    const first: SpotifyStatusMessage[] = []
    const second: SpotifyStatusMessage[] = []
    try {
      stream.connect({ id: "one", send: (message) => first.push(message) })
      stream.connect({ id: "two", send: (message) => second.push(message) })
      await delay(45)
      expect(calls).toBe(1)
      stream.disconnect("one")
      resolve(snapshot)
      await delay(0)
      expect(first).toEqual([])
      expect(second).toEqual([snapshot])

      stream.connect({ id: "three", send: (message) => first.push(message) })
      expect(first).toEqual([snapshot])
      expect(calls).toBe(1)
      stream.disconnect("two")
      stream.disconnect("three")
      await delay(45)
      expect(calls).toBe(1)

      // A new session must read fresh data instead of replaying a stale snapshot.
      stream.connect({ id: "four", send: (message) => first.push(message) })
      expect(calls).toBe(2)
      expect(first).toEqual([snapshot])
      stream.disconnect("four")
      resolve(snapshot)
      await delay(45)
      expect(calls).toBe(2)
    } finally {
      stream.stop()
    }
  })

  it("isolates a failed socket so healthy listeners still receive updates", async () => {
    const received: SpotifyStatusMessage[] = []
    const stream = new SpotifyStatusStream(async () => snapshot, 20)
    try {
      stream.connect({ id: "broken", send() { throw new Error("closed") } })
      stream.connect({ id: "healthy", send: (message) => received.push(message) })
      await delay(5)
      expect(received).toEqual([snapshot])
    } finally {
      stream.stop()
    }
  })
})

describe("Spotify WebSocket endpoint", () => {
  it("upgrades real connections, broadcasts playback changes and recovers after auth errors", async () => {
    let calls = 0
    const app = new Elysia().use(createSpotifyWebSocketRoute(async () => {
      calls++
      if (calls === 1) throw new SpotifyAuthError()
      return { ...idle, isPlaying: calls === 2, progressMs: calls === 2 ? 1000 : null }
    }, 30)).listen({ port: 0, hostname: "127.0.0.1" })
    const socket = new WebSocket(`ws://127.0.0.1:${app.server!.port}/ws/spotify`)
    try {
      const messages = await new Promise<SpotifyStatusMessage[]>((resolve, reject) => {
        const received: SpotifyStatusMessage[] = []
        const timeout = setTimeout(() => reject(new Error("No WebSocket updates")), 2000)
        socket.onmessage = (event) => {
          received.push(JSON.parse(String(event.data)))
          if (received.length === 3) {
            clearTimeout(timeout)
            resolve(received)
          }
        }
        socket.onerror = () => {
          clearTimeout(timeout)
          reject(new Error("WebSocket connection failed"))
        }
      })
      expect(messages[0]).toMatchObject({ success: false, loginUrl: "/v2/spotify/login" })
      expect(messages[1]).toEqual({ success: true, data: { ...idle, isPlaying: true, progressMs: 1000, backgroundsVersion: expect.any(String) } })
      expect(messages[2]).toEqual({ success: true, data: { ...idle, backgroundsVersion: expect.any(String) } })
      const closed = new Promise<void>((resolve) => { socket.onclose = () => resolve() })
      socket.close()
      await closed
      const callsAfterClose = calls
      await delay(80)
      expect(calls).toBe(callsAfterClose)
    } finally {
      socket.close()
      await app.stop(true)
    }
  })
})
