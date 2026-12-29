/**
 * Playback clock over mpv's JSON IPC (and VLC's HTTP interface).
 *
 * mpv is started with `--input-ipc-server=<unique socket|pipe>`; IINA takes
 * the same option through `--mpv-input-ipc-server=…` (see mpvIpcOption()).
 * This module connects to that socket as a client, asks mpv to observe
 * `time-pos`, `duration` and `pause`, and emits:
 *
 *   position  at most ~1 Hz (mpv pushes property-change faster; throttled)
 *   duration  when it changes (file loaded)
 *   pause     when it changes
 *   seek      when mpv reports a seek (the next position is emitted at once)
 *   status    connected true/false
 *   end       when mpv reports end-file / shutdown
 *
 * It reconnects with backoff while mpv is starting, never throws when mpv
 * exits or the socket is missing, and removes the socket file on close.
 * Nothing here spawns mpv or edits players.ts: the integrator passes the
 * argv option from mpvIpcOption() and calls openMpvClock(path).
 *
 * No fake progress is generated: before the first mpv event the snapshot
 * has positionSecs === null.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

/** Emit `position` at most once per second. */
export const MPV_POSITION_THROTTLE_MS = 1_000
export const MPV_RETRY_MIN_MS = 150
export const MPV_RETRY_MAX_MS = 1_000
export const MPV_MAX_RETRIES = 20
/** Guard against a peer that never sends a newline. */
const MAX_BUFFER_CHARS = 256 * 1024

export const VLC_POLL_MS = 1_000
export const VLC_POLL_TIMEOUT_MS = 2_000

/* ------------------------------------------------------------------ *
 * Events and clock interface (shared by mpv and VLC)
 * ------------------------------------------------------------------ */

export interface PositionEvent {
  type: 'position'
  positionSecs: number
  at: number
}

export interface DurationEvent {
  type: 'duration'
  durationSecs: number
  at: number
}

export interface PauseEvent {
  type: 'pause'
  paused: boolean
  at: number
}

export interface SeekEvent {
  type: 'seek'
  /** Last known position at seek time; the next position event is fresh. */
  positionSecs: number | null
  at: number
}

export interface StatusEvent {
  type: 'status'
  connected: boolean
  at: number
  error?: string
}

export interface EndEvent {
  type: 'end'
  at: number
}

export type ClockEvent = PositionEvent | DurationEvent | PauseEvent | SeekEvent | StatusEvent | EndEvent
export type ClockEventType = ClockEvent['type']

export interface ClockEventMap {
  position: PositionEvent
  duration: DurationEvent
  pause: PauseEvent
  seek: SeekEvent
  status: StatusEvent
  end: EndEvent
}

export interface PlaybackClockSnapshot {
  connected: boolean
  positionSecs: number | null
  durationSecs: number | null
  paused: boolean | null
  /** Timestamp (ms) of the last event that reached the snapshot. */
  updatedAt: number | null
}

/**
 * Poll or subscribe: `on(listener)` receives every event, `on('position', fn)`
 * only that type. Both return an unsubscribe function. `snapshot()` is the
 * current state; `close()` is idempotent and never throws.
 */
export interface PlaybackClock {
  on(listener: (event: ClockEvent) => void): () => void
  on<K extends ClockEventType>(type: K, listener: (event: ClockEventMap[K]) => void): () => void
  snapshot(): PlaybackClockSnapshot
  seek(positionSecs: number): Promise<boolean>
  close(): Promise<void>
}

export interface MpvClock extends PlaybackClock {
  readonly path: string
}

export interface VlcClock extends PlaybackClock {
  readonly port: number
}

/* ------------------------------------------------------------------ *
 * Socket / pipe paths and player argv options
 * ------------------------------------------------------------------ */

let socketCounter = 0

export interface SocketPathOptions {
  pid?: number
  platform?: NodeJS.Platform
  tmpDir?: string
  /** Explicit instance number (tests); defaults to a per-process counter. */
  index?: number
}

/**
 * Unique mpv IPC endpoint: a Unix socket under the temp dir on Linux/macOS,
 * a named pipe `\\.\pipe\torrential-<pid>-<n>` on Windows.
 */
