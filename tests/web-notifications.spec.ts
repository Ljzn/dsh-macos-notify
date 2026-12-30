/**
 * Coverage for clickable web banners: a browser notification opens its
 * emitting Session, and the Host long-poll endpoint carries a banner to one
 * waiting page without duplicating it.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import {
  presentWebNotice, type NotificationApi,
} from '../src/client/click-to-open.ts'
import {
  NOTIFICATION_BRIDGE_PATH, WebNotificationChannel, type WebNotice,
} from '../src/web-notifications.ts'

/** Build a fake browser Notification constructor that records instances. */
function fakeNotificationApi() {
  const instances: Array<{
    title: string
    options: NotificationOptions | undefined
    onclick: (() => void) | null
    listeners: Array<() => void>
    close: ReturnType<typeof vi.fn>
    dispatchClick: () => void
  }> = []
  class FakeNotification {
    permission: NotificationPermission = 'granted'
    title: string
    options: NotificationOptions | undefined
    onclick: (() => void) | null = null
    listeners: Array<() => void> = []
    close = vi.fn()
    constructor(title: string, options?: NotificationOptions) {
      instances.push(this)
      this.title = title
      this.options = options
    }
    requestPermission(): Promise<NotificationPermission> {
      return Promise.resolve('granted')
    }
    addEventListener(type: string, listener: () => void): void {
      if (type === 'click') this.listeners.push(listener)
    }
    dispatchClick(): void {
      for (const listener of this.listeners) listener()
    }
  }
  return { api: FakeNotification as unknown as NotificationApi, instances }
}

function notice(overrides: Partial<WebNotice> = {}): WebNotice {
  return { id: 1, title: 'Task completed', message: 'Done', sound: 'Glass', sessionId: 's-1', ...overrides }
}

describe('macos-notify browser notification clicks', () => {
  it('opens the emitting Session from the banner click and closes the banner', () => {
    const { api, instances } = fakeNotificationApi()
    const openSession = vi.fn()
    const focus = vi.fn()

    const created = presentWebNotice(api, notice(), openSession, focus)
    const shown = instances[0]!
    expect(created).toBe(shown)
    expect(shown.title).toBe('Task completed')
    expect(shown.options).toMatchObject({ body: 'Done', silent: true, requireInteraction: true })
    expect(shown.options).not.toHaveProperty('tag')

    // Electron dispatch reaches addEventListener listeners; onclick alone is not enough.
    shown.dispatchClick()
    expect(openSession).toHaveBeenCalledWith('s-1')
    expect(focus).toHaveBeenCalledOnce()
    expect(shown.close).toHaveBeenCalledOnce()
  })

  it('runs a click once even when both the property and listener are dispatched', () => {
    const { api, instances } = fakeNotificationApi()
    const openSession = vi.fn()
    const focus = vi.fn()
    presentWebNotice(api, notice(), openSession, focus)
    const shown = instances[0]!

    shown.onclick?.()
    shown.dispatchClick()
    expect(openSession).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
    expect(shown.close).toHaveBeenCalledOnce()
  })

  it('lets the OS play the default sound and stays silent for a named sound', () => {
    const { api, instances } = fakeNotificationApi()
    presentWebNotice(api, notice({ sound: 'default' }), vi.fn(), vi.fn())
    presentWebNotice(api, notice({ id: 2, sound: 'none' }), vi.fn(), vi.fn())
    expect(instances[0]!.options?.silent).toBe(false)
    expect(instances[1]!.options?.silent).toBe(true)
  })

  it('focuses without navigating for a settings preview with no Session', () => {
    const { api, instances } = fakeNotificationApi()
    const openSession = vi.fn()
    const focus = vi.fn()
    presentWebNotice(api, { id: 1, title: 'Task completed', message: 'Done', sound: 'Glass' }, openSession, focus)

    instances[0]!.dispatchClick()
    expect(openSession).not.toHaveBeenCalled()
    expect(focus).toHaveBeenCalledOnce()
    expect(instances[0]!.close).toHaveBeenCalledOnce()
  })
})

describe('macos-notify web banner long-poll channel', () => {
  it('delivers a banner to one waiting page and declines with no page', async () => {
    const channel = new WebNotificationChannel()
    let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
    let seen: () => void = () => {}
    let requestSeen = new Promise<void>((resolve) => { seen = resolve })
    const dispose = channel.register({
      register: (route) => {
        const routeHandler = route.handler
        handler = (req, res) => {
          seen()
          return routeHandler(req, res)
        }
        return () => {}
      },
    })
    const server = createServer((req, res) => { void handler!(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      expect(channel.deliver(notice())).toBe(false)

      const pending = fetch(base + NOTIFICATION_BRIDGE_PATH)
      await requestSeen
      const event = notice({ id: 7 })
      expect(channel.deliver(event)).toBe(true)
      const response = await pending
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ event })

      const methodNotAllowed = await fetch(base + NOTIFICATION_BRIDGE_PATH, { method: 'POST' })
      expect(methodNotAllowed.status).toBe(405)
    } finally {
      dispose()
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
    }
  })

  it('releases a waiting page with no event when the route is removed', async () => {
    const channel = new WebNotificationChannel()
    let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
    let seen: () => void = () => {}
    const requestSeen = new Promise<void>((resolve) => { seen = resolve })
    const dispose = channel.register({
      register: (route) => {
        const routeHandler = route.handler
        handler = (req, res) => {
          seen()
          return routeHandler(req, res)
        }
        return () => {}
      },
    })
    const server = createServer((req, res) => { void handler!(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const pending = fetch(base + NOTIFICATION_BRIDGE_PATH)
      await requestSeen
      dispose()
      expect(await (await pending).json()).toEqual({ event: null })
      expect(channel.deliver(notice())).toBe(false)
    } finally {
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
    }
  })

  it('queues several banners while a connected page is between polls', async () => {
    const channel = new WebNotificationChannel()
    let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
    const dispose = channel.register({
      register: (route) => {
        handler = route.handler
        return () => {}
      },
    })
    const server = createServer((req, res) => { void handler!(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const first = fetch(base + NOTIFICATION_BRIDGE_PATH)
      let delivered = false
      for (let attempt = 0; attempt < 100 && !delivered; attempt++) {
        delivered = channel.deliver(notice({ id: 1 }))
        if (!delivered) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(delivered).toBe(true)
      expect(await (await first).json()).toEqual({ event: notice({ id: 1 }) })

      // No request is waiting in the gap between long-polls.
      expect(channel.deliver(notice({ id: 2 }))).toBe(true)
      expect(channel.deliver(notice({ id: 3 }))).toBe(true)
      expect(await (await fetch(base + NOTIFICATION_BRIDGE_PATH)).json()).toEqual({ event: notice({ id: 2 }) })
      expect(await (await fetch(base + NOTIFICATION_BRIDGE_PATH)).json()).toEqual({ event: notice({ id: 3 }) })
    } finally {
      dispose()
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
    }
  })
})
