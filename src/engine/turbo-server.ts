import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { isLoopbackAddress } from '../utils/lan.js'
import { browserPlayable } from '../utils/media.js'
import { parseTvTitle, scopeLabel } from '../utils/tv.js'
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

/**
 * What the app says comes after the episode the phone is watching.
 *
 * `start` is the app's own "play the next episode" action; the server never
 * resolves torrents itself, it only relays the request from the page. It must
 * not throw.
 */
export interface PhoneNext {
  /** Short badge for the next episode ("S01E02"), also used in the countdown. */
  label: string
  /** Release title, for the "up next" card. */
  title?: string | null
  /** Ask the app to start it. */
  start: () => void
}

/**
 * Where the page continues after auto-advance.
 *
 * The next episode is a new stream, hence a new token, port and file — the old
 * page adopts these URLs in place, so the phone keeps the same document (and
 * the autoplay permission that the first tap gave it) instead of navigating.
 */
export interface PhoneHandoff {
  pageUrl: string
  /** What the next page should play inline: the file, or its live remux. */
  playUrl: string | null
  tickUrl: string | null
  label: string
  title: string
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

/** How long a remote read still counts as "the phone is here". */
export const REMOTE_LEAD_MS = 20_000

/**
 * Which reader the piece window should follow.
 *
 * `selectPlayhead` answers "who is behind?", which is the right question for a
 * desktop player that probes the end of the file. It is the wrong question for
 * a phone: a paused range request left open at an earlier byte answers
 * "earlier" for the whole idle window while the phone is minutes ahead. The
 * window then spends its priority on bytes behind the film, and the pieces the
 * phone is about to need are fetched at spare bandwidth — which the viewer sees
 * as playback starting and stopping every few seconds.
 *
 * A fresh remote read is the best evidence of where the film actually is, so it
 * wins whenever it is ahead of the connection minimum. Exported for the tests.
 */
export function leadPlayhead(
  connectionPlayhead: number | null,
  remote: { position: number | null; lastActivity: number | null },
  now: number,
  leadMs = REMOTE_LEAD_MS
): number | null {
  const position = remote.position
  const fresh =
    position !== null &&
    remote.lastActivity !== null &&
    now - remote.lastActivity <= leadMs
  if (fresh && (connectionPlayhead === null || position > connectionPlayhead)) return position
  return connectionPlayhead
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
  /**
   * The app's next-episode hook, read at request time so the label and the
   * torrent always describe the episode streaming NOW, not the one that was
   * live when the share started.
   */
  private phoneNext: (() => PhoneNext | null) | null = null
  /** Filled in once the next stream is live; the page polls /next for it. */
  private phoneHandoff: PhoneHandoff | null = null
  /** Called once the page reports it took the hand-off (the old stream can stop). */
  private onHandoffAcked: (() => void) | null = null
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
    this.phoneNext = null
    this.phoneHandoff = null
    this.onHandoffAcked = null
    this.stopRemux()
    this.resetRemoteTelemetry()
  }

  /**
   * Tell the page what follows, and how to ask for it. Null at the end of a
   * season (or for a movie) — the page then just says the film finished.
   */
  setPhoneNext(next: (() => PhoneNext | null) | null): void {
    this.phoneNext = next
  }

  /** What follows the current episode, or null at the end of a season. */
  private currentNext(): PhoneNext | null {
    if (!this.phoneNext) return null
    try {
      return this.phoneNext() ?? null
    } catch {
      return null
    }
  }

  /**
   * Point the current page at the next episode's stream. `onAcked` fires when
   * the phone confirms it switched, which is the moment the old engine can go.
   */
  setPhoneHandoff(handoff: PhoneHandoff | null, onAcked?: () => void): void {
    this.phoneHandoff = handoff
    if (onAcked) this.onHandoffAcked = onAcked
  }

  /** Absolute URL of the shared media file (what the phone's <video> reads). */
  get shareMediaUrl(): string | null {
    if (!this.shareToken || !this.shareHost || !this.file) return null
    const ext = extOf(this.file.path || this.file.name)
    return `http://${this.shareHost}:${this.port}/p/${this.shareToken}/media${ext}`
  }

  /** Absolute URL of the live remux, or null when no plan is configured. */
  get shareLiveUrl(): string | null {
    if (!this.shareToken || !this.shareHost || !this.remux || !this.file) return null
    return `http://${this.shareHost}:${this.port}/p/${this.shareToken}/live.mp4`
  }

  /** What the next page can actually play inline (file, else its remux). */
  get sharePlayUrl(): string | null {
    if (!this.file) return null
    if (browserPlayable(this.file.path || this.file.name)) return this.shareMediaUrl
    return this.shareLiveUrl
  }

