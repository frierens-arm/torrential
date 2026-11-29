import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { isLoopbackAddress } from '../utils/lan.js'
import { browserPlayable } from '../utils/media.js'
import type { RemuxPlan } from '../utils/remux.js'

export { browserPlayable }

const MB = 1024 * 1024

/* ------------------------------------------------------------------ *
 * Minimal structural types — deliberately decoupled from webtorrent
 * so the server can be exercised with fakes in tests.
 * ------------------------------------------------------------------ */

export interface TurboFile {
  name: string
  path: string
  length: number
  /** Byte offset of this file inside the torrent. */
  offset: number
  [Symbol.asyncIterator](opts?: { start?: number; end?: number }): AsyncIterableIterator<Uint8Array>
}

export interface TurboTorrent {
  infoHash: string
  name: string
  pieceLength: number
  length: number
  downloadSpeed: number
  numPeers: number
  pieces: unknown[]
  files: TurboFile[]
  bitfield: { get(index: number): boolean } | null
  select(start: number, end: number, priority?: number): void
  deselect(start: number, end: number): void
  critical(start: number, end: number): void
  /**
   * webtorrent ≥ 3 internals used for sliding "stream" windows. Stream
   * selections are removed by exact match and never clip other selections,
   * which makes them the only safe way to move a priority window around
   * while a whole-file selection stays alive. Guarded at runtime.
   */
  _select?(start: number, end: number, priority?: number, notify?: () => void, isStreamSelection?: boolean): void
  _deselect?(start: number, end: number, isStreamSelection?: boolean): void
}

export interface TurboServerOptions {
  /** Preferred local port; nearby ports (then an OS-assigned one) are tried. */
  port: number
  /** Seconds of video to keep downloaded ahead of the playhead. */
  windowSecs?: number
  /**
   * Bind all interfaces first instead of loopback. Set for --phone so the
   * server is reachable from the LAN from the very first request; the phone
   * URL itself stays token-gated either way.
   */
  preferLan?: boolean
  /**
   * Internal (tests): override the bind-host order, e.g. force a
   * loopback-only socket to exercise the LAN upgrade. Callers use preferLan.
   */
  bindHosts?: readonly string[]
  /** Resolve a torrent by infoHash for /webtorrent/<hash>/… URLs. */
  resolveTorrent?: (infoHash: string) => TurboTorrent | null
}

export interface TurboSnapshot {
  /** Byte offset the player is most likely consuming next. */
  playheadByte: number
  /** Size of the high-priority rolling window in bytes. */
  windowBytes: number
  /** Contiguous verified bytes from the playhead forward. */
  bufferAheadBytes: number
  /** Estimated seconds of playback ready in cache (null = still measuring). */
  bufferAheadSecs: number | null
  /** Active (recently reading) player connections. */
  connections: number
  /** Active connections from other devices — a phone that is reading now. */
  remoteConnections: number
  /** Byte position of the most recent read from another device (the phone). */
  remotePlayheadByte: number | null
  /** Wall clock of that read; null until another device pulls bytes. */
  remoteLastReadAt: number | null
  /** Playback clock the phone last reported, in seconds (from the page). */
  remotePositionSecs: number | null
  /** File duration the phone saw; null while it is still unknown there. */
  remoteDurationSecs: number | null
  /** True when the phone reported that playback is paused. */
  remotePaused: boolean
  /** True once any other device has requested the share page or its media. */
  remoteSeen: boolean
  /**
   * Bytes per second actually reaching other devices right now. A phone that
   * buffers every few seconds and one that plays smoothly look identical in
   * every other field, so this is what makes the difference visible.
   */
  remoteBytesPerSec: number | null
}

/* ------------------------------------------------------------------ *
 * MIME — extension-driven, no deps. Players sniff format from the
 * Content-Type and (older ones) from the URL extension, so both stay
 * truthful.
 * ------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  m4a: 'audio/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  mts: 'video/mp2t',
  ogv: 'video/ogg',
  '3gp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  aac: 'audio/aac',
  srt: 'text/plain; charset=utf-8',
  vtt: 'text/vtt',
  ass: 'text/plain; charset=utf-8',
  ssa: 'text/plain; charset=utf-8'
}

function mimeFor(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return 'application/octet-stream'
  return MIME[name.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}

/* ------------------------------------------------------------------ *
 * Range header parsing (RFC 7233 §3.1) — implemented by hand so the
 * behavior is deterministic across every client quirk:
 *   bytes=0-99 | bytes=500- | bytes=-250 | multi-range (first wins) |
 *   invalid syntax → header ignored (200 full) | past-EOF → 416.
 * ------------------------------------------------------------------ */

type ParsedRange = { start: number; end: number } | 'invalid' | 'unsatisfiable'

export function parseRangeHeader(header: string | undefined, size: number): ParsedRange | null {
  if (!header) return null
  const m = /^\s*bytes\s*=\s*(.*)$/i.exec(header)
  if (!m || size <= 0) return null // unknown unit or empty file → ignore header

  const parts = m[1].split(',').map(s => s.trim()).filter(Boolean)
  if (parts.length === 0) return 'invalid'

  // Serve the first satisfiable range. Multipart/byteranges is deliberately
  // avoided: media players and DLNA renderers universally prefer 206 single.
  for (const part of parts) {
    const pm = /^(\d*)\s*-\s*(\d*)$/.exec(part)
    if (!pm) continue
    const [, first, last] = pm
    if (first === '' && last === '') continue

    if (first === '') {
      // suffix-byte-range-spec: bytes=-N
      const n = Number.parseInt(last, 10)
      if (!Number.isFinite(n)) continue
      if (n === 0) return 'unsatisfiable'
      const len = Math.min(n, size)
      return { start: size - len, end: size - 1 }
    }

    const start = Number.parseInt(first, 10)
    if (!Number.isFinite(start)) continue
    if (start >= size) return 'unsatisfiable'
    let end: number
    if (last === '') {
      end = size - 1
    } else {
      const parsedEnd = Number.parseInt(last, 10)
      if (!Number.isFinite(parsedEnd)) continue
      end = Math.min(parsedEnd, size - 1)
      if (end < start) continue // invalid range → try next part
    }
    return { start, end }
  }
  return 'invalid'
}

/* ------------------------------------------------------------------ *
 * The server
 * ------------------------------------------------------------------ */

interface ServedConnection {
  id: number
  /** Byte position just past the last byte served on this connection. */
  position: number
  lastActivity: number
  open: boolean
  /** True when the peer is another device (the phone), not this machine. */
  remote: boolean
}

interface WindowSelection {
  from: number
  to: number
}

/** What one served connection says about playback progress. */
export interface PlayheadSample {
  position: number
  lastActivity: number
  open: boolean
}

