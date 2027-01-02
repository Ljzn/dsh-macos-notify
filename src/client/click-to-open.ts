/**
 * Browser half of clickable notifications: long-poll the Host for banners,
 * show them with the page's Notification API, and open the emitting Session
 * from the click handler. Banners therefore belong to DeepSeek Harness rather
 * than Script Editor, and the click runs in this page's DSH context.
 * @module dsh-macos-notify/client/click-to-open
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'

/** One banner offered by the Host half. */
export interface WebNotice {
  readonly id: number
  readonly title: string
  readonly message: string
  readonly sound: string
  /** Stable replacement key for this Session and notification type. */
  readonly key: string
  readonly sessionId?: string
}

/** Subset of the browser Notification API this bridge consumes. */
export interface NotificationApi {
  readonly permission: NotificationPermission
  requestPermission(): Promise<NotificationPermission>
  new (title: string, options?: NotificationOptions): NotificationInstance
}

/** One browser notification instance. */
export interface NotificationInstance {
  onclick: (() => void) | null
  addEventListener?: (type: string, listener: () => void) => void
  onclose?: (() => void) | null
  close(): void
}

/** Host route, relative to the serving origin. */
export const NOTIFICATION_BRIDGE_PATH = '/__dsh-macos-notify/next'

/** Narrow access to the workspace navigation service available on the page. */
interface SessionOpening {
  openSession(sessionId: string): void
}

/** Read-only observable exposed by DSH's current Session binding source. */
interface CurrentSessionSource {
  getSnapshot(): { readonly key?: string | undefined }
  subscribe(listener: () => void): () => void
}

/** Narrow access to the Session UI service that tracks the active Session. */
interface ActiveSessionSource {
  readonly adapter: { readonly current: CurrentSessionSource }
}

/** One displayed browser notification, grouped by its replacement key. */
interface LiveNotification {
  readonly notification: NotificationInstance
  readonly sessionId?: string | undefined
}

/**
 * Present one banner through the browser Notification API. The click handler
 * opens the emitting Session and focuses the page; previews have no Session
 * and only focus.
 * @param api - browser Notification constructor.
 * @param notice - banner from the Host.
 * @param openSession - DSH navigation callback.
 * @param focus - callback focusing the current page.
 * @returns the notification, or undefined when construction is refused.
 */
export function presentWebNotice(
  api: NotificationApi,
  notice: WebNotice,
  openSession: (sessionId: string) => void,
  focus: () => void,
): NotificationInstance | undefined {
  let notification: NotificationInstance
  try {
    notification = new api(notice.title, {
      body: notice.message,
      // Named sounds are played by the Host; 'default' is the OS banner sound.
      silent: notice.sound !== 'default',
      // Keep the banner until the user dismisses or clicks it where supported.
      requireInteraction: true,
      // Browser replacement key: same Session + type replaces the old banner.
      tag: notice.key,
    })
  } catch {
    return undefined
  }
  let handled = false
  const activate = (): void => {
    if (handled) return
    handled = true
    try {
      if (notice.sessionId !== undefined) openSession(notice.sessionId)
    } finally {
      try {
        focus()
      } finally {
        notification.close()
      }
    }
  }
  notification.onclick = activate
  // Electron dispatches renderer notification clicks through the listener;
  // the onclick property alone did not receive them on macOS.
  notification.addEventListener?.('click', activate)
  return notification
}

/**
 * Start the Host long-poll loop when the page can show notifications. Does
 * nothing in a non-browser environment or when permission is refused; the Host
 * then keeps its AppleScript fallback.
 * @param ctx - browser plugin context carrying `uiWorkspace` when available.
 * @returns disposer stopping the loop and releasing the waiting request.
 */
export function startClickToOpen(ctx: ClientContext): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const api = (window as Window & { Notification?: NotificationApi }).Notification
  if (typeof api !== 'function' || typeof window.fetch !== 'function') return () => {}

  let stopped = false
  let starting = false
  let active: AbortController | undefined
  let retryOnGesture = false
  // Keep displayed notifications reachable and replace an older banner with the same key.
  const live = new Map<string, LiveNotification>()

  /** Close every notification belonging to one Session; other Sessions remain. */
  const closeSession = (sessionId: string | undefined): void => {
    if (sessionId === undefined) return
    for (const [key, entry] of [...live]) {
      if (entry.sessionId !== sessionId) continue
      live.delete(key)
      entry.notification.close()
    }
  }

  const uiSession = ctx.get('uiSession') as ActiveSessionSource | undefined
  const current = uiSession?.adapter.current
  const readActiveSession = (): string | undefined => {
    const key = current?.getSnapshot().key
    return typeof key === 'string' ? key : undefined
  }
  let activeSessionId = readActiveSession()
  const onSessionChange = (): void => {
    const next = readActiveSession()
    if (next === activeSessionId) return
    activeSessionId = next
    closeSession(activeSessionId)
  }
  const onFocus = (): void => {
    closeSession(activeSessionId)
  }
  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') onFocus()
  }
  const unsubscribeSession = current?.subscribe(onSessionChange)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisibilityChange)

  const onGesture = (): void => {
    if (retryOnGesture) void connect()
  }

  const poll = async (): Promise<void> => {
    while (!stopped) {
      const controller = new AbortController()
      active = controller
      let retry = false
      try {
        const response = await window.fetch(new URL(NOTIFICATION_BRIDGE_PATH, document.baseURI), {
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`notification bridge returned ${response.status}`)
        const payload = await response.json() as { event?: WebNotice | null }
        if (stopped) return
        const notice = payload.event
        if (notice !== undefined && notice !== null) {
          const previous = live.get(notice.key)
          if (previous !== undefined) {
            live.delete(notice.key)
            previous.notification.close()
          }
          const created = presentWebNotice(
            api,
            notice,
            (sessionId) => {
              const ui = ctx.get('uiWorkspace') as SessionOpening | undefined
              try {
                ui?.openSession(sessionId)
              } finally {
                closeSession(sessionId)
              }
            },
            () => { window.focus() },
          )
          if (created !== undefined) {
            live.set(notice.key, {
              notification: created,
              ...(notice.sessionId === undefined ? {} : { sessionId: notice.sessionId }),
            })
            created.onclose = () => {
              if (live.get(notice.key)?.notification === created) live.delete(notice.key)
            }
          }
        }
      } catch {
        if (stopped) return
        retry = true
      }
      if (retry) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, 1_000)
          const signal = controller.signal
          function done(): void {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
          }
          signal.addEventListener('abort', done, { once: true })
        })
      }
    }
  }

  const connect = async (): Promise<void> => {
    if (starting || stopped) return
    starting = true
    try {
      let permission = api.permission
      if (permission === 'default') {
        try { permission = await api.requestPermission() } catch { permission = 'denied' }
      }
      if (permission !== 'granted' || stopped) {
        if (!retryOnGesture && permission === 'default') {
          retryOnGesture = true
          window.addEventListener('pointerdown', onGesture, { capture: true, passive: true })
        }
        return
      }
      retryOnGesture = false
      window.removeEventListener('pointerdown', onGesture, true)
      void poll()
    } finally {
      starting = false
    }
  }

  void connect()

  return () => {
    stopped = true
    unsubscribeSession?.()
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pointerdown', onGesture, true)
    active?.abort()
  }
}
