import type { SpotifyCurrentlyPlaying } from "../types/spotify"

export type SpotifyStatusMessage =
  | { success: true; data: SpotifyCurrentlyPlaying }
  | { success: false; error: string; loginUrl?: string }

export interface StatusSocket {
  id: string
  send(message: SpotifyStatusMessage): unknown
}

// One non-overlapping poll per server, regardless of the number of listeners.
export class SpotifyStatusStream {
  private clients = new Map<string, StatusSocket>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private polling = false
  private latest: SpotifyStatusMessage | undefined

  constructor(
    private readonly readStatus: () => Promise<SpotifyStatusMessage>,
    private readonly intervalMs = 3000,
  ) {}

  connect(socket: StatusSocket): void {
    this.clients.set(socket.id, socket)
    if (this.latest) this.send(socket, this.latest)
    if (!this.timer && !this.polling) void this.poll()
  }

  disconnect(id: string): void {
    this.clients.delete(id)
    if (!this.clients.size) {
      clearTimeout(this.timer)
      this.timer = undefined
      this.latest = undefined
    }
  }

  stop(): void {
    this.clients.clear()
    clearTimeout(this.timer)
    this.timer = undefined
    this.latest = undefined
  }

  private send(socket: StatusSocket, message: SpotifyStatusMessage): void {
    try {
      socket.send(message)
    } catch {
      this.disconnect(socket.id)
    }
  }

  private async poll(): Promise<void> {
    this.polling = true
    try {
      const message = await this.readStatus()
      if (this.clients.size) {
        this.latest = message
        for (const socket of this.clients.values()) this.send(socket, message)
      }
    } finally {
      this.polling = false
      if (this.clients.size) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          void this.poll()
        }, this.intervalMs)
      }
    }
  }
}