/** A connection that moved bytes this recently counts as actively reading. */
export const PLAYHEAD_HOT_MS = 10_000
/** Longer than this without a byte and the connection is ignored entirely. */
export const PLAYHEAD_IDLE_MS = 45_000

export interface PlayheadOptions {
  hotMs?: number
  idleMs?: number
}

/**
 * Pick the read position the piece window should follow.
 *
 * Two activity tiers, because both failure modes are real:
 *
 *  - a PAUSED player keeps its connection open but stops reading. Counting
 *    it for the full idle window drags the window backwards (and starves the
 *    player that is actually watching) — so only "hot" connections, which
 *    served bytes within `hotMs`, get to set the playhead.
 *  - if nothing is hot (the player is buffering, or the app just re-attached),
 *    fall back to the least-recently-idle reader rather than snapping to 0.
 *
 * The minimum across the chosen tier keeps VLC-style EOF/index probes from
 * parking the window at the end of the file. Returns null when no connection
 * qualifies, so callers can hold the previous playhead steady.
 */
export function selectPlayhead(
  samples: Iterable<PlayheadSample>,
  now: number,
  opts: PlayheadOptions = {}
): number | null {
  const hotMs = opts.hotMs ?? PLAYHEAD_HOT_MS
  const idleMs = opts.idleMs ?? PLAYHEAD_IDLE_MS
  let hot = Infinity
  let recent = Infinity
  for (const sample of samples) {
    if (!sample.open) continue
    const age = now - sample.lastActivity
    if (age > idleMs) continue
    if (sample.position < recent) recent = sample.position
    if (age <= hotMs && sample.position < hot) hot = sample.position
  }
  if (hot !== Infinity) return hot
  if (recent !== Infinity) return recent
  return null
}

/**
 * Is `pathname` reachable from this peer?
 *
 * Loopback sees every route. A LAN peer sees nothing unless a phone share is
 * live, and even then only the tokenized page and its media route. Exported
 * so the gate can be tested without a second network interface.
 */
export function remotePathAllowed(
  pathname: string,
  shareToken: string | null,
  remoteAddress: string | undefined
): boolean {
  if (isLoopbackAddress(remoteAddress)) return true
  if (!shareToken) return false
  const base = `/p/${shareToken}`
  return pathname === base || pathname === `${base}/` || pathname.startsWith(`${base}/`)
}

const CLAMP = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

export class TurboServer {
  private readonly opts: Required<Pick<TurboServerOptions, 'port' | 'windowSecs'>> &
    TurboServerOptions
  private readonly sockets = new Set<Socket>()

  private torrent: TurboTorrent | null = null
  private file: TurboFile | null = null

  private readonly connections = new Map<number, ServedConnection>()
  private connSeq = 0

  private port = 0
  private boundHost = '127.0.0.1'
  private server: http.Server
  private printHost = '127.0.0.1'
  private closed = false

  /** Non-null while a phone share is live: /p/<token> is the only LAN route. */
  private shareToken: string | null = null
  private shareHost: string | null = null
  /**
   * Live remux plan for containers a phone cannot demux. Configured with the
   * share, consumed by /p/<token>/live.mp4, and never written to disk.
   */
  private remux: RemuxPlan | null = null
  /** The one running remux process (a second tab would double the CPU). */
  private remuxChild: ChildProcess | null = null
  /**
   * Set the first time a non-loopback peer requests anything while sharing.
   * A phone that loads the page but has not started the video yet (iOS blocks
   * autoplay) is still "connected" — without this latch the TUI would keep
   * saying "waiting for your phone" after the page had clearly arrived.
   */
  private remoteSeenAt: number | null = null
  /**
   * Where the phone last read, and when. Unlike a connection record these
   * survive the request that carried them: a browser opens a fresh Range
   * request per seek and closes it at the end of every buffer, so the only
   * useful remote signal is a latch.
   */
  private remotePlayheadByte: number | null = null
  private remoteLastReadAt: number | null = null
  /**
   * Playback clock reported by the phone page (a tiny GET beacon). Bytes alone
   * cannot answer "where is the phone?" — the browser player knows seconds,
   * and that number is what a switchback resumes from.
   */
  private remotePositionSecs: number | null = null
  private remoteDurationSecs: number | null = null
  private remotePaused = false
  /** Where to start a freshly mirrored phone, in seconds (desktop playhead). */
  private shareStartSecs: number | null = null
  /** Sampled every tick: bytes written to other devices since the last sample. */
  private remoteBytesWindow = 0
  private remoteBytesPerSec: number | null = null
  private lastRateAt = Date.now()

  // telemetry
  private speedEwma: number | null = null
  private velocityEwma: number | null = null
  private bitrateFloor = 96 * 1024
  private prevPlayhead: number | null = null
  private prevPlayheadAt = 0
  private lastPlayhead = 0
  private lastEscalation = 0
  private stalledSince: number | null = null

  // rolling window bookkeeping (stream selection — exact-match removable)
  private window: WindowSelection | null = null

  private bufferAheadBytes = 0
  private bufferAheadSecs: number | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null

  constructor(opts: TurboServerOptions) {
    this.opts = { windowSecs: 30, ...opts }
    this.server = this.createHttpServer()
  }

  /**
   * A listener carrying the socket hygiene every stream needs: no Nagle
   * (small 206 responses matter), keep-alive long enough for players that
   * idle between seeks, and generous header time. Separate from the
   * constructor so the socket can be rebuilt for the LAN mid-stream.
   */
  private createHttpServer(): http.Server {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    server.on('connection', (socket: Socket) => {
      try {
        socket.setNoDelay(true)
        socket.setKeepAlive(true, 15_000)
      } catch {
        /* already destroyed */
      }
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
    })
    server.keepAliveTimeout = 30_000
    server.headersTimeout = 65_000
    return server
  }

  get runningPort(): number {
    return this.port
  }

  /** True when the socket accepts LAN connections (not loopback-only). */
  get lanCapable(): boolean {
    return this.boundHost === '0.0.0.0' || this.boundHost === '::'
  }

  /** True while the phone page is exposed on the LAN. */
  get sharing(): boolean {
    return this.shareToken !== null
  }

  /**
   * Expose the current stream to the LAN behind a random token. Requests
   * from other devices are refused outside /p/<token> — see handleRequest.
   */
  enableSharing(
    host: string,
    token: string,
    remux: RemuxPlan | null = null,
    startAtSecs: number | null = null
  ): string {
    this.shareHost = host
    this.shareToken = token
    this.remux = remux
    this.shareStartSecs = startAtSecs !== null && startAtSecs > 0 ? startAtSecs : null
    this.resetRemoteTelemetry()
    return this.sharePageUrl ?? ''
  }