export function mpvSocketPath(options: SocketPathOptions = {}): string {
  const pid = options.pid ?? process.pid
  const platform = options.platform ?? process.platform
  const index = options.index ?? ++socketCounter
  if (platform === 'win32') return `\\\\.\\pipe\\torrential-${pid}-${index}`
  const tmp = options.tmpDir ?? os.tmpdir()
  return path.join(tmp, `torrential-${pid}-${index}.sock`)
}

/** Reset the per-process socket counter (tests). */
export function resetMpvSocketCounter(): void {
  socketCounter = 0
}

/** True for a Windows named pipe path (there is no file to unlink). */
export function isNamedPipePath(socketPath: string): boolean {
  return /^\\\\\.\\pipe\\/i.test(socketPath)
}

export interface IpcPlayerLike {
  name?: string
  how?: string
}

/**
 * The argv option that enables the clock for a player, or null when the
 * pairing does not accept one. Only mpv (`--input-ipc-server`) and IINA
 * (`--mpv-input-ipc-server`) are supported; custom binaries, VLC and the OS
 * opener get nothing (VLC has no mpv IPC; a VLC clock would poll its HTTP
 * interface instead).
 */
export function mpvIpcOption(player: IpcPlayerLike | null | undefined, socketPath: string): string | null {
  if (!player || !socketPath) return null
  if (player.how === 'custom' || player.how === 'opener') return null
  const name = (player.name ?? '').toLowerCase()
  if (name === 'mpv') return `--input-ipc-server=${socketPath}`
  if (name === 'iina') return `--mpv-input-ipc-server=${socketPath}`
  return null
}

/* ------------------------------------------------------------------ *
 * Pure mpv IPC line parser
 * ------------------------------------------------------------------ */

/**
 * Parse one newline-delimited JSON message from mpv's IPC socket.
 * Returns null for replies, unobserved properties and malformed lines.
 */