  /** Absolute URL of the token-scoped playback beacon. */
  get shareTickUrl(): string | null {
    if (!this.shareToken || !this.shareHost) return null
    return `http://${this.shareHost}:${this.port}/p/${this.shareToken}/tick`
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
        if (leaf === 'next') {
          this.serveNext(req, res)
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
        nextPath: token ? `/p/${token}/next` : null,
        nextLabel: this.currentNext()?.label ?? null,
        nextTitle: this.currentNext()?.title ?? null,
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
   * The next-episode endpoint behind the phone page.
   *
   * GET  /p/<token>/next          → what follows (`available`, `label`) and,
   *                                 once it is live, where it lives (`handoff`).
   * GET  /p/<token>/next?play=1   → ask the app to start it.
   * GET  /p/<token>/next?ack=1    → the page took the new stream; stop the old one.
   *
   * Token-scoped like everything else on the share, so the LAN gate keeps
   * refusing every other route.
   */
  private serveNext(req: IncomingMessage, res: ServerResponse): void {
    let query = ''
    try {
      query = new URL(req.url ?? '/', 'http://local').search.slice(1)
    } catch {
      query = ''
    }
    const params = new URLSearchParams(query)

    if (params.has('ack')) {
      const ack = this.onHandoffAcked
      this.onHandoffAcked = null
      try {
        ack?.()
      } catch {
        /* the app decides what to do with a failure; the page is unaffected */
      }
    }

    const next = this.currentNext()
    let started = false
    let error: string | null = null
    if (params.has('play') && !this.phoneHandoff) {
      if (next) {
        started = true
        try {
          next.start()
        } catch (err) {
          started = false
          error = err instanceof Error ? err.message : String(err)
        }
      } else {
        error = 'nothing queued after this episode'
      }
    }

    const payload = Buffer.from(
      JSON.stringify({
        available: next !== null,
        label: next?.label ?? null,
        title: next?.title ?? null,
        started,
        error,
        handoff: this.phoneHandoff
      }),
      'utf8'
    )
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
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
    const playhead = leadPlayhead(
      selectPlayhead(this.connections.values(), Date.now()),
      { position: this.remotePlayheadByte, lastActivity: this.remoteLastReadAt },
      Date.now()
    )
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

    // A window measured in seconds of *swarm* speed is not the same as seconds
    // of film: a 0.3 MB/s swarm with a 1.2 MB/s video gives a 9 MB window, and
    // a phone that is further ahead than that sits outside its own read-ahead.
    // Covering windowSecs of measured playback as well keeps the reader inside
    // the window however slow the swarm is.
    const windowSecs = this.opts.windowSecs ?? 30
    const bySpeed = Math.round((this.speedEwma ?? 0) * windowSecs)
    const byPlayback = Math.round((this.velocityEwma ?? 0) * windowSecs)
    const winBytes = CLAMP(Math.max(bySpeed, byPlayback), 8 * MB, 192 * MB)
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
 * Self-contained phone page — a small cinema player in the liquid-glass idiom
 * of IINA and macOS 26.
 *
 * Deliberately dependency-free: no framework, no build step, no external
 * request, no web fonts, no raster images. The glass is four CSS layers — a
 * tint on the element, frost + saturation on :before, a refracted backdrop
 * through one inline SVG displacement filter plus a screen-blended sheen on
 * :after — and it covers only the two control bars, which hide themselves
 * while a film plays. A full-screen backdrop-filter would re-sample every
 * decoded frame on the phone's GPU, which is the cost this page exists to
 * avoid.
 *
 * It is a web player first (tap once to satisfy the mobile autoplay rule) and
 * a hand-off to VLC second, for containers — mkv, HEVC, AC3 — a mobile browser
 * refuses to decode. Nothing here saves the file: playback is an ordinary HTTP
 * Range stream from the computer.
 */
export function renderPhonePage(info: {
  fileName: string
  fileSize: number
  mediaPath: string
  /** Fragmented-MP4 live remux, when ffmpeg can supply one for this file. */
  livePath?: string | null
  /** Token-scoped beacon the page posts its playback clock to. */
  tickPath?: string | null
  /** Token-scoped endpoint that offers the next episode. */
  nextPath?: string | null
  /** Badge of the episode that follows (null = nothing queued). */
  nextLabel?: string | null
  /** Release title of the episode that follows. */
  nextTitle?: string | null
  /** Where to start playback (mirroring a desktop player mid-film). */
  startAtSecs?: number | null
}): string {
  const name = escapeHtml(info.fileName)
  const scope = parseTvTitle(info.fileName).scope
  const badgeText = scope ? escapeHtml(scopeLabel(scope)) : ''
  const nextJson = JSON.stringify(info.nextPath ?? '')
  const nextLabelJson = JSON.stringify(info.nextLabel ?? '')
  const nextTitleJson = JSON.stringify(info.nextTitle ?? '')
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
  const liveJson = livePath ? 'true' : 'false'
  // crossorigin: the next episode arrives on a different port (a different
  // origin), and the glass renderer needs clean frames to draw into its
  // texture. The server already answers every media route with CORS.
  const videoTag =
    `<video id="player"${videoSrc}${inline ? ' autoplay' : ''} crossorigin="anonymous" playsinline webkit-playsinline` +
    ` preload="auto"${inline ? '' : ' hidden'}></video>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#05070a">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>${name} · torrential</title>
<style>
:root{
  color-scheme:dark;
  --ink:#f4f7fb;
  --dim:rgba(244,247,251,.58);
  --edge:rgba(255,255,255,.16);
  --mint:#6ee7a8;
  --r:22px;
  --ease:cubic-bezier(.22,.61,.36,1);
}
*{box-sizing:border-box}
html{height:100%}
body{min-height:100%;margin:0;background:#05070a;color:var(--ink);letter-spacing:.005em;
  touch-action:manipulation;-webkit-user-select:none;user-select:none;
  font:15px/1.42 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  -webkit-text-size-adjust:100%;-webkit-tap-highlight-color:transparent;overscroll-behavior:none}
body:not(.handoff){overflow:hidden}
:focus-visible{outline:2px solid rgba(110,231,168,.9);outline-offset:2px}
.lens-defs{position:absolute;width:0;height:0;overflow:hidden;pointer-events:none}
.stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
  background:
    radial-gradient(70% 48% at 12% 18%,rgba(96,165,250,.34),rgba(96,165,250,0) 70%),
    radial-gradient(60% 44% at 88% 12%,rgba(240,171,252,.26),rgba(240,171,252,0) 72%),
    radial-gradient(75% 52% at 78% 88%,rgba(34,211,238,.28),rgba(34,211,238,0) 72%),
    radial-gradient(65% 50% at 15% 85%,rgba(251,146,60,.20),rgba(251,146,60,0) 72%),
    radial-gradient(130% 92% at 50% -12%,#101a23 0%,#080c11 52%,#04070a 100%)}
.ambient{position:absolute;inset:0;z-index:0;width:100%;height:100%;pointer-events:none;
  display:none;opacity:.82}
body.liquid .ambient{display:block}
video{position:relative;z-index:1;width:100%;height:100%;object-fit:contain;
  background:transparent;display:block}
video[hidden]{display:none}
.glass-layer{position:absolute;inset:0;z-index:2;width:100%;height:100%;pointer-events:none;display:none}
body.liquid .glass-layer{display:block}

/* ── liquid glass ────────────────────────────────────────────────────────
   Tint on the element, frost + saturation on :before, refraction + sheen on
   :after. The displacement is Chromium-only (WebKit 245510; Firefox drops the
   whole declaration), so the frosted layer is a separate pseudo-element: a
   browser that ignores url(#lens) still gets glass, never a blank panel. */
.pane{position:relative;border-radius:var(--r);border:1px solid rgba(255,255,255,.20);
  background:rgba(9,13,18,.62);
  box-shadow:0 18px 40px rgba(0,0,0,.52),
    inset 0 0 0 1px rgba(255,255,255,.45),
    inset 0 1px 0 rgba(255,255,255,.80),
    inset 1px 0 0 rgba(255,120,180,.35),
    inset -1px 0 0 rgba(90,190,255,.35)}
.pane>*{position:relative;z-index:2}
.pane::before,.pane::after{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none}
/* No isolation or transform on .pane: either would make it a backdrop root and
   the frost would sample an empty layer instead of the film behind it.

   Two declarations, on purpose: an engine that cannot reference an SVG filter
   from backdrop-filter drops the second and keeps the frosted one. The ORDER
   inside the value is the whole effect — the lens runs on the sharp backdrop
   and the blur follows. Blurring first and bending afterwards moves an image
   that is already smooth, which reads as a flat block instead of glass. */
.pane::before{z-index:0;
  background:linear-gradient(180deg,rgba(255,255,255,.20),rgba(255,255,255,.07) 38%,rgba(6,10,14,.34) 100%);
  -webkit-backdrop-filter:blur(16px) saturate(180%);
  backdrop-filter:blur(16px) saturate(180%);
  -webkit-backdrop-filter:url(#lens) blur(8px) saturate(195%) brightness(107%);
  backdrop-filter:url(#lens) blur(8px) saturate(195%) brightness(107%)}
/* Specular: a corner window reflection plus a diagonal sheen. */
/* Specular (a window reflection at the top-left), a diagonal sheen, and a
   static grain: over a dark scene the texture is what says "material" rather
   than "dark box", and a tiled SVG pattern costs nothing per frame. */
.pane::after{z-index:1;
  background-image:radial-gradient(38% 120% at 18% -10%,rgba(255,255,255,.55),rgba(255,255,255,0) 70%),
    linear-gradient(146deg,rgba(255,255,255,.16) 0%,rgba(255,255,255,.04) 22%,rgba(255,255,255,0) 50%),
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2'/%3E%3C/filter%3E%3Crect width='120' height='120' filter='url(%23n)' opacity='0.30'/%3E%3C/svg%3E");
  background-size:auto, auto, 120px 120px;
  background-repeat:no-repeat, no-repeat, repeat;
  opacity:.7}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
  .pane{background:rgba(9,13,18,.86)}
}
@media (prefers-reduced-transparency:reduce){
  .pane{background:rgba(9,13,18,.92)}
  .pane::before,.pane::after{background:none;
    -webkit-backdrop-filter:none;backdrop-filter:none}
}
@media (prefers-reduced-motion:reduce){
  .chrome,.toast,.next-bar span{transition:none}
}

/* WebGL live: the canvas draws every pane, so the CSS layers step aside. */
body.liquid [data-glass]{background:transparent;border-color:transparent;box-shadow:none}
body.liquid #tap{color:var(--ink);background:transparent;border-color:transparent;box-shadow:none}
body.liquid .pane::before,body.liquid .pane::after{content:none;display:none}
body.liquid .toast{-webkit-backdrop-filter:none;backdrop-filter:none}
/* Clearer glass shows more film, so secondary text gets more weight and the
   content over the sheet, toast, next card and icons gets a shadow to stay
   readable. */
body.liquid{--dim:rgba(244,247,251,.74)}
body.liquid .icon svg,body.liquid #tap svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.55))}
body.liquid .toast,body.liquid .sheet h2,body.liquid .sheet .note,body.liquid .sheet .hint,body.liquid .sheet .btn:not(.primary),body.liquid .next-kicker,body.liquid .next-title,body.liquid .next .btn:not(.primary){text-shadow:0 1px 3px rgba(0,0,0,.6)}
/* Adaptive glass: small panes switch to dark ink over a bright backdrop. */
.is-light{--ink:#0b1116;--dim:rgba(11,17,22,.62);color:#0b1116}
.is-light .titles,.controls.is-light{text-shadow:0 1px 2px rgba(255,255,255,.28)}
.is-light .icon:hover{background:rgba(0,0,0,.08)}
.is-light .rail{background:rgba(0,0,0,.16)}
.is-light .buf{background:rgba(0,0,0,.24)}
.is-light .progress{background:linear-gradient(90deg,#25a36b,#15803d)}
#dock.is-light .state{color:rgba(11,17,22,.74);text-shadow:0 1px 2px rgba(255,255,255,.32)}
body.liquid .is-light .icon svg,body.liquid #tap.is-light svg{filter:none}
.is-light .badge{background:rgba(0,0,0,.08);border-color:rgba(0,0,0,.14);color:#0b5d3b}
.badge{flex:none;font-size:10.5px;font-weight:700;letter-spacing:.08em;padding:5px 8px;
  border-radius:9px;border:1px solid rgba(255,255,255,.22);
  background:rgba(255,255,255,.10);color:#d8fce9}
.badge[hidden]{display:none}

/* ── up next: the Netflix move, without leaving the page ── */
.next{position:absolute;z-index:4;left:50%;transform:translateX(-50%);
  bottom:calc(max(14px,env(safe-area-inset-bottom)) + 84px);
  width:min(420px,calc(100vw - 24px));padding:15px 15px 13px;
  display:flex;flex-direction:column;gap:9px}
.next[hidden]{display:none}
.next-kicker{margin:0;font-size:10.5px;letter-spacing:.11em;text-transform:uppercase;
  color:var(--dim)}
.next-kicker b{color:var(--ink);font-variant-numeric:tabular-nums}
.next-title{margin:0;font-size:14.5px;font-weight:600;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.next-bar{height:3px;border-radius:999px;background:rgba(255,255,255,.14);overflow:hidden}
.next-bar span{display:block;height:100%;width:0;border-radius:999px;
  background:linear-gradient(90deg,#8af3bb,var(--mint));transition:width .95s linear}
.next .actions{margin-top:2px}

/* ── chrome: everything that fades away while the film plays ── */
/* Slide, don't fade: an ancestor at opacity < 1 becomes a backdrop root, so
   the frost would drop out mid-fade and flash flat. Moving the whole bar
   keeps the glass intact while it leaves. */
.chrome{position:absolute;z-index:20;transition:transform .32s var(--ease),opacity .32s var(--ease),color .22s var(--ease)}
.is-idle #top{transform:translateY(calc(-100% - 80px));pointer-events:none}
.is-idle #dock{transform:translateY(calc(100% + 80px));pointer-events:none}
.is-idle .scrim{opacity:0}
.scrim{inset:0;z-index:1;pointer-events:none;
  background:linear-gradient(180deg,rgba(0,0,0,.5) 0%,rgba(0,0,0,0) 22%,rgba(0,0,0,0) 68%,rgba(0,0,0,.58) 100%)}

#top{top:max(12px,env(safe-area-inset-top));left:max(12px,env(safe-area-inset-left));
  right:max(12px,env(safe-area-inset-right));z-index:20;display:flex;align-items:center;
  gap:10px;padding:10px 8px 10px 14px;border-radius:18px}
.titles{flex:1;min-width:0}
.name{font-size:13.5px;font-weight:600;letter-spacing:.01em;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis}
.sub{margin-top:1px;font-size:11px;color:var(--dim);letter-spacing:.06em;text-transform:uppercase;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

#dock{z-index:20;left:0;right:0;bottom:max(14px,env(safe-area-inset-bottom));
  padding:0 max(12px,env(safe-area-inset-left)) 0 max(12px,env(safe-area-inset-right));
  display:flex;flex-direction:column;align-items:center;gap:9px}
.controls{display:flex;align-items:center;gap:8px;width:min(620px,100%);padding:7px 10px 7px 12px}
.icon{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--ink);
  width:38px;height:38px;border-radius:12px;display:grid;place-items:center;padding:0;
  cursor:pointer;transition:background .16s var(--ease),transform .16s var(--ease)}
.icon:hover{background:rgba(255,255,255,.1)}
.icon:active{transform:scale(.94)}
.icon svg{width:19px;height:19px}
.icon svg.fill{fill:currentColor;stroke:none}
.icon svg.line{fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.i-pause{display:none}
.is-playing .i-pause{display:block}
.is-playing .i-play{display:none}
.time{font-size:11.5px;color:var(--dim);font-variant-numeric:tabular-nums;min-width:34px;
  text-align:center;letter-spacing:.02em}
.titles,.controls{text-shadow:0 1px 3px rgba(0,0,0,.45)}
.track{position:relative;flex:1;height:30px;display:flex;align-items:center;
  touch-action:none;cursor:pointer}
.rail{position:relative;width:100%;height:5px;border-radius:999px;
  background:rgba(255,255,255,.16);overflow:hidden}
.buf,.progress{position:absolute;inset:0 auto 0 0;width:0;border-radius:999px}
.buf{background:rgba(255,255,255,.26)}
.progress{background:linear-gradient(90deg,#8af3bb,var(--mint))}
.knob{position:absolute;top:50%;left:0;width:13px;height:13px;margin:-6.5px 0 0 -6.5px;
  border-radius:50%;background:#fff;box-shadow:0 1px 8px rgba(0,0,0,.55),0 0 0 1px rgba(0,0,0,.25);
  opacity:0;transform:scale(.7);transition:opacity .18s var(--ease),transform .18s var(--ease)}
.track:hover .knob,.track.is-drag .knob{opacity:1;transform:scale(1)}
.track[aria-disabled=true] .knob{display:none}
.track[aria-disabled=true] .rail{opacity:.45}
.state{margin:0;font-size:11px;letter-spacing:.02em;color:var(--dim);text-align:center;
  text-shadow:0 1px 4px rgba(0,0,0,.8);max-width:min(620px,92vw)}
.state.warn{color:#ff9f96}

#tap{z-index:20;left:50%;top:50%;transform:translate(-50%,-50%);width:88px;height:88px;
  border-radius:50%;border:1px solid rgba(255,255,255,.65);padding:0;display:grid;
  place-items:center;color:#04170f;background:rgba(255,255,255,.86);cursor:pointer;
  box-shadow:0 14px 36px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.9)}
#tap svg{width:30px;height:30px;margin-left:3px;fill:currentColor;stroke:none}
#tap[hidden]{display:none}

/* Double-tap seek feedback: a small pane that says what just happened. */
.toast{position:absolute;left:50%;top:38%;z-index:30;transform:translate(-50%,-6px) scale(.96);
  padding:10px 16px;border-radius:18px;border:1px solid var(--edge);
  background:rgba(10,14,19,.62);color:var(--ink);font-size:13px;font-weight:600;
  letter-spacing:.02em;opacity:0;pointer-events:none;
  -webkit-backdrop-filter:blur(10px) saturate(160%);
  backdrop-filter:blur(10px) saturate(160%);
  transition:opacity .18s var(--ease),transform .18s var(--ease)}
.toast.show{opacity:1;transform:translate(-50%,0) scale(1)}
.toast[hidden]{display:none}

.sheet{position:absolute;z-index:25;left:50%;bottom:calc(max(14px,env(safe-area-inset-bottom)) + 76px);
  transform:translateX(-50%);width:min(440px,calc(100vw - 24px));padding:18px 18px 16px;border-radius:26px;
  display:flex;flex-direction:column;gap:11px;max-height:78vh;overflow:auto;
  -webkit-overflow-scrolling:touch}
.sheet[hidden]{display:none}
.sheet h2{margin:0;font-size:15px;font-weight:600;letter-spacing:.01em}
body.handoff{overflow:auto}
body.handoff .sheet{top:50%;bottom:auto;transform:translate(-50%,-50%);
  width:min(430px,calc(100vw - 28px))}
body.handoff #dock,body.handoff #tap,body.handoff #more{display:none}
body.handoff .scrim{background:radial-gradient(70% 60% at 50% 50%,rgba(0,0,0,.55),rgba(0,0,0,.82))}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;
  justify-content:center;min-height:44px;padding:11px 15px;border-radius:14px;
  border:1px solid var(--edge);background:rgba(255,255,255,.09);color:var(--ink);
  font:inherit;font-size:13.5px;font-weight:600;text-decoration:none;cursor:pointer;
  transition:background .16s var(--ease),transform .16s var(--ease)}
.btn:hover{background:rgba(255,255,255,.15)}
.btn:active{transform:scale(.98)}
.btn.primary{background:var(--mint);border-color:transparent;color:#04241a}
.btn.primary:hover{background:#86f4be}
.note{margin:0;font-size:12.5px;line-height:1.4;color:rgba(242,205,132,.95)}
.note.warn{color:#ff9f96}
.hint{margin:0;font-size:11.5px;line-height:1.45;color:var(--dim)}
button[hidden]{display:none}
</style>
</head>
<body class="${inline ? 'inline' : 'handoff'}">
<svg class="lens-defs" width="0" height="0" aria-hidden="true" focusable="false">
  <filter id="lens" x="-14%" y="-14%" width="128%" height="128%" color-interpolation-filters="sRGB">
    <feTurbulence type="fractalNoise" baseFrequency="0.014 0.021" numOctaves="2" seed="9" result="bend"/>
    <feGaussianBlur in="bend" stdDeviation="1.2" result="soft"/>
    <feDisplacementMap in="SourceGraphic" in2="soft" scale="46" xChannelSelector="R" yChannelSelector="G"/>
  </filter>
</svg>
<main class="stage" id="stage">
  <canvas class="ambient" id="ambient" aria-hidden="true"></canvas>
  ${videoTag}
  <canvas class="glass-layer" id="glass" aria-hidden="true"></canvas>
  <div class="scrim chrome" aria-hidden="true"></div>
  <div class="toast" id="toast" aria-live="off" data-glass="thick" data-radius="18" data-adaptive="false"></div>

  <header class="chrome pane top" id="top" data-glass="regular" data-corner="capsule">
    <div class="titles">
      <div class="name" id="name">${name}</div>
      <div class="sub" id="sub">${size}${ext ? ` · ${ext}` : ''} · from your computer</div>
    </div>
    <span class="badge" id="badge"${badgeText ? '' : ' hidden'}>${badgeText}</span>
    <button class="icon" id="more" type="button" aria-label="Player options" aria-expanded="${inline ? 'false' : 'true'}">
      <svg class="fill" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18" cy="12" r="1.7"/></svg>
    </button>
  </header>

  <button class="chrome tap" id="tap" type="button" aria-label="Play" data-glass="clear" data-corner="capsule">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.4v13.2L19.6 12z"/></svg>
  </button>

  <div class="chrome dock" id="dock">
    <p class="state" id="state">starting — waiting for the first bytes from your computer</p>
    <div class="pane controls" data-glass="clear" data-corner="capsule">
      <button class="icon" id="play" type="button" aria-label="Play or pause">
        <svg class="fill i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 5.4c0-.9 1-1.4 1.7-.9l9 6.1c.6.4.6 1.4 0 1.8l-9 6.1c-.7.5-1.7 0-1.7-.9z"/></svg>
        <svg class="fill i-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.4" height="14" rx="1.5"/><rect x="13.6" y="5" width="3.4" height="14" rx="1.5"/></svg>
      </button>
      <span class="time" id="cur">0:00</span>
      <div class="track" id="track" role="slider" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">
        <span class="rail"><span class="buf" id="buf"></span><span class="progress" id="fill"></span></span>
        <span class="knob" id="knob"></span>
      </div>
      <span class="time" id="dur">--:--</span>
      <button class="icon" id="full" type="button" aria-label="Fullscreen">
        <svg class="line" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M15 20h5v-5M9 20H4v-5"/></svg>
      </button>
    </div>
  </div>

  <section class="pane next" id="next" hidden aria-live="polite" data-glass="thick" data-radius="22" data-adaptive="false">
    <p class="next-kicker"><span id="next-label">Up next</span> · starting in <b id="next-count">10</b>s</p>
    <p class="next-title" id="next-title"></p>
    <div class="next-bar"><span id="next-bar"></span></div>
    <div class="actions">
      <button id="next-go" class="btn primary" type="button">Play now</button>
      <button id="next-no" class="btn" type="button">Cancel</button>
    </div>
  </section>

  <section class="pane sheet" id="sheet"${inline ? ' hidden' : ''} data-glass="thick" data-radius="26" data-adaptive="false">
    <h2>${inline ? 'Playback' : 'Open in a player'}</h2>
    <p class="note" id="note">${opening}</p>
    <div class="actions">
      <a id="vlc" class="btn primary" href="#" rel="noreferrer">Open in VLC</a>
      <button id="copy" class="btn" type="button">Copy stream link</button>
      ${playable || livePath ? '' : '<button id="try" class="btn" type="button">Try in this browser</button>'}
      <button id="retry" class="btn" type="button" hidden>Reload stream</button>
    </div>
    ${playable ? '' : '<p class="hint">Still black? HEVC and XviD video cannot be decoded by any phone browser — tap Open in VLC, or copy the link into Infuse or nPlayer.</p>'}
    <p class="hint">Nothing is saved on this phone. The file streams from the computer until you close this page.</p>
  </section>
</main>
<script>
(function () {
  var MEDIA = ${mediaJson};
  var TICK = ${tickJson};
  var START = ${startJson};
  var LIVE = ${liveJson};
  var NEXT = ${nextJson};
  var NEXT_LABEL = ${nextLabelJson};
  var NEXT_TITLE = ${nextTitleJson};
  var video = document.getElementById('player');
  var stage = document.getElementById('stage');
  var sheet = document.getElementById('sheet');
  var tap = document.getElementById('tap');
  var more = document.getElementById('more');
  var note = document.getElementById('note');
  var state = document.getElementById('state');
  var play = document.getElementById('play');
  var track = document.getElementById('track');
  var buf = document.getElementById('buf');
  var fill = document.getElementById('fill');
  var knob = document.getElementById('knob');
  var cur = document.getElementById('cur');
  var dur = document.getElementById('dur');
  var retry = document.getElementById('retry');
  var copyBtn = document.getElementById('copy');
  var vlc = document.getElementById('vlc');
  var tryBtn = document.getElementById('try');
  var toast = document.getElementById('toast');
  var raw = location.origin + MEDIA;
  var lastTick = 0;
  var dragging = false;
  var idleTimer = 0;
  var toastTimer = 0;
  var lastTap = 0;
  var tapTimer = 0;
  /* Set by a reload or a player error, so a retry resumes instead of starting
     the film again from 0:00. Kept in memory only: the page promises the phone
     stores nothing. */
  var resumeAt = 0;
  var ua = navigator.userAgent;

  /* Absolute media URL. The next episode can arrive on another port (its own
     stream server), so MEDIA is not always same-origin after a hand-off. */
  function absolute(path) {
    return /^https?:/i.test(path) ? path : location.origin + path;
  }

  function setupLinks() {
    raw = absolute(MEDIA);
    if (/Android/i.test(ua)) {
      vlc.hidden = false;
      vlc.textContent = 'Open in a player';
      // Strip the scheme without a regex: the intent URL wants host/path only.
      var hostPath = raw.split('//')[1] || raw;
      vlc.href = 'intent://' + hostPath +
        '#Intent;scheme=http;type=video/*;action=android.intent.action.VIEW;end';
    } else if (/iPad|iPhone|iPod/i.test(ua)) {
      vlc.hidden = false;
      vlc.href = 'vlc-x-callback://x-callback-url/stream?url=' + encodeURIComponent(raw);
    } else {
      vlc.hidden = true;
    }
  }
  setupLinks();

  function setState(text, warn) {
    if (state.textContent === text) return;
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

  function knownDuration() {
    return isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  }

  function bufferedAhead() {
    var ahead = 0;
    try {
      for (var i = 0; i < video.buffered.length; i++) {
        var from = video.buffered.start(i);
        var to = video.buffered.end(i);
        if (from <= video.currentTime + 0.25 && to >= video.currentTime) ahead = to - video.currentTime;
      }
    } catch (err) {}
    return ahead;
  }

  /* The scrubber is painted from events, never from a rAF loop: timeupdate
     fires a few times a second, which is all a progress bar needs and costs
     nothing while the film plays. */
  function paint() {
    var total = knownDuration();
    var pct = total ? Math.min(1, Math.max(0, video.currentTime / total)) : 0;
    fill.style.width = (pct * 100).toFixed(3) + '%';
    knob.style.left = (pct * 100).toFixed(3) + '%';
    cur.textContent = clock(video.currentTime);
    dur.textContent = total ? clock(total) : 'live';
    track.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
    track.setAttribute('aria-disabled', total ? 'false' : 'true');
    var edge = 0;
    try {
      for (var i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime + 0.25 &&
            video.buffered.end(i) >= video.currentTime) edge = video.buffered.end(i);
      }
    } catch (err) {}
    buf.style.width = total && edge ? Math.min(100, (edge / total) * 100).toFixed(3) + '%' : '0%';
  }

  function sheetOpen() { return !sheet.hidden; }

  function say(text) {
    if (!toast) return;
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove('show'); }, 750);
  }

  function jump(delta) {
    var total = knownDuration();
    if (!total) { say('live stream — no seeking'); return; }
    video.currentTime = Math.max(0, Math.min(total, video.currentTime + delta));
    paint();
    say((delta > 0 ? '+' : '-') + Math.abs(delta) + 's');
    wake();
  }

  /* Android drops the wake lock whenever the tab is hidden, which is exactly
     what a notification does. Ask again when the page comes back. */
  function holdScreen() {
    if (!('wakeLock' in navigator)) return;
    try { navigator.wakeLock.request('screen').catch(function () {}); } catch (err) {}
  }

  function wake() {
    stage.classList.remove('is-idle');
    clearTimeout(idleTimer);
    if (!video.paused && !sheetOpen()) {
      idleTimer = setTimeout(function () {
        if (!video.paused && !sheetOpen() && !dragging) stage.classList.add('is-idle');
      }, 2600);
    }
  }

  function rest() {
    clearTimeout(idleTimer);
    stage.classList.add('is-idle');
  }

  function playVideo() {
    tap.hidden = true;
    wake();
    video.play().catch(function () {});
  }

  /* Start with a cushion rather than on the first frame. A phone that begins
     the moment byte zero arrives then stutters whenever the swarm or the Wi-Fi
     dips; waiting for six seconds of film turns that into one short "buffering"
     and a smooth start. Capped at twelve seconds so a thin swarm still plays. */
  var CUSHION = 6;
  var gate = true;
  var gateUntil = 0;

  function bufferedEdge() {
    var edge = 0;
    try {
      if (video.buffered.length) edge = video.buffered.end(video.buffered.length - 1);
    } catch (err) {}
    return edge;
  }

  function cushionReady() {
    if (LIVE) return true; // a live remux has no duration to cushion against
    if (!knownDuration()) return false; // wait for metadata, not for bytes
    return bufferedEdge() - video.currentTime >= CUSHION;
  }

  function cushionState() {
    var have = Math.max(0, Math.round(bufferedEdge() - video.currentTime));
    setState('buffering — ' + have + 's of ' + CUSHION + 's ready before it starts', true);
  }

  function setSheet(open) {
    sheet.hidden = !open;
    more.setAttribute('aria-expanded', open ? 'true' : 'false');
    wake();
  }

  function fullscreen() {
    var root = document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      if (document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      return;
    }
    if (root.requestFullscreen) root.requestFullscreen().catch(function () {});
    else if (root.webkitRequestFullscreen) root.webkitRequestFullscreen();
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
  }

  function seekTo(clientX) {
    var total = knownDuration();
    if (!total || !track.getBoundingClientRect) return;
    var box = track.getBoundingClientRect();
    var pct = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    video.currentTime = pct * total;
    paint();
  }

  /* Tapping the film does what a phone player does: the first tap brings the
     controls back, the next one pauses, and a double tap either side of the
     screen is a ten-second skip. The single tap waits 240 ms so a double tap
     never fires a pause on the way. */
  stage.addEventListener('click', function (event) {
    var target = event.target;
    var inChrome = false;
    try { inChrome = !!(target.closest && target.closest('#top,#dock,#sheet,#tap')); } catch (err) {}
    if (inChrome) return;
    if (sheetOpen()) { setSheet(false); return; }
    var now = Date.now();
    if (now - lastTap < 300) {
      lastTap = 0;
      clearTimeout(tapTimer);
      jump(event.clientX < (window.innerWidth || 1) / 2 ? -10 : 10);
      return;
    }
    lastTap = now;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(function () {
      if (stage.classList.contains('is-idle')) { wake(); return; }
      if (video.paused) playVideo();
      else rest();
    }, 240);
  });

  tap.addEventListener('click', playVideo);

  play.addEventListener('click', function () {
    if (video.paused) playVideo();
    else { video.pause(); wake(); }
  });

  more.addEventListener('click', function () { setSheet(sheet.hidden); });

  document.getElementById('full').addEventListener('click', function () {
    fullscreen();
    wake();
  });

  track.addEventListener('pointerdown', function (event) {
    if (track.getAttribute('aria-disabled') === 'true') return;
    dragging = true;
    track.classList.add('is-drag');
    if (track.setPointerCapture) { try { track.setPointerCapture(event.pointerId); } catch (err) {} }
    seekTo(event.clientX);
  });
  track.addEventListener('pointermove', function (event) {
    if (dragging) seekTo(event.clientX);
  });
  track.addEventListener('pointerup', function () {
    dragging = false;
    track.classList.remove('is-drag');
    tick(true);
    wake();
  });
  track.addEventListener('pointercancel', function () {
    dragging = false;
    track.classList.remove('is-drag');
  });

  document.addEventListener('keydown', function (event) {
    var key = event.key;
    // Space on a focused button already clicks it; don't toggle twice.
    var tag = (event.target && event.target.tagName) || '';
    if (key === ' ' && (tag === 'BUTTON' || tag === 'A')) return;
    if (key === ' ' || key === 'k') {
      event.preventDefault();
      if (video.paused) playVideo(); else video.pause();
    } else if (key === 'ArrowRight' || key === 'ArrowLeft') {
      event.preventDefault();
      jump(key === 'ArrowRight' ? 10 : -10);
    } else if (key === 'f') {
      fullscreen();
    }
  });

  // Playback clock → the computer. One tiny beacon every few seconds is what
  // makes the switchback resume on the same frame instead of at 0:00.
  function tick(force) {
    if (!TICK) return;
    var now = Date.now();
    if (!force && now - lastTick < 4000) return;
    if (!isFinite(video.currentTime)) return;
    lastTick = now;
    var d = knownDuration();
    try {
      fetch(TICK + '?p=' + video.currentTime.toFixed(2) + '&d=' + d.toFixed(2) +
        '&s=' + (video.paused ? 0 : 1), { cache: 'no-store', keepalive: true })
        .catch(function () {});
    } catch (err) {}
  }

  // Mirrored mid-film: jump to the desktop player's position once the media
  // knows its own duration. Silently ignored for a live remux (no duration).
  // A retry that captured a position wins: reconnecting should not rewind.
  video.addEventListener('loadedmetadata', function () {
    var target = resumeAt || (START > 0 ? START : 0);
    resumeAt = 0;
    paint();
    if (!target) return;
    if (!knownDuration() || knownDuration() <= target + 5) return;
    try { video.currentTime = target; } catch (err) {}
    paint();
  });

  function report() {
    var total = knownDuration();
    if (!total && video.currentTime > 0.5) {
      setState('playing ' + clock(video.currentTime) + ' · live remux, no seeking');
      return;
    }
    if (!total) {
      setState('starting — the first pieces are still arriving from the swarm');
      return;
    }
    var ahead = Math.round(bufferedAhead());
    // Under four seconds left, the line reads as a warning: that is the phone
    // telling the user the swarm (or the link) is behind, not the player.
    setState('playing ' + clock(video.currentTime) + ' / ' + clock(total) +
      ' · ' + ahead + 's buffered ahead', ahead < 4);
  }

  video.addEventListener('play', function () {
    document.body.classList.add('is-playing');
    if (gate && !cushionReady()) {
      if (!gateUntil) gateUntil = Date.now() + 12000;
      if (Date.now() < gateUntil) {
        video.pause();
        cushionState();
        return;
      }
    }
    gate = false;
    wake();
  });
  video.addEventListener('playing', function () {
    tap.hidden = true;
    retry.hidden = true;
    document.body.classList.add('is-playing');
    holdScreen();
    paint();
    report();
    tick(true);
    wake();
  });
  video.addEventListener('timeupdate', function () {
    paint();
    if (!video.paused) {
      report();
      tick(false);
    }
  });
  video.addEventListener('progress', function () {
    paint();
    if (!gate || !gateUntil) return;
    if (!cushionReady() && Date.now() < gateUntil) { cushionState(); return; }
    gate = false;
    tap.hidden = true;
    video.play().catch(function () {});
  });
  video.addEventListener('pause', function () {
    document.body.classList.remove('is-playing');
    paint();
    tick(true);
    wake();
  });
  /* The credits are not the end of the evening: ask the computer what comes
     next and offer it, Netflix style — a ten second countdown, then the next
     episode starts by itself. Nothing is stored on the phone; the queue lives
     in the app on the computer. */
  video.addEventListener('ended', function () {
    document.body.classList.remove('is-playing');
    tap.hidden = false;
    tick(true);
    wake();
    if (!NEXT) {
      setState('finished — tap play to watch again');
      return;
    }
    var finished = 'finished — tap play to watch again';
    try {
      fetch(NEXT, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
        if (j && j.handoff) { adopt(j.handoff); return; }
        if (j && j.available && showNext(j.label, j.title)) return;
        setState(finished);
      }).catch(function () { setState(finished); });
    } catch (err) {
      setState(finished);
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && !video.paused) holdScreen();
  });
  window.addEventListener('pagehide', function () { tick(true); });
  video.addEventListener('waiting', function () {
    setState('buffering — your computer is still pulling this part from the swarm');
  });
  video.addEventListener('stalled', function () {
    setState('stalled — no data right now; the swarm may be slow', true);
    retry.hidden = false;
  });
  video.addEventListener('error', function () {
    resumeAt = isFinite(video.currentTime) ? video.currentTime : resumeAt;
    tap.hidden = true;
    note.textContent = 'This browser cannot decode the file — open it in a player instead.';
    note.className = 'note warn';
    setState('the player gave up — reload the stream, or open the link in VLC', true);
    retry.hidden = false;
    setSheet(true);
  });

  retry.addEventListener('click', function () {
    retry.hidden = true;
    resumeAt = isFinite(video.currentTime) ? video.currentTime : resumeAt;
    note.textContent = 'Reconnecting to your computer…';
    note.className = 'note';
    setState('reconnecting…');
    video.load();
    video.play().catch(function () {});
  });

  copyBtn.addEventListener('click', function () {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(raw).then(function () {
      copyBtn.textContent = 'Copied';
      setTimeout(function () { copyBtn.textContent = 'Copy stream link'; }, 1600);
    }).catch(function () {});
  });

  if (tryBtn) {
    // Some Android builds decode H.264 inside MKV — let the user find out
    // instead of hiding the player behind a rule. The source only starts
    // transferring now, so a container the phone cannot play never pulls
    // pieces away from the desktop player.
    tryBtn.addEventListener('click', function () {
      video.hidden = false;
      document.body.classList.remove('handoff');
      setSheet(false);
      tap.hidden = false;
      tryBtn.hidden = true;
      if (!video.getAttribute('src')) video.setAttribute('src', MEDIA);
      video.load();
      video.play().catch(function () {});
    });
  }

  /* ── up next: the next episode starts by itself ───────────────────────── */
  var nextCard = document.getElementById('next');
  var nextLabelEl = document.getElementById('next-label');
  var nextTitleEl = document.getElementById('next-title');
  var nextCountEl = document.getElementById('next-count');
  var nextBarEl = document.getElementById('next-bar');
  var nextGo = document.getElementById('next-go');
  var nextNo = document.getElementById('next-no');
  var AUTO_SECS = 10;
  var nextLeft = 0;
  var nextTimer = 0;
  var handoffTimer = 0;
  var autoArmed = false;
  var refreshGlass = function () { glassKick(420); };

  function hideNext() {
    clearInterval(nextTimer);
    clearTimeout(handoffTimer);
    autoArmed = false;
    nextCard.hidden = true;
  }

  function showNext(label, title) {
    if (!NEXT) return false;
    autoArmed = true;
    nextLeft = AUTO_SECS;
    nextLabelEl.textContent = label || NEXT_LABEL || 'Next episode';
    nextTitleEl.textContent = title || NEXT_TITLE || 'starting the next episode…';
    nextCountEl.textContent = String(AUTO_SECS);
    nextBarEl.style.width = '0%';
    nextCard.hidden = false;
    clearInterval(nextTimer);
    nextTimer = setInterval(function () {
      nextLeft -= 1;
      if (nextLeft <= 0) { clearInterval(nextTimer); goNext(); return; }
      nextCountEl.textContent = String(nextLeft);
      nextBarEl.style.width = (((AUTO_SECS - nextLeft) / AUTO_SECS) * 100).toFixed(1) + '%';
    }, 1000);
    refreshGlass();
    wake();
    return true;
  }

  function goNext() {
    if (!NEXT) return;
    clearInterval(nextTimer);
    autoArmed = true;
    nextTitleEl.textContent = 'starting on your computer…';
    nextBarEl.style.width = '100%';
    tick(true);
    try {
      fetch(NEXT + '?play=1', { cache: 'no-store' }).catch(function () {});
    } catch (err) {}
    waitForHandoff(Date.now());
  }

  /* The next episode is a new stream on a new port, so the app needs a few
     seconds to find it and share it. Poll until it says where it lives. */
  function waitForHandoff(startedAt) {
    if (!autoArmed) return;
    fetch(NEXT, { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      if (!autoArmed) return;
      if (j && j.handoff) { adopt(j.handoff); return; }
      if (Date.now() - startedAt > 90000) {
        nextTitleEl.textContent = 'did not start — pick the next episode in the app';
        nextLabelEl.textContent = 'stuck';
        return;
      }
      handoffTimer = setTimeout(function () { waitForHandoff(startedAt); }, 1500);
    }).catch(function () {
      if (!autoArmed) return;
      handoffTimer = setTimeout(function () { waitForHandoff(startedAt); }, 2500);
    });
  }

  /* Same document, new media: the tab keeps the activation the first play
     earned, so the next episode starts without another tap. */
  function adopt(h) {
    if (!h) return;
    hideNext();
    var url = h.playUrl || null;
    if (!url) {
      if (h.pageUrl) location.replace(h.pageUrl);
      return;
    }
    MEDIA = url;
    LIVE = url.indexOf('/live.mp4') >= 0;
    if (h.tickUrl) TICK = h.tickUrl;
    if (h.label) {
      document.getElementById('badge').textContent = h.label;
      document.getElementById('badge').hidden = false;
    }
    if (h.title) document.getElementById('name').textContent = h.title;
    document.getElementById('sub').textContent = 'from your computer · next episode';
    resumeAt = 0;
    START = 0;
    gate = true;
    gateUntil = 0;
    video.hidden = false;
    document.body.classList.remove('handoff');
    setSheet(false);
    tap.hidden = false;
    setupLinks();
    try {
      video.setAttribute('src', url);
      video.load();
    } catch (err) {}
    video.play().catch(function () { setState('tap play to start the next episode'); });
    // The cushion gate waits for buffered seconds, and a file that is already
    // whole never fires another progress event to release it. Start anyway.
    setTimeout(function () {
      if (video.paused && !video.ended && video.readyState >= 2) {
        gate = false;
        gateUntil = 0;
        video.play().catch(function () { tap.hidden = false; });
      }
    }, 5000);
    refreshGlass();
    setState('next episode — waiting for the first bytes');
    try {
      fetch(NEXT + '?ack=1', { cache: 'no-store', keepalive: true }).catch(function () {});
    } catch (err) {}
  }

  nextGo.addEventListener('click', goNext);
  nextNo.addEventListener('click', function () {
    hideNext();
    setState('next episode cancelled — tap play to watch again');
    refreshGlass();
  });

  /* ── liquid glass: WebGL renderer in the rust-glass idiom ────────────────
     Where WebGL is available, the panes are drawn here instead of by the CSS
     fallback above. The optics follow rust-glass (MIT/Apache-2.0): continuous
     squircle corners, a curved bevel that bends the backdrop towards the
     middle with red more than blue, chromatic dispersion and supersampling
     near the rim, blur, range compression, adaptive light/dark glass, a dark
     edge, rim light with inner glow and shade, tinted shadow and press light.
     The canvas runs only while chrome is visible, moving or pressed. */
  var glassCanvas = document.getElementById('glass');
  var ambientCanvas = document.getElementById('ambient');
  var GL = null;
  var viewW = 0, viewH = 0, viewDpr = 1;
  var glassRaf = 0, glassUntil = 0, lastGlassTime = 0, ambientTimer = 0;
  var glassPaneList = [], glassPanesReady = false;
  var reduceTrans = window.matchMedia ? window.matchMedia('(prefers-reduced-transparency: reduce)') : null;
  var NL = String.fromCharCode(10);
  var MAT = {
    regular: {refraction:24, depth:15, outer_refraction:5, outer_depth:6, pinch:0, pinch_width:20, sideways:0, dispersion:0.16, corner_dispersion:0, blur:1.2, magnify:1, light_range:[0.74,1], dark_range:[0.03,0.78], saturation:1.62, rim:1, rim_width:0.9, rim_base:0.42, dark_edge:0.38, light_spill:0.32, inner_glow:0.24, inner_shadow:0.035, shadow:0.22, shadow_radius:18, shadow_y:7, shadow_tint:0.42}
  };
  MAT.clear = Object.assign({}, MAT.regular, {refraction:32, depth:20, outer_refraction:6, outer_depth:6, dispersion:0.28, blur:0, light_range:[0.16,1], dark_range:[0.02,0.95], saturation:1.42, rim:1, inner_glow:0.18, inner_shadow:0.05});
  MAT.thick = Object.assign({}, MAT.regular, {refraction:38, depth:24, outer_refraction:6, outer_depth:6, dispersion:0.15, blur:3, light_range:[0.74,1], dark_range:[0.04,0.62], saturation:1.72, rim:1, rim_width:0.95, rim_base:0.38, shadow:0.34, shadow_radius:34, shadow_y:14, light_spill:0.36, inner_glow:0.18});
  var VERT = [
    'attribute vec2 aPos;',
    'void main(){gl_Position=vec4(aPos*2.0-1.0,0.0,1.0);}'
  ].join(NL);
  var FRAG = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    'uniform vec2 uRes;',
    'uniform sampler2D uTex;',
    'uniform vec4 uShape;',
    'uniform vec4 uCorner;',
    'uniform vec4 uLensA;',
    'uniform vec4 uLensB;',
    'uniform vec4 uLensC;',
    'uniform vec4 uFace;',
    'uniform vec4 uRim;',
    'uniform vec4 uIn;',
    'uniform vec4 uShadow;',
    'uniform vec4 uGlow;',
    'float luma(vec3 c){return dot(c,vec3(0.299,0.587,0.114));}',
    'vec3 vibrance(vec3 c,float s){return max(mix(vec3(luma(c)),c,s),vec3(0.0));}',
    'float gauss(float x){return exp(-x*x);}',
    'vec3 sdSquircle(vec2 p,vec2 halfSize,vec2 rIn,float n){',
    '  vec2 r=max(min(rIn,halfSize),vec2(0.001));',
    '  vec2 sg=vec2(p.x>=0.0?1.0:-1.0,p.y>=0.0?1.0:-1.0);',
    '  vec2 q=abs(p)-(halfSize-r);',
    '  if(q.x>0.0&&q.y>0.0){',
    '    vec2 u=q/r;',
    '    float l=pow(pow(u.x,n)+pow(u.y,n),1.0/n);',
    '    float k=pow(l,1.0-n);',
    '    vec2 g=vec2(pow(u.x,n-1.0),pow(u.y,n-1.0))*k/r;',
    '    float gl=max(length(g),1e-5);',
    '    return vec3((l-1.0)/gl,sg*g/gl);',
    '  }',
    '  vec2 e=q-r;',
    '  if(e.x>e.y)return vec3(e.x,sg.x,0.0);',
    '  return vec3(e.y,0.0,sg.y);',
    '}',
    'float bevel(float t){float u=1.0-clamp(t,0.0,1.0);return 1.0-sqrt(max(1.0-u*u,0.0));}',
    'float lens(float depth,float side,float w){',
    '  float wide=clamp(1.0+1.5*w,0.4,3.0);',
    '  float d=uLensA.z*bevel(depth/max(uLensA.w,0.5))-uLensA.x*mix(1.0,side,uLensB.z)*bevel(depth/max(uLensA.y*wide,0.5));',
    '  if(uLensB.w>0.0){',
    '    float h=sin(3.14159265*clamp(depth/max(uLensC.x,1.0),0.0,1.0));',
    '    d+=uLensB.w*(1.0+0.3*w)*mix(1.0,1.0-side,uLensB.z)*h*h;',
    '  }',
    '  return d;',
    '}',
    'vec3 sampleBg(vec2 p,float r){',
    '  vec2 uv=clamp(p,vec2(0.5),uRes-0.5)/uRes;',
    '  if(r<2.0)return texture2D(uTex,uv).rgb;',
    '  vec3 sum=vec3(0.0);',
    '  float wsum=0.0;',
    '  for(int i=0;i<12;i++){',
    '    float fi=float(i)+0.5;',
    '    float rad=sqrt(fi/12.0)*r;',
    '    float ang=fi*2.39996323;',
    '    float w=1.0-0.5*fi/12.0;',
    '    vec2 q=clamp(p+vec2(cos(ang),sin(ang))*rad,vec2(0.5),uRes-0.5)/uRes;',
    '    sum+=texture2D(uTex,q).rgb*w;',
    '    wsum+=w;',
    '  }',
    '  return sum/wsum;',
    '}',
    'void main(){',
    '  vec2 p=vec2(gl_FragCoord.x,uRes.y-gl_FragCoord.y);',
    '  vec2 pos=p-uShape.xy;',
    '  vec3 f=sdSquircle(pos,uShape.zw,uCorner.xy,uCorner.z);',
    '  float d=f.x;',
    '  vec2 n=f.yz;',
    '  float cov=1.0-smoothstep(-0.72,0.72,d);',
    '  float op=uLensC.w;',
    '  float halfMin=min(uShape.z,uShape.w);',
    '  float ppp=uCorner.w;',
    '  float dark=uFace.w;',
    '  float shadowA=0.0;',
    '  vec3 shadowC=vec3(0.0);',
    '  if(cov<1.0&&uShadow.x>0.001){',
    '    float ds=sdSquircle(pos-vec2(0.0,uShadow.z),uShape.zw,uCorner.xy,uCorner.z).x;',
    '    float soft=1.0/(1.0+exp(ds/(uShadow.y*0.38)));',
    '    float contact=exp(-max(d,0.0)/(1.2*ppp))*min(uRim.z,0.3)*0.30;',
    '    shadowA=clamp(uShadow.x*soft+contact*op,0.0,1.0);',
    '    if(uShadow.w>0.0&&shadowA>0.004){',
    '      vec2 q=mix(p-n*(max(d,0.0)+halfMin*0.95),uShape.xy,0.55);',
    '      float spreadPx=max(halfMin*1.6,10.0*ppp);',
    '      vec3 bg=vibrance(sampleBg(q,spreadPx*0.6),2.4);',
    '      shadowC=min(bg*bg*1.05,vec3(1.0))*uShadow.w;',
    '    }',
    '  }',
    '  vec4 outColor=vec4(shadowC*shadowA,shadowA);',
    '  if(cov>0.0){',
    '    float depth=max(-d,0.0);',
    '    float sd=-d;',
    '    float facing=-n.y;',
    '    float nearD=max(facing,0.0);',
    '    float farD=max(-facing,0.0);',
    '    float even=mix(1.0,-0.55,smoothstep(0.0,0.5,farD));',
    '    float dispersion=uLensB.x*even*(1.0-uLensB.y);',
    '    float cornerD=uLensB.x*2.0*n.x*n.y*uLensB.y;',
    '    vec2 base=uShape.xy+(p-uShape.xy)/max(uLensC.z,0.05);',
    '    float side=n.x*n.x*n.x*n.x;',
    '    float shift=lens(depth,side,0.0);',
    '    float foot=abs(1.0-lens(depth+0.5,side,0.0)+lens(max(depth-0.5,0.0),side,0.0));',
    '    float blurR=uLensC.y*mix(0.45,1.0,smoothstep(0.0,max(uLensA.y,1.0),depth));',
    '    float spread=abs(shift*dispersion)+abs(cornerD)*4.0*step(depth,max(uLensC.x,uLensA.y));',
    '    vec3 c;',
    '    if(blurR<3.0&&spread>0.35&&foot>1.3){',
    '      vec3 sum=vec3(0.0);',
    '      vec3 wsum=vec3(0.0);',
    '      float rr=max(blurR<1.2?0.0:blurR,min(foot*0.09,2.0));',
    '      for(int i=0;i<8;i++){',
    '        float t=(float(i)+0.5)/8.0;',
    '        float sub=fract(float(i)*0.61803399+0.25)-0.5;',
    '        vec3 wght=max(vec3(1.0)-abs(vec3(t)-vec3(0.0,0.5,1.0))*1.9,vec3(0.0));',
    '        float hue=1.0-2.0*t;',
    '        float k=lens(max(depth+sub,0.0),side,cornerD*hue)*(1.0+dispersion*hue)-sub;',
    '        sum+=sampleBg(base+n*k,rr)*wght;',
    '        wsum+=wght;',
    '      }',
    '      c=sum/wsum;',
    '    } else {',
    '      float br=max(blurR,min(max(foot-1.0,0.0)*0.4,6.0));',
    '      if(spread>0.35){',
    '        c.r=sampleBg(base+n*shift*(1.0+dispersion),br).r;',
    '        c.g=sampleBg(base+n*shift,br).g;',
    '        c.b=sampleBg(base+n*shift*(1.0-dispersion),br).b;',
    '      } else {',
    '        c=sampleBg(base+n*shift,br);',
    '      }',
    '    }',
    '    if(uRim.w>0.0){',
    '      float spill=uRim.w*(1.0-0.5*dark)*exp(-depth/max(uLensA.y*0.8,1.0));',
    '      if(spill>0.008){',
    '        vec2 q=p+n*(uLensA.y*0.8+6.0*ppp);',
    '        c=mix(c,vibrance(sampleBg(q,14.0*ppp*0.6),1.5),spill);',
    '      }',
    '    }',
    '    c=vibrance(c,mix(1.0,uFace.z,op));',
    '    c=vec3(uFace.x)+c*(uFace.y-uFace.x);',
    '    float body=max(min(halfMin*0.95,34.0*ppp),1.0);',
    '    float e=1.0-smoothstep(0.0,body,depth);',
    '    c*=1.0-uIn.y*e*e*nearD*op;',
    '    c=mix(c,vec3(1.0),uIn.x*e*e*farD*op);',
    '    float edge=gauss(max(sd-0.18*ppp,0.0)/max(0.40*ppp,0.7));',
    '    if(edge>0.01&&uRim.z>0.0){',
    '      vec2 q=mix(p-n*halfMin,uShape.xy,0.8);',
    '      vec3 bc=vibrance(sampleBg(q,max(halfMin*0.85,6.0*ppp)*0.6),10.0);',
    '      float k=uRim.z*edge*op*(1.0-0.92*smoothstep(0.1,0.8,farD));',
    '      c=mix(c,bc*0.5,k);',
    '    }',
    '    float bandW=max(min(uLensA.y*0.55,halfMin*0.5),2.0*ppp);',
    '    float band=1.0-smoothstep(0.0,bandW,depth);',
    '    vec3 toward=mix(vec3(0.0),vec3(1.0),dark);',
    '    c=mix(c,toward,band*band*mix(0.05,0.0,dark)*op);',
    '    float rw=max(uRim.y,0.9);',
    '    float line=gauss((sd-rw*0.55)/(rw*0.68));',
    '    float soft=exp(-max(sd,0.0)/(rw*3.2));',
    '    float profile=0.55*line+0.45*soft*(1.0-0.5*dark);',
    '    float halo=exp(-depth/max(2.0*ppp,0.8))*min(uIn.x*2.4,0.6)*smoothstep(0.0,0.5,farD);',
    '    float dir=(1.0-0.9*uRim.z)*pow(nearD,1.6)+pow(farD,1.2);',
    '    float key=uIn.z+(1.0-uIn.z)*min(dir,1.0);',
    '    vec3 rimRgb=mix(vec3(1.0),min(vibrance(c,1.4)*1.5+0.15,vec3(1.0)),0.25);',
    '    float rimA=clamp(uRim.x*(key*profile+dir*halo),0.0,1.0)*op;',
    '    c=mix(c,rimRgb,rimA);',
    '    c=mix(c,vec3(1.0),uIn.w*op);',
    '    if(uGlow.z>0.001){',
    '      vec2 q=(p-uGlow.xy)/max(uGlow.w,1.0);',
    '      float gw=uGlow.z*exp(-dot(q,q)*1.6);',
    '      c=mix(c,vec3(1.0),clamp(gw*mix(0.42,0.30,dark)+gw*profile*0.6,0.0,1.0)*op);',
    '    }',
    '    float fade=smoothstep(0.0,0.25,op);',
    '    float a=cov*fade;',
    '    outColor=vec4(clamp(c,vec3(0.0),vec3(1.0))*a,a)+outColor*(1.0-a);',
    '  }',
    '  gl_FragColor=outColor;',
    '}'
  ].join(NL);

  function nowMs() {
    return window.performance && performance.now ? performance.now() : Date.now();
  }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function buildProgram(gl) {
    var vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, VERT);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) { gl.deleteShader(vs); return null; }
    var fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, FRAG);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) { gl.deleteShader(vs); gl.deleteShader(fs); return null; }
    var prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { gl.deleteProgram(prog); return null; }
    return prog;
  }
  function ellipseGradient(c, cx, cy, rx, ry, stops) {
    c.save();
    c.translate(cx, cy);
    c.scale(rx, ry);
    var g = c.createRadialGradient(0, 0, 0, 0, 0, 1);
    for (var i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]);
    c.fillStyle = g;
    c.fillRect(-4, -4, 8, 8);
    c.restore();
  }
  function initLiquid() {
    if (GL) return true;
    if (!glassCanvas || !ambientCanvas) return false;
    var opts = {alpha:true, premultipliedAlpha:true, antialias:true, depth:false, stencil:false, powerPreference:'high-performance'};
    var gl = null;
    try { gl = glassCanvas.getContext('webgl', opts) || glassCanvas.getContext('experimental-webgl', opts); } catch (err) {}
    if (!gl) return false;
    var prog = buildProgram(gl);
    if (!prog) return false;
    gl.useProgram(prog);
    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0,1,0,0,1,1,1]), gl.STATIC_DRAW);
    var aPos = gl.getAttribLocation(prog, 'aPos');
    var names = ['uRes','uTex','uShape','uCorner','uLensA','uLensB','uLensC','uFace','uRim','uIn','uShadow','uGlow'];
    var u = {};
    for (var i = 0; i < names.length; i++) u[names[i]] = gl.getUniformLocation(prog, names[i]);
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    ambientCanvas.width = 64;
    ambientCanvas.height = 36;
    var cap = document.createElement('canvas');
    var probe = document.createElement('canvas');
    probe.width = 8;
    probe.height = 8;
    GL = {
      gl:gl, prog:prog, buf:buf, aPos:aPos, u:u, tex:tex,
      cap:cap, cctx:cap.getContext('2d'),
      ambCtx:ambientCanvas.getContext('2d'),
      probe:probe, pctx:probe.getContext('2d', {willReadFrequently:true}),
      capScale:1, enabled:false, panes:glassPaneList
    };
    if (!glassPanesReady) {
      glassPanesReady = true;
      var list = document.querySelectorAll('[data-glass]');
      for (var j = 0; j < list.length; j++) {
        (function (el) {
          var p = {el:el, dock:el.classList.contains('controls') ? el.parentElement : null, mat:MAT[el.getAttribute('data-glass')] || MAT.regular, adaptive:el.getAttribute('data-adaptive') !== 'false', known:false, dark:true, value:1, boost:0, sampleMean:0.1, sampleDev:0, sampleAt:0, glow:0, pressed:false, glowX:0, glowY:0, lightClass:false};
          function moveGlow(ev) { p.glowX = ev.clientX * viewDpr; p.glowY = ev.clientY * viewDpr; }
          el.addEventListener('pointerdown', function (ev) { p.pressed = true; p.glow = 1; moveGlow(ev); glassKick(520); }, {passive:true});
          function release() { if (!p.pressed) return; p.pressed = false; glassKick(520); }
          el.addEventListener('pointerup', release, {passive:true});
          el.addEventListener('pointercancel', release, {passive:true});
          el.addEventListener('pointerleave', release, {passive:true});
          glassPaneList.push(p);
        })(list[j]);
      }
    }
    glassCanvas.addEventListener('webglcontextlost', function (ev) { ev.preventDefault(); disableLiquid(); });
    glassCanvas.addEventListener('webglcontextrestored', function () { GL = null; startLiquid(); });
    if (!ambientTimer) {
      ambientTimer = setInterval(function () {
        if (GL && GL.enabled && !video.paused && !video.ended) ambientTick();
      }, 100);
    }
    return true;
  }
  function enableLiquid() {
    if (!GL || GL.enabled) return;
    if (reduceTrans && reduceTrans.matches) return;
    GL.enabled = true;
    document.body.classList.add('liquid');
    resizeGlass();
    ambientTick();
    glassKick(900);
  }
  function disableLiquid() {
    if (GL) GL.enabled = false;
    document.body.classList.remove('liquid');
    if (GL) {
      for (var i = 0; i < GL.panes.length; i++) {
        GL.panes[i].lightClass = false;
        GL.panes[i].el.classList.remove('is-light');
        if (GL.panes[i].dock) GL.panes[i].dock.classList.remove('is-light');
      }
    }
    if (glassRaf) { cancelAnimationFrame(glassRaf); glassRaf = 0; }
  }
  function startLiquid() {
    if (reduceTrans && reduceTrans.matches) return;
    if (!GL && !initLiquid()) return;
    enableLiquid();
  }
  function resizeGlass() {
    if (!GL) return;
    var w = Math.max(1, window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 1);
    var h = Math.max(1, window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 1);
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === viewW && h === viewH && dpr === viewDpr && GL.cap.width > 1) return;
    viewW = w;
    viewH = h;
    viewDpr = dpr;
    glassCanvas.width = Math.max(1, Math.round(w * dpr));
    glassCanvas.height = Math.max(1, Math.round(h * dpr));
    var scale = Math.min(dpr, 1.5);
    var side = Math.max(w, h) * scale;
    if (side > 1440) scale *= 1440 / side;
    GL.capScale = scale;
    GL.cap.width = Math.max(1, Math.round(w * scale));
    GL.cap.height = Math.max(1, Math.round(h * scale));
    ambientCanvas.width = 64;
    ambientCanvas.height = Math.max(1, Math.round(64 * h / w));
    GL.ambCtx.imageSmoothingEnabled = true;
    GL.gl.viewport(0, 0, glassCanvas.width, glassCanvas.height);
  }
  function ambientTick() {
    if (!GL) return;
    var aw = ambientCanvas.width, ah = ambientCanvas.height;
    if (!video.videoWidth || video.readyState < 2) {
      GL.ambCtx.clearRect(0, 0, aw, ah);
      return;
    }
    var va = video.videoWidth / video.videoHeight, ca = aw / ah;
    var sw, sh, sx, sy;
    if (va > ca) { sh = video.videoHeight; sw = sh * ca; sx = (video.videoWidth - sw) * 0.5; sy = 0; }
    else { sw = video.videoWidth; sh = sw / ca; sx = 0; sy = (video.videoHeight - sh) * 0.5; }
    try { GL.ambCtx.drawImage(video, sx, sy, sw, sh, 0, 0, aw, ah); } catch (err) {}
  }
  function paintCapture(now) {
    var c = GL.cctx;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    c.setTransform(GL.capScale, 0, 0, GL.capScale, 0, 0);
    ellipseGradient(c, viewW * 0.5, -viewH * 0.12, viewW * 1.3, viewH * 0.92, [[0, '#101a23'], [0.52, '#080c11'], [1, '#04070a']]);
    ellipseGradient(c, viewW * 0.15, viewH * 0.85, viewW * 0.65, viewH * 0.50, [[0, 'rgba(251,146,60,.20)'], [0.72, 'rgba(251,146,60,0)']]);
    ellipseGradient(c, viewW * 0.78, viewH * 0.88, viewW * 0.75, viewH * 0.52, [[0, 'rgba(34,211,238,.28)'], [0.72, 'rgba(34,211,238,0)']]);
    ellipseGradient(c, viewW * 0.88, viewH * 0.12, viewW * 0.60, viewH * 0.44, [[0, 'rgba(240,171,252,.26)'], [0.72, 'rgba(240,171,252,0)']]);
    ellipseGradient(c, viewW * 0.12, viewH * 0.18, viewW * 0.70, viewH * 0.48, [[0, 'rgba(96,165,250,.34)'], [0.70, 'rgba(96,165,250,0)']]);
    if (video.videoWidth && video.readyState >= 2) {
      c.globalAlpha = 0.82;
      c.drawImage(ambientCanvas, 0, 0, viewW, viewH);
      c.globalAlpha = 1;
      var scale = Math.min(viewW / video.videoWidth, viewH / video.videoHeight);
      var dw = video.videoWidth * scale, dh = video.videoHeight * scale;
      c.drawImage(video, (viewW - dw) * 0.5, (viewH - dh) * 0.5, dw, dh);
    }
    // Sample the raw film before the scrim goes on. Adaptive panes must judge
    // the backdrop behind the glass, not the darkened copy used for refraction.
    for (var pi = 0; pi < GL.panes.length; pi++) {
      var pp = GL.panes[pi];
      if (!pp.adaptive || pp.el.hidden) continue;
      if (pp.sampleAt && now - pp.sampleAt < 140) continue;
      var pr = pp.el.getBoundingClientRect();
      if (pr.width < 2 || pr.height < 2) continue;
      var st = null;
      try { st = backdropStats(pr); } catch (err) { st = null; }
      if (st) { pp.sampleMean = st.mean; pp.sampleDev = st.dev; pp.sampleAt = now; }
    }
    if (document.body.classList.contains('handoff')) {
      ellipseGradient(c, viewW * 0.5, viewH * 0.5, viewW * 0.70, viewH * 0.60, [[0, 'rgba(0,0,0,.55)'], [1, 'rgba(0,0,0,.82)']]);
    } else {
      var sg = c.createLinearGradient(0, 0, 0, viewH);
      sg.addColorStop(0, 'rgba(0,0,0,.5)');
      sg.addColorStop(0.22, 'rgba(0,0,0,0)');
      sg.addColorStop(0.68, 'rgba(0,0,0,0)');
      sg.addColorStop(1, 'rgba(0,0,0,.58)');
      c.fillStyle = sg;
      c.fillRect(0, 0, viewW, viewH);
    }
    var gl = GL.gl;
    gl.bindTexture(gl.TEXTURE_2D, GL.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, GL.cap);
  }
  function backdropStats(rect) {
    var x = Math.max(0, Math.min(viewW, rect.left)), y = Math.max(0, Math.min(viewH, rect.top));
    var x2 = Math.max(0, Math.min(viewW, rect.right)), y2 = Math.max(0, Math.min(viewH, rect.bottom));
    if (x2 - x < 1 || y2 - y < 1) return null;
    var sx = Math.floor(x * GL.capScale), sy = Math.floor(y * GL.capScale);
    var sw = Math.max(1, Math.min(GL.cap.width - sx, Math.ceil((x2 - x) * GL.capScale)));
    var sh = Math.max(1, Math.min(GL.cap.height - sy, Math.ceil((y2 - y) * GL.capScale)));
    if (sx >= GL.cap.width || sy >= GL.cap.height) return null;
    GL.pctx.clearRect(0, 0, 8, 8);
    GL.pctx.drawImage(GL.cap, sx, sy, sw, sh, 0, 0, 8, 8);
    var data = GL.pctx.getImageData(0, 0, 8, 8).data;
    var m = 0, m2 = 0;
    for (var i = 0; i < data.length; i += 4) {
      var l = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
      m += l;
      m2 += l * l;
    }
    m /= 64;
    return {mean:m, dev:Math.sqrt(Math.max(m2 / 64 - m * m, 0))};
  }
  function updateAdapt(dt) {
    var panes = GL.panes;
    var blend = 1 - Math.exp(-dt / 0.14);
    for (var i = 0; i < panes.length; i++) {
      var p = panes[i];
      if (!p.adaptive) { p.value = 1; continue; }
      if (p.el.hidden || !p.sampleAt) continue;
      var m = p.sampleMean;
      if (!p.known) {
        p.known = true;
        p.dark = m <= 0.55;
        p.value = p.dark ? 1 : 0;
      } else if (p.dark && m > 0.55) p.dark = false;
      else if (!p.dark && m < 0.42) p.dark = true;
      p.boost = Math.min(1, p.sampleDev * 4);
      var target = p.dark ? 1 : 0;
      if (p.value !== target) {
        p.value += (target - p.value) * blend;
        if (Math.abs(target - p.value) < 0.002) p.value = target;
      }
      var light = p.value < 0.5;
      if (p.lightClass !== light) {
        p.lightClass = light;
        p.el.classList.toggle('is-light', light);
        if (p.dock) p.dock.classList.toggle('is-light', light);
      }
    }
  }
  function resolveCorner(el, w, h, s) {
    var mode = el.getAttribute('data-corner') || '';
    var halfX = w * 0.5, halfY = h * 0.5;
    if (mode === 'capsule') {
      var half = Math.min(w, h) * 0.5;
      var rx = Math.min(half * 1.16, w * 0.5);
      var ry = Math.min(half * 1.16, h * 0.5);
      var a = Math.max(w, h) / Math.max(Math.min(w, h), 0.1);
      var ck = Math.max(0, Math.min(0.3, a - 1)) / 0.3;
      return [half + (rx - half) * ck, half + (ry - half) * ck, 2 + 0.18 * ck];
    }
    var cssR = parseFloat(el.getAttribute('data-radius') || '') || 22;
    var r = cssR * s;
    var want = r * 1.35;
    var room = Math.max(halfX - r, 0) / Math.max(want - r, 0.01);
    var k = Math.max(0, Math.min(1, room));
    var base = Math.min(r, halfX);
    return [base + (want - base) * k, base + (want - base) * k, 2 + 0.83 * k];
  }
  function drawGlass(ts) {
    if (!GL || !GL.enabled) return;
    var now = typeof ts === 'number' ? ts : nowMs();
    var dt = lastGlassTime ? Math.min(0.1, Math.max(0.001, (now - lastGlassTime) / 1000)) : 0.016;
    lastGlassTime = now;
    resizeGlass();
    paintCapture(now);
    updateAdapt(dt);
    var gl = GL.gl;
    gl.viewport(0, 0, glassCanvas.width, glassCanvas.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(GL.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, GL.buf);
    gl.enableVertexAttribArray(GL.aPos);
    gl.vertexAttribPointer(GL.aPos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, GL.tex);
    gl.uniform1i(GL.u.uTex, 0);
    gl.uniform2f(GL.u.uRes, glassCanvas.width, glassCanvas.height);
    var panes = GL.panes;
    for (var i = 0; i < panes.length; i++) {
      var p = panes[i], el = p.el;
      if (el.hidden) continue;
      if (el.id === 'toast' && !el.classList.contains('show')) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      var m = p.mat;
      var padCss = m.shadow_radius * 2 + Math.abs(m.shadow_y) + 14;
      if (r.bottom + padCss < 0 || r.top - padCss > viewH || r.right + padCss < 0 || r.left - padCss > viewW) continue;
      if (p.pressed) p.glow = 1;
      else if (p.glow > 0) p.glow = Math.max(0, p.glow - dt * 2.8);
      var x0 = Math.max(0, r.left - padCss), x1 = Math.min(viewW, r.right + padCss);
      var y0 = Math.max(0, r.top - padCss), y1 = Math.min(viewH, r.bottom + padCss);
      if (x1 <= x0 || y1 <= y0) continue;
      gl.scissor(Math.floor(x0 * viewDpr), Math.floor((viewH - y1) * viewDpr), Math.ceil((x1 - x0) * viewDpr), Math.ceil((y1 - y0) * viewDpr));
      gl.enable(gl.SCISSOR_TEST);
      var s = viewDpr;
      var w = r.width * s, h = r.height * s;
      var cx = (r.left + r.width * 0.5) * s, cy = (r.top + r.height * 0.5) * s;
      var corner = resolveCorner(el, w, h, s);
      var maxDepth = Math.min(r.width, r.height) * 0.5 * 0.98;
      var k = Math.min(1, maxDepth / Math.max(m.depth, 0.1));
      var depthPx = m.depth * k * s;
      var refractPx = m.refraction * Math.max(k, 0.35) * s;
      var d = p.value;
      var lo = lerp(m.light_range[0], m.dark_range[0], d);
      var hi = lerp(m.light_range[1], m.dark_range[1], d);
      var rim = Math.min(m.rim * lerp(1, 0.72, d), 1);
      var glowR = Math.max(22, Math.min(70, Math.max(r.width, r.height) * 0.5)) * s;
      var shadow = Math.min(m.shadow * (1 + p.boost), 0.6);
      gl.uniform4f(GL.u.uShape, cx, cy, w * 0.5, h * 0.5);
      gl.uniform4f(GL.u.uCorner, corner[0], corner[1], corner[2], s);
      gl.uniform4f(GL.u.uLensA, refractPx, depthPx, m.outer_refraction * k * s, m.outer_depth * k * s);
      gl.uniform4f(GL.u.uLensB, m.sideways, m.corner_dispersion, m.dispersion, m.pinch * k * s);
      gl.uniform4f(GL.u.uLensC, m.pinch_width * k * s, m.blur * s, m.magnify, 1);
      gl.uniform4f(GL.u.uFace, lo, hi, m.saturation, d);
      gl.uniform4f(GL.u.uRim, rim, m.rim_width * Math.max(s, 1), Math.min(m.dark_edge, 0.9), m.light_spill);
      gl.uniform4f(GL.u.uIn, m.inner_glow * lerp(1, 0.6, d), m.inner_shadow, m.rim_base, 0);
      gl.uniform4f(GL.u.uShadow, shadow, m.shadow_radius * s, m.shadow_y * s, m.shadow_tint);
      gl.uniform4f(GL.u.uGlow, p.glowX, p.glowY, Math.max(0, Math.min(1, p.glow)), glowR);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.disable(gl.SCISSOR_TEST);
  }
  function glassNeedsFrame(now) {
    if (!GL || !GL.enabled) return false;
    if (now < glassUntil) return true;
    if (!video.paused && !stage.classList.contains('is-idle')) return true;
    var panes = GL.panes;
    for (var i = 0; i < panes.length; i++) if (panes[i].pressed || panes[i].glow > 0.005) return true;
    return false;
  }
  function glassKick(ms) {
    if (!GL || !GL.enabled) return;
    var now = nowMs();
    if (now + ms > glassUntil) glassUntil = now + ms;
    if (!glassRaf) glassRaf = requestAnimationFrame(glassLoop);
  }
  function glassLoop(ts) {
    glassRaf = 0;
    if (!GL || !GL.enabled) return;
    drawGlass(ts);
    var now = typeof ts === 'number' ? ts : nowMs();
    if (glassNeedsFrame(now)) glassRaf = requestAnimationFrame(glassLoop);
  }
  function onReduceChange() {
    if (reduceTrans && reduceTrans.matches) disableLiquid();
    else startLiquid();
  }
  if (reduceTrans) {
    if (reduceTrans.addEventListener) reduceTrans.addEventListener('change', onReduceChange);
    else if (reduceTrans.addListener) reduceTrans.addListener(onReduceChange);
  }
  window.addEventListener('resize', function () { if (GL && GL.enabled) { resizeGlass(); glassKick(320); } });
  window.addEventListener('orientationchange', function () {
    setTimeout(function () { if (GL && GL.enabled) { resizeGlass(); glassKick(420); } }, 160);
  });
  function refitGlass() { if (GL && GL.enabled) { resizeGlass(); glassKick(360); } }
  document.addEventListener('fullscreenchange', refitGlass);
  document.addEventListener('webkitfullscreenchange', refitGlass);
  startLiquid();

  /* Player events that move or reveal a pane kick the glass. Class and hidden
     changes cover auto-hide, the options sheet, the toast and the next card
     without coupling the glass to every handler. */
  function kickAll() { if (GL && GL.enabled) { ambientTick(); glassKick(460); } }
  stage.addEventListener('pointerdown', kickAll, {passive:true});
  document.addEventListener('keydown', kickAll);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) kickAll(); });
  ['loadedmetadata', 'playing', 'pause', 'seeked', 'ended'].forEach(function (name) {
    video.addEventListener(name, kickAll);
  });
  if (window.MutationObserver) {
    var glassObserver = new MutationObserver(function () { kickAll(); });
    glassObserver.observe(stage, {attributes:true, attributeFilter:['class']});
    glassObserver.observe(sheet, {attributes:true, attributeFilter:['hidden']});
    glassObserver.observe(toast, {attributes:true, attributeFilter:['class']});
    glassObserver.observe(document.getElementById('next'), {attributes:true, attributeFilter:['hidden']});
  }

  paint();
  setTimeout(function () { if (!video.paused) tap.hidden = true; }, 500);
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