  /** Revoke LAN access and forget the token. */
  disableSharing(): void {
    this.shareToken = null
    this.shareHost = null
    this.remux = null
    this.stopRemux()
    this.resetRemoteTelemetry()
  }

  private resetRemoteTelemetry(): void {
    this.remoteBytesWindow = 0
    this.remoteBytesPerSec = null
    this.lastRateAt = Date.now()
    this.remoteSeenAt = null
    this.remotePlayheadByte = null
    this.remoteLastReadAt = null
    this.remotePositionSecs = null
    this.remoteDurationSecs = null
    this.remotePaused = false
  }

  /** URL the QR encodes: the mobile landing page, never the raw media path. */
  get sharePageUrl(): string | null {
    if (!this.shareToken || !this.shareHost) return null
    return `http://${this.shareHost}:${this.port}/p/${this.shareToken}`
  }

  /** Direct media URL behind the share token (what the phone page plays). */
  private shareMediaPath(): string | null {
    if (!this.shareToken || !this.file) return null
    return `/p/${this.shareToken}/media${extOf(this.file.path || this.file.name)}`
  }

  /**
   * Live-remuxed playback URL, or null when no plan is configured. The phone
   * page prefers this for containers a browser cannot demux itself.
   */
  get shareLivePath(): string | null {
    if (!this.shareToken || !this.remux || !this.file) return null
    return `/p/${this.shareToken}/live.mp4`
  }

  /* -------------------------------------------------------------- *
   * Lifecycle
   * -------------------------------------------------------------- */

  /**
   * Bind the server. Tries the preferred port and its neighbors on a
   * dual-stack socket first (`::` with ipv6Only off accepts both v4-mapped
   * and v6), falling back to plain 127.0.0.1, then an OS-assigned port.
   */
  async listen(preferred: number, hostsOverride?: readonly string[]): Promise<number> {
    const ports: number[] = [preferred]
    for (let i = 1; i <= 10; i++) ports.push(preferred + i)
    ports.push(0) // OS choice as last resort
    // --phone binds IPv4 wildcard first: maximally portable across home
    // routers, and it is the address family phones actually dial.
    const hosts = hostsOverride
      ? [...hostsOverride]
      : this.opts.bindHosts
        ? [...this.opts.bindHosts]
        : this.opts.preferLan
          ? ['0.0.0.0', '::', '127.0.0.1']
          : ['::', '127.0.0.1']
    for (const host of hosts) {
      for (const port of ports) {
        const bound = await this.tryListen(port, host)
        if (bound !== null) {
          this.port = bound
          // Record the host that actually bound: `lanCapable` and the phone
          // hand-off depend on it, and detectPrintHost probes accordingly.
          this.boundHost = host
          this.printHost = await this.detectPrintHost(bound)
          return bound
        }
        if (this.closed) throw new Error('turbo server closed while starting')
      }
    }
    throw new Error('could not bind the stream server on any local port')
  }