export function parseMpvIpcLine(line: string, now: number = Date.now()): ClockEvent | null {
  const text = (line ?? '').trim()
  if (text.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const message = parsed as Record<string, unknown>
  const event = typeof message.event === 'string' ? message.event : ''
  if (event === 'property-change') {
    const name = typeof message.name === 'string' ? message.name : ''
    const data = message.data
    if (name === 'time-pos') {
      if (typeof data !== 'number' || !Number.isFinite(data)) return null
      return { type: 'position', positionSecs: data, at: now }
    }
    if (name === 'duration') {
      if (typeof data !== 'number' || !Number.isFinite(data) || data <= 0) return null
      return { type: 'duration', durationSecs: data, at: now }
    }
    if (name === 'pause') {
      if (typeof data !== 'boolean') return null
      return { type: 'pause', paused: data, at: now }
    }
    return null
  }
  if (event === 'seek') return { type: 'seek', positionSecs: null, at: now }
  if (event === 'end-file' || event === 'shutdown') return { type: 'end', at: now }
  // command replies, file-loaded, playback-restart, log-message … are ignored
  return null
}

/* ------------------------------------------------------------------ *
 * mpv clock (JSON IPC over Unix socket / named pipe)
 * ------------------------------------------------------------------ */

export interface MpvClockOptions {
  /** Position emit interval in ms (default 1000). */
  throttleMs?: number
  retryMinMs?: number
  retryMaxMs?: number
  /** Reconnect attempts before giving up (default 20). */
  maxRetries?: number
  now?: () => number
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function writeIpcLine(sock: net.Socket | null, value: unknown): boolean {
  if (!sock || sock.destroyed || !sock.writable) return false
  try {
    sock.write(`${JSON.stringify(value)}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * Open a playback clock on an mpv IPC endpoint. `socketPath` is the exact
 * value given to `--input-ipc-server` (or `mpvSocketPath()`). The clock
 * connects immediately (retrying while mpv creates the socket) and never
 * throws when the socket or mpv is missing.
 */
export function openMpvClock(socketPath: string, options: MpvClockOptions = {}): MpvClock {
  const endpoint = (socketPath ?? '').trim()
  const throttleMs = positiveOr(options.throttleMs, MPV_POSITION_THROTTLE_MS)
  const retryMinMs = positiveOr(options.retryMinMs, MPV_RETRY_MIN_MS)
  const retryMaxMs = Math.max(retryMinMs, positiveOr(options.retryMaxMs, MPV_RETRY_MAX_MS))
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? MPV_MAX_RETRIES))
  const now = options.now ?? ((): number => Date.now())

  const anyListeners = new Set<(event: ClockEvent) => void>()
  const typedListeners = new Map<ClockEventType, Set<(event: ClockEvent) => void>>()
  const snapshot: PlaybackClockSnapshot = {
    connected: false,
    positionSecs: null,
    durationSecs: null,
    paused: null,
    updatedAt: null
  }

  let socket: net.Socket | null = null
  let generation = 0
  let closed = false
  let connected = false
  let retries = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let buffer = ''
  let lastPositionEmitted = -Infinity
  let pendingSeek = false
  let closePromise: Promise<void> | null = null

  const dispatch = (event: ClockEvent): void => {
    for (const listener of [...(typedListeners.get(event.type) ?? [])]) {
      try {
        listener(event)
      } catch {
        /* a broken listener must not stop the clock */
      }
    }
    for (const listener of [...anyListeners]) {
      try {
        listener(event)
      } catch {
        /* ignore */
      }
    }
  }

  const publish = (event: ClockEvent): void => {
    snapshot.updatedAt = event.at
    if (event.type === 'position') snapshot.positionSecs = event.positionSecs
    else if (event.type === 'duration') snapshot.durationSecs = event.durationSecs
    else if (event.type === 'pause') snapshot.paused = event.paused
    else if (event.type === 'seek' && event.positionSecs !== null) snapshot.positionSecs = event.positionSecs
    else if (event.type === 'status') snapshot.connected = event.connected
    dispatch(event)
  }

  const handleEvent = (event: ClockEvent): void => {
    if (event.type === 'position') {
      snapshot.positionSecs = event.positionSecs
      snapshot.updatedAt = event.at
      const due = pendingSeek || event.at - lastPositionEmitted >= throttleMs
      if (!due) return
      lastPositionEmitted = event.at
      pendingSeek = false
      dispatch(event)
      return
    }
    if (event.type === 'seek') {
      pendingSeek = true
      publish({ ...event, positionSecs: event.positionSecs ?? snapshot.positionSecs })
      return
    }
    publish(event)
  }

  const clearRetry = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  let connect = (): void => {}

  const scheduleReconnect = (): void => {
    if (closed || retries >= maxRetries) return
    const delay = Math.min(retryMaxMs, retryMinMs * Math.pow(2, Math.min(retries, 10)))
    retries++
    clearRetry()
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, delay)
    retryTimer.unref?.()
  }

  const handleDisconnect = (sock: net.Socket, gen: number): void => {
    if (closed || gen !== generation || socket !== sock) return
    const wasConnected = connected
    connected = false
    socket = null
    sock.removeAllListeners()
    try {
      sock.destroy()
    } catch {
      /* already gone */
    }
    if (wasConnected) publish({ type: 'status', connected: false, at: now() })
    scheduleReconnect()
  }

  connect = (): void => {
    if (closed || socket || endpoint.length === 0) return
    generation++
    const gen = generation
    buffer = ''
    let sock: net.Socket
    try {
      sock = net.createConnection({ path: endpoint })
    } catch {
      scheduleReconnect()
      return
    }
    socket = sock
    sock.setEncoding('utf8')

    sock.on('connect', () => {
      if (closed || gen !== generation || socket !== sock) {
        try {
          sock.destroy()
        } catch {
          /* ignore */
        }
        return
      }
      connected = true
      retries = 0
      buffer = ''
      lastPositionEmitted = -Infinity
      pendingSeek = false
      publish({ type: 'status', connected: true, at: now() })
      writeIpcLine(sock, { command: ['observe_property', 1, 'time-pos'] })
      writeIpcLine(sock, { command: ['observe_property', 2, 'duration'] })
      writeIpcLine(sock, { command: ['observe_property', 3, 'pause'] })
    })

    sock.on('data', (chunk: string | Buffer) => {
      if (closed || gen !== generation) return
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (buffer.length > MAX_BUFFER_CHARS) {
        const lastNewline = buffer.lastIndexOf('\n')
        buffer = lastNewline >= 0 ? buffer.slice(lastNewline + 1) : ''
        if (buffer.length > MAX_BUFFER_CHARS) buffer = ''
      }
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        const event = parseMpvIpcLine(line, now())
        if (event) handleEvent(event)
        newline = buffer.indexOf('\n')
      }
    })

    sock.on('error', () => handleDisconnect(sock, gen))
    sock.on('close', () => handleDisconnect(sock, gen))
  }

  const on = ((
    typeOrListener: ClockEventType | ((event: ClockEvent) => void),
    maybeListener?: (event: ClockEvent) => void
  ): (() => void) => {
    if (typeof typeOrListener === 'function') {
      anyListeners.add(typeOrListener)
      return () => {
        anyListeners.delete(typeOrListener)
      }
    }
    const listener = maybeListener
    if (!listener) return () => {}
    let set = typedListeners.get(typeOrListener)
    if (!set) {
      set = new Set()
      typedListeners.set(typeOrListener, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  }) as PlaybackClock['on']

  const seek = async (positionSecs: number): Promise<boolean> => {
    if (closed || !connected || !socket) return false
    if (typeof positionSecs !== 'number' || !Number.isFinite(positionSecs) || positionSecs < 0) return false
    return writeIpcLine(socket, { command: ['seek', positionSecs, 'absolute'] })
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    clearRetry()
    generation++
    const sock = socket
    socket = null
    connected = false
    if (sock) {
      sock.removeAllListeners()
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
    }
    snapshot.connected = false
    if (endpoint.length === 0 || isNamedPipePath(endpoint)) {
      closePromise = Promise.resolve()
      return closePromise
    }
    closePromise = fs.promises.unlink(endpoint).then(
      () => undefined,
      () => undefined
    )
    return closePromise
  }

  if (endpoint.length > 0) connect()

  return {
    path: endpoint,
    on,
    snapshot: () => ({ ...snapshot }),
    seek,
    close
  }
}

/* ------------------------------------------------------------------ *
 * VLC clock (HTTP interface, polled)
 * ------------------------------------------------------------------ */

export interface VlcStatus {
  positionSecs: number | null
  durationSecs: number | null
  paused: boolean | null
}

/**
 * Parse the handful of fields we need from VLC's /requests/status.xml:
 * <time> (position seconds), <length> (duration seconds), <state>.
 */
export function parseVlcStatusXml(xml: string): VlcStatus {
  const text = xml ?? ''
  const tag = (name: string): string | null => {
    const match = new RegExp(`<${name}>([^<]*)</${name}>`, 'i').exec(text)
    return match ? match[1].trim() : null
  }
  const toNumber = (raw: string | null): number | null => {
    if (raw === null || raw.length === 0) return null
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? value : null
  }
  const positionSecs = toNumber(tag('time'))
  const rawLength = toNumber(tag('length'))
  const durationSecs = rawLength !== null && rawLength > 0 ? rawLength : null
  const state = tag('state')?.toLowerCase() ?? null
  let paused: boolean | null = null
  if (state === 'paused') paused = true
  else if (state === 'playing') paused = false
  return { positionSecs, durationSecs, paused }
}

export interface VlcClockOptions {
  /** --http-port value VLC was started with. */
  port: number
  /** --http-password value VLC was started with. */
  password: string
  /** --http-user value; empty by default (VLC accepts an empty user). */
  username?: string
  /** --http-host value; defaults to 127.0.0.1 (never poll remotely). */
  host?: string
  pollMs?: number
  timeoutMs?: number
  now?: () => number
}

/**
 * Playback clock for VLC's simple HTTP interface. Requires VLC to be started
 * with `--extraintf=http --http-host=127.0.0.1 --http-port=<port>
 * --http-password=<secret>` (see the report for the players.ts argv diff).
 * Polls /requests/status.xml once per second; emits the same events as the
 * mpv clock. Never throws when VLC is gone.
 */
export function openVlcClock(options: VlcClockOptions): VlcClock {
  const host = (options.host ?? '127.0.0.1').trim() || '127.0.0.1'
  const port = Math.trunc(options.port)
  const pollMs = positiveOr(options.pollMs, VLC_POLL_MS)
  const timeoutMs = positiveOr(options.timeoutMs, VLC_POLL_TIMEOUT_MS)
  const now = options.now ?? ((): number => Date.now())
  const valid = Number.isInteger(port) && port > 0 && port <= 65535 && host.length > 0
  const base = valid ? `http://${host}:${port}/requests/status.xml` : ''
  const auth = `Basic ${Buffer.from(`${options.username ?? ''}:${options.password ?? ''}`).toString('base64')}`

  const anyListeners = new Set<(event: ClockEvent) => void>()
  const typedListeners = new Map<ClockEventType, Set<(event: ClockEvent) => void>>()
  const snapshot: PlaybackClockSnapshot = {
    connected: false,
    positionSecs: null,
    durationSecs: null,
    paused: null,
    updatedAt: null
  }
  let closed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let inflight: AbortController | null = null
  let everOk: boolean | null = null

  const dispatch = (event: ClockEvent): void => {
    for (const listener of [...(typedListeners.get(event.type) ?? [])]) {
      try {
        listener(event)
      } catch {
        /* ignore */
      }
    }
    for (const listener of [...anyListeners]) {
      try {
        listener(event)
      } catch {
        /* ignore */
      }
    }
  }

  const publish = (event: ClockEvent): void => {
    snapshot.updatedAt = event.at
    if (event.type === 'position') snapshot.positionSecs = event.positionSecs
    else if (event.type === 'duration') snapshot.durationSecs = event.durationSecs
    else if (event.type === 'pause') snapshot.paused = event.paused
    else if (event.type === 'status') snapshot.connected = event.connected
    dispatch(event)
  }

  const scheduleNext = (): void => {
    if (closed) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      void poll()
    }, pollMs)
    pollTimer.unref?.()
  }

  const poll = async (): Promise<void> => {
    if (closed || !valid) return
    const controller = new AbortController()
    inflight = controller
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    let ok = false
    try {
      const res = await fetch(base, {
        headers: { authorization: auth, accept: 'application/xml,text/xml,*/*' },
        redirect: 'error',
        signal: controller.signal
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const xml = await res.text()
      if (closed) return
      ok = true
      if (everOk !== true) {
        everOk = true
        publish({ type: 'status', connected: true, at: now() })
      }
      const status = parseVlcStatusXml(xml)
      const at = now()
      if (status.durationSecs !== null && status.durationSecs !== snapshot.durationSecs) {
        publish({ type: 'duration', durationSecs: status.durationSecs, at })
      }
      if (status.paused !== null && status.paused !== snapshot.paused) {
        publish({ type: 'pause', paused: status.paused, at })
      }
      if (status.positionSecs !== null) {
        publish({ type: 'position', positionSecs: status.positionSecs, at })
      }
    } catch {
      if (!closed && everOk !== false) {
        everOk = false
        publish({ type: 'status', connected: false, at: now() })
      }
    } finally {
      clearTimeout(timer)
      if (inflight === controller) inflight = null
      scheduleNext()
    }
  }

  const on = ((
    typeOrListener: ClockEventType | ((event: ClockEvent) => void),
    maybeListener?: (event: ClockEvent) => void
  ): (() => void) => {
    if (typeof typeOrListener === 'function') {
      anyListeners.add(typeOrListener)
      return () => {
        anyListeners.delete(typeOrListener)
      }
    }
    const listener = maybeListener
    if (!listener) return () => {}
    let set = typedListeners.get(typeOrListener)
    if (!set) {
      set = new Set()
      typedListeners.set(typeOrListener, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
    }
  }) as PlaybackClock['on']

  const seek = async (positionSecs: number): Promise<boolean> => {
    if (closed || !valid) return false
    if (typeof positionSecs !== 'number' || !Number.isFinite(positionSecs) || positionSecs < 0) return false
    try {
      const res = await fetch(`${base}?command=seek&val=${Math.floor(positionSecs)}`, {
        headers: { authorization: auth },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      })
      return res.ok
    } catch {
      return false
    }
  }

  const close = (): Promise<void> => {
    closed = true
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    try {
      inflight?.abort()
    } catch {
      /* ignore */
    }
    inflight = null
    snapshot.connected = false
    return Promise.resolve()
  }

  if (valid) scheduleNext()

  return {
    port: valid ? port : 0,
    on,
    snapshot: () => ({ ...snapshot }),
    seek,
    close
  }
}
