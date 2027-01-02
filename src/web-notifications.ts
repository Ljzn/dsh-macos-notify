/**
 * Host-side long-poll bridge for clickable Notification Center banners.
 *
 * A banner shown by `osascript display notification` belongs to Script Editor,
 * so clicking it can only activate that helper application. When a DSH page is
 * connected, the Host offers the banner to it instead: the page displays it
 * with the browser Notification API and navigates back to the emitting Session
 * from its own click handler. With no waiting page this channel declines the
 * banner and the caller keeps the AppleScript fallback.
 * @module dsh-macos-notify/web-notifications
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SoundName } from './settings.ts'

/** Path of the browser long-poll endpoint that carries clickable banners. */
export const NOTIFICATION_BRIDGE_PATH = '/__dsh-macos-notify/next'

/** One banner offered to a connected DSH page. */
export interface WebNotice {
  /** Monotonic id for diagnostics. */
  readonly id: number
  /** Banner title. */
  readonly title: string
  /** Banner body. */
  readonly message: string
  /** Sound the banner operation asks for. */
  readonly sound: SoundName
  /** Stable replacement key; same Session + type replaces the older banner. */
  readonly key: string
  /** Session to open when the banner is clicked; absent for a settings preview. */
  readonly sessionId?: string
}

/** WebServer face consumed here; structural so no extra peer dependency is needed. */
export interface WebRouteRegistrar {
  register(route: {
    kind: 'exact'
    path: string
    auth: 'required'
    handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
  }): () => void
}

/** A pending page request for the next banner. */
type Wake = (notice: WebNotice | null) => void

/** How long one long-poll request waits before answering with no event. */
const WAIT_MS = 25_000
/** How recently a page must have polled for a banner to queue for it. */
const ACTIVE_MS = 60_000
/** Upper bound on banners held while a connected page is between polls. */
const MAX_QUEUED = 256

/**
 * Holds page requests waiting for the next banner. At most one waiting page
 * receives any banner; a page that is gone simply has no waiter.
 */
export class WebNotificationChannel {
  private readonly waiting = new Set<Wake>()
  private readonly queue: WebNotice[] = []
  private lastSeen = 0
  private disposed = false

  /**
   * Register the long-poll route. The returned disposer removes the route,
   * releases waiting requests, and permanently closes this channel.
   * @param server - the Host WebServer.
   * @returns the route cleanup.
   */
  register(server: WebRouteRegistrar): () => void {
    const unregister = server.register({
      kind: 'exact',
      path: NOTIFICATION_BRIDGE_PATH,
      auth: 'required',
      handler: (request, response) => { this.handle(request, response) },
    })
    return () => {
      unregister()
      this.dispose()
    }
  }

  /**
   * Hand one banner to the first page currently waiting for it, or queue it
   * briefly when a recently active page is between polls.
   * @param notice - banner to show in the page.
   * @returns true when the banner was delivered or queued for an active page;
   * false when no page is connected and the AppleScript fallback should run.
   */
  deliver(notice: WebNotice): boolean {
    if (this.disposed) return false
    for (const wake of this.waiting) {
      this.waiting.delete(wake)
      wake(notice)
      return true
    }
    if (this.lastSeen !== 0 && Date.now() - this.lastSeen <= ACTIVE_MS) {
      const duplicate = this.queue.findIndex(item => item.key === notice.key)
      if (duplicate !== -1) this.queue.splice(duplicate, 1)
      this.queue.push(notice)
      if (this.queue.length > MAX_QUEUED) this.queue.shift()
      return true
    }
    return false
  }

  /** End every waiting request and refuse further delivery. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    for (const wake of [...this.waiting]) {
      this.waiting.delete(wake)
      wake(null)
    }
  }

  /**
   * Answer one long-poll request: immediately when a banner is already being
   * delivered, otherwise after at most {@link WAIT_MS} with a null event.
   * @param request - incoming HTTP request.
   * @param response - response owned by this handler.
   */
  private handle(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET', 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: 'method not allowed' }))
      return
    }
    if (this.disposed) {
      response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ error: 'notification bridge unavailable' }))
      return
    }
    this.lastSeen = Date.now()
    const queued = this.queue.shift()
    if (queued !== undefined) {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ event: queued }))
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const wake: Wake = (notice) => { settle(notice) }
    const settle = (notice: WebNotice | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      this.waiting.delete(wake)
      if (response.writableEnded || response.destroyed) return
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ event: notice }))
    }
    this.waiting.add(wake)
    timer = setTimeout(() => { settle(null) }, WAIT_MS)
    response.on('close', () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      this.waiting.delete(wake)
    })
  }
}