  private tryListen(port: number, host: string): Promise<number | null> {
    return new Promise(resolve => {
      let settled = false
      const finish = (value: number | null): void => {
        if (settled) return
        settled = true
        this.server.removeListener('error', onError)
        this.server.removeListener('listening', onListening)
        resolve(value)
      }
      const onError = (): void => finish(null)
      const onListening = (): void => {
        const addr = this.server.address()
        finish(typeof addr === 'object' && addr !== null ? addr.port : port)
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      try {
        // '::' + default ipv6Only:false = dual-stack on every modern OS;
        // the 127.0.0.1 host pass covers exotic IPv6-less setups.
        this.server.listen({ port, host })
      } catch {
        finish(null)
      }
    })
  }

  /**
   * Re-open the listener on a LAN-dialable address.
   *
   * `listen()` takes whatever answers first, and on an IPv6-less machine that
   * is `127.0.0.1` — a socket no phone can dial. Sharing used to demand a
   * restart for that case, which is impossible mid-stream; the listener is
   * rebuilt on the wildcard and rebound to the same port instead. Stream
   * state (torrent, file, window, playhead, token) is untouched.
   *
   * Returns whether the socket ended up LAN-capable.
   */
  async prepareLan(): Promise<boolean> {
    if (this.lanCapable) return true
    if (this.closed) return false
    const port = this.port
    await this.discardListener()
    this.server = this.createHttpServer()
    try {
      await this.listen(port, ['0.0.0.0', '::', '127.0.0.1'])
    } catch {
      return false
    }
    return this.lanCapable
  }

  /** Close the current listener but keep the stream state behind it. */
  private async discardListener(): Promise<void> {
    for (const socket of this.sockets) {
      try {
        socket.destroy()
      } catch {
        /* already gone */
      }
    }
    this.sockets.clear()
    await new Promise<void>(resolve => {
      let done = false
      const finish = (): void => {
        if (!done) {
          done = true
          resolve()
        }
      }
      try {
        this.server.close(() => finish())
        this.server.once('close', finish)
      } catch {
        finish()
      }
      setTimeout(finish, 1000).unref?.()
    })
  }

  /** Verify what host string actually answers locally, for the printed URL. */
  private async detectPrintHost(port: number): Promise<string> {
    const candidates = this.boundHost === '::' ? ['127.0.0.1', '[::1]'] : ['127.0.0.1']
    for (const host of candidates) {
      const ok = await new Promise<boolean>(resolve => {
        try {
          const req = http.request(`http://${host}:${port}/`, { method: 'HEAD' }, res => {
            res.resume()
            resolve((res.statusCode ?? 0) < 500)
          })
          req.on('error', () => resolve(false))
          req.setTimeout(500, () => {
            req.destroy()
            resolve(false)
          })
          req.end()
        } catch {
          resolve(false)
        }
      })
      if (ok) return host
    }
    return this.boundHost === '::' ? '[::1]' : '127.0.0.1'
  }

  /**
   * Point the server at the torrent/file being streamed. Safe to call once
   * per stream; resets playhead + window bookkeeping for the new media.
   */
  attach(torrent: TurboTorrent, file: TurboFile): void {
    this.torrent = torrent
    this.file = file
    this.connections.clear()
    this.lastPlayhead = 0
    this.prevPlayhead = null
    this.speedEwma = null
    this.velocityEwma = null
    this.window = null
    this.bufferAheadBytes = 0
    this.bufferAheadSecs = null
    this.stalledSince = null
    this.resetRemoteTelemetry()
    // Conservative bitrate floor: half a typical movie over 90 minutes,
    // raised to 96 kB/s so short clips still estimate sanely.
    this.bitrateFloor = Math.max(96 * 1024, Math.round(file.length / 5400))

    this.moveWindow(0) // prime the window immediately, don't wait a tick
    if (this.tickTimer === null) {
      this.tickTimer = setInterval(() => this.tick(), 500)
      this.tickTimer.unref?.()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.stopRemux()
    this.disableSharing()
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    this.torrent = null
    this.file = null
    this.window = null
    await new Promise<void>(resolve => {
      let done = false
      const finish = (): void => {
        if (!done) {
          done = true
          resolve()
        }
      }
      for (const socket of this.sockets) {
        try {
          socket.destroy()
        } catch {
          /* already gone */
        }
      }
      this.sockets.clear()
      try {
        this.server.close(() => finish())
        this.server.once('close', finish)
      } catch {
        finish()
      }
      setTimeout(finish, 1500).unref?.()
    })
  }

  /* -------------------------------------------------------------- *
   * URLs
   * -------------------------------------------------------------- */

  /** Canonical media URL — keeps the real file extension (WMP & TVs sniff it). */
  canonicalUrl(infoHash: string, file: TurboFile): string {
    const segments = (file.path ?? file.name).split(/[\\/]/).map(encodeURIComponent).join('/')
    return `http://${this.printHost}:${this.port}/webtorrent/${infoHash}/${segments}`
  }

  /** Extension-carrying stable alias for the currently attached file. */
  get streamAliasUrl(): string {
    const ext = this.file ? extOf(this.file.path || this.file.name) : ''
    return `http://${this.printHost}:${this.port}/stream${ext}`
  }

  /* -------------------------------------------------------------- *
   * HTTP handling
   * -------------------------------------------------------------- */

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = (req.url ?? '/').split('?')[0]
    const pathname = rawUrl
      .split('/')
      .map(seg => {
        try {
          return decodeURIComponent(seg)
        } catch {
          return seg
        }
      })
      .join('/')

    try {
      // ── LAN gate ──────────────────────────────────────────────────────
      // Every route belongs to the local machine unless a phone share is
      // live — and even then only the tokenized page + media routes open.
      // The canonical /webtorrent/<hash>/<file> URL never leaves loopback,
      // so a shared stream cannot be reached by guessing a torrent path.
      const shareBase = this.shareToken ? `/p/${this.shareToken}` : null
      if (!remotePathAllowed(pathname, this.shareToken, req.socket.remoteAddress)) {
        this.serveShareRefusal(res)
        return
      }
      // Reaching this line from another device proves the QR worked, even if
      // the browser has not asked for the media yet.
      if (shareBase && !isLoopbackAddress(req.socket.remoteAddress)) {
        this.remoteSeenAt = Date.now()
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': (req.headers['access-control-request-headers'] as string) ?? 'Range',
          'Access-Control-Max-Age': '600'
        })
        res.end()
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD, OPTIONS', 'Content-Length': 0 })
        res.end()
        return
      }
      if (pathname === '/' || pathname === '') {
        this.serveListing(res)
        return
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(404, { 'Content-Length': 0 })
        res.end()
        return
      }

      // ── phone share: landing page + token-scoped media ──
      if (shareBase && (pathname === shareBase || pathname === `${shareBase}/`)) {
        this.servePhonePage(req, res)
        return
      }
      if (shareBase && pathname.startsWith(`${shareBase}/`)) {
        const leaf = pathname.slice(shareBase.length + 1)
        if (leaf === 'media' || /^media\.[a-z0-9]+$/i.test(leaf)) {
          if (this.torrent && this.file) {
            await this.serveMedia(req, res, this.torrent, this.file)
          } else {
            res.writeHead(503, { 'Content-Length': 0, 'Retry-After': '1' })
            res.end()
          }
          return
        }
        if (leaf === 'live.mp4') {
          this.serveRemux(req, res)
          return
        }
        if (leaf === 'tick') {
          this.recordTick(req, res)
          return
        }
        res.writeHead(404, { 'Content-Length': 0 })
        res.end()
        return
      }

      // stable aliases for the attached media (served directly — never a
      // redirect, which would drop Range semantics on dumb clients)
      if (pathname === '/stream' || /^\/stream(\.[a-z0-9]+)?$/i.test(pathname) || pathname.startsWith('/stream/')) {
        if (this.torrent && this.file) {
          await this.serveMedia(req, res, this.torrent, this.file)
        } else {
          res.writeHead(503, { 'Content-Length': 0, 'Retry-After': '1' })
          res.end()
        }
        return
      }

      // canonical webtorrent v2 route: /webtorrent/<infoHash>/<file path>
      const v2 = /^\/webtorrent\/([a-f0-9]{40})(\/(.*))?$/i.exec(pathname)
      if (v2) {
        const hash = v2[1].toLowerCase()
        const torrent = this.opts.resolveTorrent?.(hash) ?? null
        if (!torrent) {
          res.writeHead(404, { 'Content-Length': 0 })
          res.end()
          return
        }
        const rest = v2[3] ?? ''
        if (rest === '') {
          this.serveListing(res, torrent)
          return
        }
        const file = findFileByPath(torrent, rest)
        if (!file) {
          res.writeHead(404, { 'Content-Length': 0 })
          res.end()
          return
        }
        await this.serveMedia(req, res, torrent, file)
        return
      }

      // legacy webtorrent 1.x route: /<fileIndex> (direct 200/206, no redirect)
      const legacy = /^\/(\d{1,5})$/.exec(pathname)
      if (legacy && this.torrent && this.file) {
        const index = Number.parseInt(legacy[1], 10)
        const file = Number.isInteger(index) ? this.torrent.files[index] : undefined
        if (file) {
          await this.serveMedia(req, res, this.torrent, file)
          return
        }
      }

      res.writeHead(404, { 'Content-Length': 0 })
      res.end()
    } catch {
      try {
        if (!res.headersSent) res.writeHead(500, { 'Content-Length': 0 })
        res.destroy()
      } catch {
        /* socket already gone */
      }
    }
  }

  /**
   * The mobile landing page: an inline web player plus a hand-off to a
   * native player for containers a browser cannot decode. Served only while
   * a share token is live; it never lists the torrent's other files.
   */
  private servePhonePage(req: IncomingMessage, res: ServerResponse): void {
    const mediaPath = this.shareMediaPath()
    const file = this.file
    const token = this.shareToken
    if (!mediaPath || !file) {
      res.writeHead(503, { 'Content-Length': 0, 'Retry-After': '1' })
      res.end()
      return
    }
    const payload = Buffer.from(
      renderPhonePage({
        fileName: file.name,
        fileSize: file.length,
        mediaPath,
        livePath: this.shareLivePath,
        tickPath: token ? `/p/${token}/tick` : null,
        startAtSecs: this.shareStartSecs
      }),
      'utf8'
    )
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
      'Access-Control-Allow-Origin': '*'
    })
    res.end(reqless(res) ? undefined : payload)
  }

  /**
   * What a LAN peer gets when it asks for a path it may not have.
   *
   * An empty 404 was indistinguishable from "nothing is listening" once it
   * reached a phone: every mobile browser renders both as "can't connect, did
   * you type the URL right?". A page that arrives proves the phone reached
   * this computer, which is the one fact needed to tell a stale or expired
   * link from a network that never delivered the request at all.
   */
  private serveShareRefusal(res: ServerResponse): void {
    const payload = Buffer.from(renderShareRefusal(), 'utf8')
    res.writeHead(404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store'
    })
    res.end(reqless(res) ? undefined : payload)
  }

  private serveListing(res: ServerResponse, torrent?: TurboTorrent): void {
    const t = torrent ?? this.torrent
    let body = '<!doctype html><html><body><h1>torrential</h1>'
    if (t) {
      body += `<p>${escapeHtml(t.name)}</p><ol>`
      for (const f of t.files) {
        const href = `/webtorrent/${t.infoHash}/${(f.path ?? f.name).split(/[\\/]/).map(encodeURIComponent).join('/')}`
        body += `<li><a href="${href}">${escapeHtml(f.name)}</a></li>`
      }
      body += '</ol>'
    } else {
      body += '<p>no active stream — pick a torrent in the app first</p>'
    }
    body += '</body></html>'
    const payload = Buffer.from(body, 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': payload.length,
      'Access-Control-Allow-Origin': '*'
    })
    res.end(reqless(res) ? undefined : payload)
  }

  /* -------------------------------------------------------------- *
   * Media serving
   * -------------------------------------------------------------- */

  private async serveMedia(req: IncomingMessage, res: ServerResponse, torrent: TurboTorrent, file: TurboFile): Promise<void> {
    const size = file.length
    const baseHeaders: Record<string, string | number> = {
      'Accept-Ranges': 'bytes',
      'Content-Type': mimeFor(file.path || file.name),
      Expires: '0',
      'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
      // DLNA renderers look for this marker
      'transferMode.dlna.org': 'Streaming',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff'
    }

    const range = size > 0 ? parseRangeHeader(req.headers.range as string | undefined, size) : null
    if (range === 'unsatisfiable') {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${size}`,
        'Content-Length': 0
      })
      res.end()
      return
    }

    const effective = range && range !== 'invalid' ? range : null
    const start = effective ? effective.start : 0
    const end = effective ? effective.end : Math.max(0, size - 1)
    const headers: Record<string, string | number> = {
      ...baseHeaders,
      'Content-Length': effective ? end - start + 1 : size
    }
    if (effective) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    res.writeHead(effective ? 206 : 200, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }

    // ---- playhead bookkeeping (one record per served connection) ----
    const conn: ServedConnection = {
      id: ++this.connSeq,
      position: start,
      lastActivity: Date.now(),
      open: true,
      remote: !isLoopbackAddress(req.socket.remoteAddress)
    }
    this.connections.set(conn.id, conn)
    let aborted = false
    const abort = (): void => {
      aborted = true
      conn.open = false
    }
    res.once('close', abort)
    req.once('aborted', abort)
    const iterator = file[Symbol.asyncIterator]({ start, end })
    let served = 0
    try {
      for (;;) {
        if (aborted) break
        const { value, done } = await iterator.next()
        if (done || aborted) break
        const chunk = value as Uint8Array
        if (!chunk || chunk.byteLength === 0) continue
        served += chunk.byteLength
        conn.position = start + served
        conn.lastActivity = Date.now()
        if (conn.remote) {
          // Latch, not per-request state: the phone's next Range request is a
          // different connection, and the TUI needs the position to persist.
          this.remotePlayheadByte = conn.position
          this.remoteLastReadAt = conn.lastActivity
          this.remoteBytesWindow += chunk.byteLength
        }
        if (!res.write(chunk)) {
          await new Promise<void>(resolve => {
            const drainDone = (): void => {
              res.removeListener('drain', drainDone)
              res.removeListener('close', drainDone)
              resolve()
            }
            res.once('drain', drainDone)
            res.once('close', drainDone)
          })
        }
      }
      if (aborted) res.destroy()
      else res.end()
    } catch {
      try {
        res.destroy()
      } catch {
        /* already gone */
      }
    } finally {
      this.connections.delete(conn.id)
      conn.open = false
      res.removeListener('close', abort)
      req.removeListener('aborted', abort) // v1.3.1: was never removed — listener leak
      const itAny = iterator as AsyncIterableIterator<Uint8Array> & {
        return?: () => unknown
        destroy?: (err?: Error) => void
      }
      try {
        itAny.destroy?.()
      } catch {
        /* FileIterator cleanup is best effort */
      }
      try {
        void itAny.return?.()
      } catch {
        /* generator cleanup is best effort */
      }
    }
  }

  /**
   * Playback clock beacon from the phone page: `?p=<secs>&d=<secs>&s=<0|1>`.
   *
   * Tiny on purpose — one GET every few seconds, no body, `no-store`. Writing
   * it down is what lets the TUI show a real `12:34 / 45:00` and lets a
   * switchback resume the desktop player exactly where the phone was.
   */
  private recordTick(req: IncomingMessage, res: ServerResponse): void {
    try {
      const url = new URL(req.url ?? '/', 'http://local')
      const position = Number.parseFloat(url.searchParams.get('p') ?? '')
      const duration = Number.parseFloat(url.searchParams.get('d') ?? '')
      if (Number.isFinite(position) && position >= 0 && position < 86_400) {
        this.remotePositionSecs = position
      }
      if (Number.isFinite(duration) && duration > 0 && duration < 86_400) {
        this.remoteDurationSecs = duration
      }
      this.remotePaused = url.searchParams.get('s') === '0'
      this.remoteSeenAt = Date.now()
    } catch {
      /* a malformed beacon is not worth an error page */
    }
    res.writeHead(204, { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
    res.end()
  }

  /* -------------------------------------------------------------- *
   * Live remux (containers a mobile browser cannot demux)
   * -------------------------------------------------------------- */

  /**
   * Stream the current file as fragmented MP4 through ffmpeg.
   *
   * The process reads the same local endpoint the desktop player uses, copies
   * the video, converts the audio to AAC and writes to the response. It is
   * killed the moment the phone goes away, and only one session exists at a
   * time: a second tab must not double the work for the same bytes.
   */
  private serveRemux(req: IncomingMessage, res: ServerResponse): void {
    const plan = this.remux
    if (!plan) {
      res.writeHead(503, { 'Content-Length': 0, 'Retry-After': '1' })
      res.end()
      return
    }
    this.stopRemux()
    let child: ChildProcess
    try {
      child = spawn(plan.command, plan.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch {
      res.writeHead(503, { 'Content-Length': 0 })
      res.end()
      return
    }
    this.remuxChild = child

    res.writeHead(200, {
      // No Content-Length and no ranges: this is a live pipe, not a file.
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'Accept-Ranges': 'none',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff'
    })
    if (req.method === 'HEAD') {
      this.stopRemux(child)
      res.end()
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (!res.write(chunk)) child.stdout?.pause()
    })
    res.on('drain', () => child.stdout?.resume())
    // Dropping the phone must not leave a transcoder running on the laptop.
    const cleanup = (): void => this.stopRemux(child)
    res.once('close', cleanup)
    req.once('aborted', cleanup)
    child.stderr?.on('data', () => {
      /* ffmpeg diagnostics are not worth a TUI line; exit code is enough */
    })
    child.once('error', () => {
      try {
        if (!res.headersSent) res.writeHead(503, { 'Content-Length': 0 })
        res.destroy()
      } catch {
        /* socket already gone */
      }
    })
    child.once('exit', () => {
      if (this.remuxChild === child) this.remuxChild = null
      try {
        res.end()
      } catch {
        /* already closed */
      }
    })
  }

  /** Kill the running remux session (optionally only if it is still current). */
  private stopRemux(child?: ChildProcess): void {
    const target = child ?? this.remuxChild
    if (child === undefined || this.remuxChild === child) this.remuxChild = null
    if (!target) return
    try {
      target.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }

  /* -------------------------------------------------------------- *
   * Playhead + rolling window engine
   * -------------------------------------------------------------- */

  /**
   * The playhead comes from selectPlayhead(): the minimum read position
   * across connections that are still consuming bytes. A secondary "index
   * probe" connection sitting at EOF (VLC/MKV-style) therefore never drags
   * the window to the end of the file, while a real seek (old connection
   * closed, new one opened) takes over immediately.
   */
  private computePlayhead(): number {
    const playhead = selectPlayhead(this.connections.values(), Date.now())
    if (playhead === null) return this.lastPlayhead
    this.lastPlayhead = playhead
    return playhead
  }

  private tick(): void {
    const torrent = this.torrent
    const file = this.file
    if (!torrent || !file) return
    const now = Date.now()

    // What the phone is really getting. Buffering every few seconds with a
    // healthy cache on this machine is otherwise indistinguishable from
    // smooth playback: every other phone field describes position, not rate.
    const sampledSecs = (now - this.lastRateAt) / 1000
    if (sampledSecs > 0) {
      const sample = this.remoteBytesWindow / sampledSecs
      this.remoteBytesPerSec =
        this.remoteBytesPerSec === null ? sample : this.remoteBytesPerSec * 0.6 + sample * 0.4
      this.remoteBytesWindow = 0
      this.lastRateAt = now
    }

    // prune dead connections
    for (const [id, conn] of this.connections) {
      if (!conn.open || now - conn.lastActivity > 120_000) this.connections.delete(id)
    }

    const speed = torrent.downloadSpeed ?? 0
    this.speedEwma = this.speedEwma === null ? speed : this.speedEwma * 0.7 + speed * 0.3

    const pieceLength = torrent.pieceLength > 0 ? torrent.pieceLength : 0
    const lastPiece = Array.isArray(torrent.pieces) ? torrent.pieces.length - 1 : -1
    if (pieceLength <= 0 || lastPiece < 0) return

    const playhead = CLAMP(this.computePlayhead(), 0, Math.max(0, file.length - 1))
    const playheadPiece = CLAMP(Math.floor(playhead / pieceLength), 0, lastPiece)

    // contiguous verified bytes from the playhead forward
    let buffered = 0
    const bitfield = torrent.bitfield
    if (bitfield) {
      const scanCap = Math.min(lastPiece - playheadPiece + 1, 8192)
      while (buffered < scanCap && bitfield.get(playheadPiece + buffered)) buffered++
    }
    this.bufferAheadBytes = buffered * pieceLength

    // consumption velocity (bytes of media consumed per second)
    if (this.prevPlayhead !== null && now > this.prevPlayheadAt) {
      const v = (playhead - this.prevPlayhead) / ((now - this.prevPlayheadAt) / 1000)
      if (v >= 0) this.velocityEwma = this.velocityEwma === null ? v : this.velocityEwma * 0.8 + v * 0.2
    }
    this.prevPlayhead = playhead
    this.prevPlayheadAt = now

    const denominator = Math.max(this.velocityEwma ?? 0, this.bitrateFloor)
    this.bufferAheadSecs = denominator > 0 ? this.bufferAheadBytes / denominator : null

    this.moveWindow(playheadPiece)
    this.maybeEscalate(torrent, playheadPiece, lastPiece, pieceLength, now)
  }

  /**
   * Keep a high-priority (3) "stream" window anchored at the playhead,
   * sized from the measured swarm speed (≈ windowSecs of video, clamped to
   * 8–192 MB). Stream selections never clip the whole-file selection and
   * are exact-match removable, so sliding is clean.
   */
  private moveWindow(playheadPiece: number): void {
    const torrent = this.torrent
    if (!torrent) return
    if (typeof torrent._select !== 'function' || typeof torrent._deselect !== 'function') return
    const pieceLength = torrent.pieceLength > 0 ? torrent.pieceLength : 0
    const lastPiece = Array.isArray(torrent.pieces) ? torrent.pieces.length - 1 : -1
    if (pieceLength <= 0 || lastPiece < 0) return

    const windowSecs = this.opts.windowSecs ?? 30
    const winBytes = CLAMP(Math.round((this.speedEwma ?? 0) * windowSecs), 8 * MB, 192 * MB)
    const winPieces = Math.max(1, Math.ceil(winBytes / pieceLength))
    const to = Math.min(lastPiece, playheadPiece + winPieces)
    const slack = Math.max(1, Math.floor(winPieces / 4))

    const w = this.window
    const needsMove =
      !w ||
      playheadPiece > w.from + slack ||
      playheadPiece < w.from || // v1.3.1: backward seek — playhead left the window
      Math.abs(to - w.to) > slack
    if (!needsMove) return

    if (w) {
      try {
        torrent._deselect(w.from, w.to, true)
      } catch {
        /* window already gone — fine */
      }
    }
    try {
      torrent._select(playheadPiece, to, 3, undefined, true)
      this.window = { from: playheadPiece, to }
    } catch {
      this.window = null
    }
  }

  /**
   * When the swarm can't keep up with playback, hard-prioritize the next
   * ~8 MB after the playhead so whatever bandwidth exists is spent on the
   * frames the player needs next.
   */
  private maybeEscalate(
    torrent: TurboTorrent,
    playheadPiece: number,
    lastPiece: number,
    pieceLength: number,
    now: number
  ): void {
    const slow = (this.speedEwma ?? 0) < this.bitrateFloor * 1.5
    const hungry = this.bufferAheadSecs !== null && this.bufferAheadSecs < 12
    if (slow && hungry && now - this.lastEscalation > 2000) {
      this.lastEscalation = now
      this.stalledSince ??= now
      const to = Math.min(lastPiece, playheadPiece + Math.ceil((8 * MB) / pieceLength))
      try {
        torrent.critical(playheadPiece, to)
      } catch {
        /* best effort */
      }
    }
    if (this.bufferAheadSecs !== null && this.bufferAheadSecs > 30) {
      this.stalledSince = null
    }
  }

  getSnapshot(): TurboSnapshot {
    const torrent = this.torrent
    return {
      playheadByte: this.lastPlayhead,
      windowBytes:
        this.window && torrent && torrent.pieceLength > 0
          ? (this.window.to - this.window.from + 1) * torrent.pieceLength
          : 0,
      bufferAheadBytes: this.bufferAheadBytes,
      bufferAheadSecs: this.bufferAheadSecs,
      connections: [...this.connections.values()].filter(c => c.open).length,
      remoteConnections: [...this.connections.values()].filter(c => c.open && c.remote).length,
      remotePlayheadByte: this.remotePlayheadByte,
      remoteLastReadAt: this.remoteLastReadAt,
      remotePositionSecs: this.remotePositionSecs,
      remoteDurationSecs: this.remoteDurationSecs,
      remotePaused: this.remotePaused,
      remoteSeen: this.remoteSeenAt !== null,
      remoteBytesPerSec: this.remoteBytesPerSec
    }
  }
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

/**
 * Human-readable "you reached me, but not a live share" page.
 *
 * Deliberately tiny and dependency-free, and safe for a LAN peer to see: it
 * names no file, no torrent and no token.
 */
export function renderShareRefusal(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0b0f14">
<title>torrential</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
  background: #0b0f14; color: #e6edf3; padding: 24px;
  font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { max-width: 34rem; }
h1 { font-size: 18px; margin: 0 0 12px; letter-spacing: .01em; }
p { margin: 0 0 10px; color: #9fb0c0; }
b { color: #6ee7a8; }
</style>
</head>
<body>
<main>
  <h1>torrential</h1>
  <p><b>This page loaded from your computer.</b> The network between the phone and the
     computer is fine — the link itself is not a live share.</p>
  <p>Open the address shown on the QR in the app, or press <b>l</b> there to publish a
     fresh one. A share is revoked the moment you stop it.</p>
</main>
</body>
</html>`
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot)
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Compact size label for the phone page (no dependencies, no locale drift). */
function humanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'unknown size'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}


/**
 * Self-contained phone page.
 *
 * Deliberately dependency-free: no framework, no build step, no external
 * request. It is a web player first (tap once to satisfy the mobile autoplay
 * rule) and a hand-off to VLC second, for containers — mkv, HEVC, AC3 — a
 * mobile browser refuses to decode. Nothing here saves the file: playback is
 * an ordinary HTTP Range stream from the computer.
 */export function renderPhonePage(info: {
  fileName: string
  fileSize: number
  mediaPath: string
  /** Fragmented-MP4 live remux, when ffmpeg can supply one for this file. */
  livePath?: string | null
  /** Token-scoped beacon the page posts its playback clock to. */
  tickPath?: string | null
  /** Where to start playback (mirroring a desktop player mid-film). */
  startAtSecs?: number | null
}): string {
  const name = escapeHtml(info.fileName)
  const size = humanBytes(info.fileSize)
  const mediaJson = JSON.stringify(info.mediaPath)
  const tickJson = JSON.stringify(info.tickPath ?? '')
  const startJson = JSON.stringify(info.startAtSecs ?? 0)
  const playable = browserPlayable(info.fileName)
  // Only containers the browser cannot demux need the remux; an MP4 must not
  // be pushed through ffmpeg for no reason.
  const livePath = playable ? null : (info.livePath ?? null)
  const ext = extOf(info.fileName).replace(/^\./, '').toUpperCase()
  const opening = playable
    ? 'A stalled opening second is normal — the pieces are still arriving.'
    : livePath
      ? 'Remuxed live for this phone — the video is copied untouched and the audio converted to AAC. Seeking is not available.'
      : `${ext || 'This'} files do not play in a mobile browser — use VLC, or copy the link into Infuse or nPlayer.`
  // A browser that cannot decode the container must not even fetch it: a
  // hidden <video> still downloads, which burns swarm bandwidth and drags the
  // turbo window onto a file the phone will never show. The src is attached
  // only when there is something the phone can actually play, or when the user
  // explicitly asks the browser to try.
  const playback = livePath ?? info.mediaPath
  const inline = playable || livePath !== null
  const videoSrc = inline ? ` src="${playback}"` : ''
  const videoTag =
    `<video id="player"${videoSrc} controls${inline ? ' autoplay' : ''} playsinline` +
    ` webkit-playsinline preload="auto"${inline ? '' : ' hidden'}></video>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0f14">
<title>${name} · torrential</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; background: #0b0f14; color: #e6edf3;
  font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
main { min-height: 100vh; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 14px; padding: 16px; }
video { width: 100%; max-width: 960px; max-height: 68vh; background: #000; border-radius: 12px;
  box-shadow: 0 10px 40px rgba(0,0,0,.55); }
#tap { position: fixed; left: 50%; top: 38%; transform: translate(-50%, -50%); z-index: 2;
  border: 0; border-radius: 999px; padding: 14px 26px; font-size: 17px; font-weight: 600;
  color: #04120c; background: #6ee7a8; box-shadow: 0 8px 24px rgba(0,0,0,.5); }
#tap[hidden] { display: none; }
.state { width: 100%; max-width: 960px; font-size: 13px; color: #8b98a5;
  font-variant-numeric: tabular-nums; }
.state.warn { color: #ff7b72; }
.hint.warn { color: #ff7b72; }
.meta { width: 100%; max-width: 960px; display: flex; flex-direction: column; gap: 6px; }
.name { font-weight: 600; word-break: break-word; }
.sub, .hint { color: #8b98a5; font-size: 13px; }
.note { color: #f0c674; font-size: 13px; }
.note.warn { color: #ff7b72; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; }
.btn { appearance: none; border: 1px solid #2b333d; border-radius: 10px; padding: 11px 16px;
  font-size: 14px; font-weight: 600; text-decoration: none; color: #e6edf3; background: #161d25; }
.btn.primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
.hint { margin: 8px 0 0; }
</style>
</head>
<body>
<main>
  ${videoTag}
  <button id="tap" type="button"${playable ? '' : ' hidden'}>▶ tap to play</button>
  <div class="meta">
    <div class="name">${name}</div>
    <div class="sub">${size} · streaming from your computer over Wi-Fi</div>
    <div class="note" id="note">${opening}</div>
    <div class="state" id="state">starting — waiting for the first bytes from your computer</div>
    <div class="actions">
      <a id="vlc" class="btn primary" href="#" rel="noreferrer">Open in VLC</a>
      <button id="copy" class="btn" type="button">Copy stream link</button>
      ${playable || livePath ? '' : '<button id="try" class="btn" type="button">Try in this browser</button>'}
      <button id="retry" class="btn" type="button" hidden>Reload stream</button>
    </div>
    ${playable ? '' : '<p class="hint warn">Still black? HEVC and XviD video cannot be decoded by any phone browser — tap Open in VLC, or copy the link into Infuse or nPlayer.</p>'}
    <p class="hint">Nothing is saved on this phone. The file streams from the computer until you close this page.</p>
  </div>
</main>
<script>
(function () {
  var MEDIA = ${mediaJson};
  var video = document.getElementById('player');
  var tap = document.getElementById('tap');
  var note = document.getElementById('note');
  var state = document.getElementById('state');
  var retry = document.getElementById('retry');
  var raw = location.origin + MEDIA;
  var TICK = ${tickJson};
  var START = ${startJson};
  var lastTick = 0;
  var ua = navigator.userAgent;
  var vlc = document.getElementById('vlc');
  var tryBtn = document.getElementById('try');

  if (/Android/i.test(ua)) {
    vlc.textContent = 'Open in a player';
    vlc.href = 'intent://' + location.host + MEDIA +
      '#Intent;scheme=http;type=video/*;action=android.intent.action.VIEW;end';
  } else if (/iPad|iPhone|iPod/i.test(ua)) {
    vlc.href = 'vlc-x-callback://x-callback-url/stream?url=' + encodeURIComponent(raw);
  } else {
    vlc.hidden = true;
  }

  function setState(text, warn) {
    state.textContent = text;
    state.className = warn ? 'state warn' : 'state';
  }

  function clock(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    var total = Math.floor(seconds);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    return (h > 0 ? h + ':' + (m < 10 ? '0' : '') + m : String(m)) + ':' + (s < 10 ? '0' : '') + s;
  }

  function bufferedAhead() {
    var ahead = 0;
    try {
      for (var i = 0; i < video.buffered.length; i++) {
        var from = video.buffered.start(i);
        var to = video.buffered.end(i);
        if (from <= video.currentTime && to >= video.currentTime) ahead = to - video.currentTime;
      }
    } catch (err) {}
    return ahead;
  }

  function hideTap() { tap.hidden = true; }
  tap.addEventListener('click', function () {
    hideTap();
    video.play().catch(function () {});
  });

  // Playback clock → the computer. One tiny beacon every few seconds is what
  // makes the switchback resume on the same frame instead of at 0:00.
  function tick(force) {
    if (!TICK) return;
    var now = Date.now();
    if (!force && now - lastTick < 4000) return;
    if (!isFinite(video.currentTime)) return;
    lastTick = now;
    var d = isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    try {
      fetch(TICK + '?p=' + video.currentTime.toFixed(2) + '&d=' + d.toFixed(2) +
        '&s=' + (video.paused ? 0 : 1), { cache: 'no-store', keepalive: true })
        .catch(function () {});
    } catch (err) {}
  }

  // Mirrored mid-film: jump to the desktop player's position once the media
  // knows its own duration. Silently ignored for a live remux (no duration).
  video.addEventListener('loadedmetadata', function () {
    if (!START || START <= 0) return;
    if (!isFinite(video.duration) || video.duration <= START + 5) return;
    try { video.currentTime = START; } catch (err) {}
  });

  // Live feedback: without this the page was a black rectangle that said
  // nothing, so "buffers forever" could not be told apart from "working".
  function report() {
    var known = isFinite(video.duration) && video.duration > 0;
    if (!known && video.currentTime > 0.5) {
      // A live remux has no duration and cannot be seeked.
      setState('playing ' + clock(video.currentTime) + ' · live remux, no seeking');
      return;
    }
    if (!known) {
      setState('starting — the first pieces are still arriving from the swarm');
      return;
    }
    setState('playing ' + clock(video.currentTime) + ' / ' + clock(video.duration) +
      ' · ' + Math.round(bufferedAhead()) + 's buffered ahead');
  }

  video.addEventListener('playing', function () {
    hideTap();
    retry.hidden = true;
    if ('wakeLock' in navigator) navigator.wakeLock.request('screen').catch(function () {});
    report();
    tick(true);
  });
  video.addEventListener('timeupdate', function () {
    if (!video.paused) {
      report();
      tick(false);
    }
  });
  video.addEventListener('pause', function () { tick(true); });
  window.addEventListener('pagehide', function () { tick(true); });
  video.addEventListener('waiting', function () {
    setState('buffering — your computer is still pulling this part from the swarm');
  });
  video.addEventListener('stalled', function () {
    setState('stalled — no data right now; the swarm may be slow', true);
    retry.hidden = false;
  });
  video.addEventListener('error', function () {
    hideTap();
    note.textContent = 'This browser cannot decode the file — open it in a player instead.';
    note.className = 'note warn';
    setState('the player gave up — reload the stream, or open the link in VLC', true);
    retry.hidden = false;
  });

  retry.addEventListener('click', function () {
    retry.hidden = true;
    note.textContent = 'Reconnecting to your computer…';
    note.className = 'note';
    setState('reconnecting…');
    video.load();
    video.play().catch(function () {});
  });

  document.getElementById('copy').addEventListener('click', function () {
    var button = this;
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(raw).then(function () {
      button.textContent = 'Copied';
      setTimeout(function () { button.textContent = 'Copy stream link'; }, 1600);
    }).catch(function () {});
  });

  if (tryBtn) {
    // Some Android builds decode H.264 inside MKV — let the user find out
    // instead of hiding the player behind a rule. The source only starts
    // transferring now, so a container the phone cannot play never pulls
    // pieces away from the desktop player.
    tryBtn.addEventListener('click', function () {
      video.hidden = false;
      tap.hidden = false;
      tryBtn.hidden = true;
      if (!video.getAttribute('src')) video.setAttribute('src', MEDIA);
      video.load();
      video.play().catch(function () {});
    });
  }

  setTimeout(function () { if (!video.paused) hideTap(); }, 500);
})();
</script>
</body>
</html>`
}

function reqless(res: ServerResponse): boolean {
  // HEAD responses must not carry a body; end() after headers only.
  return res.req?.method === 'HEAD'
}

function findFileByPath(torrent: TurboTorrent, filePath: string): TurboFile | null {
  const wanted = filePath.replace(/\\/g, '/')
  const files = torrent.files ?? []
  const exact = files.find(f => (f.path ?? '').replace(/\\/g, '/') === wanted)
  if (exact) return exact
  const lower = wanted.toLowerCase()
  return files.find(f => (f.path ?? '').replace(/\\/g, '/').toLowerCase() === lower) ?? null
}
