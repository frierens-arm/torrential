/**
 * Loopback relay for the stream lane.
 *
 * Direct HLS/MP4 sources need per-session request headers (Referer, …) that a
 * player cannot be trusted to send on every playlist variant, key, segment or
 * subtitle request. The relay opens one random session per candidate and
 * exposes it as a stable loopback URL:
 *
 *   http://127.0.0.1:<port>/d/<token>/<upstream-path>
 *
 * HLS playlists are rewritten on the fly so every relative or absolute URI
 * (variants, segments, EXT-X-MAP, keys, audio/subtitle renditions) points back
 * through the same token. Range and HEAD pass through untouched. The server
 * binds 127.0.0.1 only, rejects every request without a live token, and never
 * logs tokens or header values.
 */

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { isLoopbackAddress } from '../utils/lan.js'
import type { StreamCandidate, StreamHeaders } from './types.js'

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

/** Map the candidate's header bag to lowercase HTTP request headers. */
export function headersToRecord(headers?: StreamHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  const referer = typeof headers.referer === 'string' ? headers.referer.trim() : ''
  const userAgent = typeof headers.userAgent === 'string' ? headers.userAgent.trim() : ''
  const cookie = typeof headers.cookie === 'string' ? headers.cookie.trim() : ''
  if (referer) out.referer = referer
  if (userAgent) out['user-agent'] = userAgent
  if (cookie) out.cookie = cookie
  return out
}

/** True when the candidate carries headers the upstream requires. */
export function candidateNeedsRelay(candidate: Pick<StreamCandidate, 'headers'>): boolean {
  return Object.keys(headersToRecord(candidate.headers)).length > 0
}

/** True when the URL or content type marks an HLS playlist. */
export function looksLikePlaylist(contentType: string | null | undefined, url: string): boolean {
  if (contentType && /mpegurl/i.test(contentType)) return true
  try {
    return /\.m3u8?$/i.test(new URL(url).pathname)
  } catch {
    return /\.m3u8?($|[?#])/i.test(url)
  }
}

/**
 * Rewrite every URI in an HLS playlist so follow-up requests go through the
 * relay. Covers URI lines (variants, segments, I-frame playlists) and
 * URI="…" attributes on EXT tags (EXT-X-MAP, EXT-X-KEY, EXT-X-MEDIA audio and
 * subtitle renditions, EXT-X-PART, …). `baseUrl` is the URL the playlist was
 * fetched from; non-HTTP schemes (data:, skd:, …) stay untouched.
 */
export function rewritePlaylist(
  text: string,
  baseUrl: string,
  toRelayUrl: (absoluteUrl: string) => string
): string {
  let base: URL
  try {
    base = new URL(baseUrl)
  } catch {
    return text
  }
  const mapUri = (raw: string): string => {
    const value = raw.trim()
    if (!value) return raw
    if (/^(data|skd|blob|file):/i.test(value)) return raw
    let resolved: URL
    try {
      resolved = new URL(value, base)
    } catch {
      return raw
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return raw
    try {
      return toRelayUrl(resolved.href)
    } catch {
      return raw
    }
  }
  return text
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        if (!trimmed.startsWith('#EXT')) return line
        return line.replace(
          /(URI=")([^"]*)(")/g,
          (_match, pre: string, uri: string, post: string) => `${pre}${mapUri(uri)}${post}`
        )
      }
      return mapUri(trimmed)
    })
    .join('\n')
}

/* ------------------------------------------------------------------ *
 * Relay
 * ------------------------------------------------------------------ */

/** Handle for one relayed candidate (or upstream resource). */
export interface RelaySession {
  /** Random per-session token. Never log it. */
  readonly token: string
  /** Loopback URL for the candidate's playlist or media file. */
  readonly url: string
  /**
   * Loopback URL for another upstream resource (subtitle track, …). Relative
   * values resolve against the candidate URL. Returns null when invalid or
   * after the session was dropped.
   */
  proxy(upstreamUrl: string): string | null
}

export interface StreamRelayOptions {
  /**
   * Preferred loopback port. Nearby ports (+1…+10), then an OS-assigned port,
   * are tried. 0 (default) lets the OS pick a port.
   */
  port?: number
}

interface RelaySessionState {
  baseUrl: URL
  headers: Record<string, string>
  /** relay key (upstream path + query) → absolute upstream URL */
  targets: Map<string, URL>
  /** absolute URL href → relay key (stable re-writes) */
  keys: Map<string, string>
}

interface UpstreamResponse {
  status: number
  headers: IncomingHttpHeaders
  stream: IncomingMessage
  finalUrl: URL
}

const PORT_LADDER_SIZE = 10
const MAX_REDIRECTS = 5
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024
const PASS_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'cache-control',
  'last-modified',
  'etag'
] as const

function isHttpProtocol(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:'
}

/** Normalise one upstream header value (string or repeated header array). */
function headerToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return (value as unknown[]).map(String).join(', ')
  return undefined
}

/** GET/HEAD an upstream URL, following up to MAX_REDIRECTS hops. */
function requestUpstream(
  target: URL,
  method: 'GET' | 'HEAD',
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    let current = target
    let redirects = 0
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }
    const go = (): void => {
      const transport = current.protocol === 'https:' ? https : http
      const req = transport.request(current, { method, headers, signal }, res => {
        const status = res.statusCode ?? 0
        const location = typeof res.headers.location === 'string' ? res.headers.location : ''
        const isRedirect =
          location !== '' &&
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)
        if (isRedirect) {
          res.resume()
          if (++redirects > MAX_REDIRECTS) {
            fail(new Error('too many redirects'))
            req.destroy()
            return
          }
          let next: URL
          try {
            next = new URL(location, current)
          } catch {
            fail(new Error('bad redirect'))
            return
          }
          if (!isHttpProtocol(next.protocol)) {
            fail(new Error('bad redirect'))
            return
          }
          next.hash = ''
          current = next
          go()
          return
        }
        if (settled) {
          res.resume()
          return
        }
        settled = true
        resolve({ status, headers: res.headers, stream: res, finalUrl: current })
      })
      req.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
      req.end()
    }
    go()
  })
}

function readBody(stream: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    stream.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > limit) {
        done = true
        reject(new Error('playlist too large'))
        stream.destroy()
        return
      }
      chunks.push(buf)
    })
    stream.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    stream.on('error', err => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

/**
 * Local loopback relay: one HTTP server, one random token per session.
 * Teardown (`close()`) drops every session and destroys sockets.
 */
export class StreamRelay {
  private readonly server: http.Server
  private readonly sockets = new Set<Socket>()
  private readonly sessions = new Map<string, RelaySessionState>()
  private readonly preferredPort: number
  private boundPort = 0
  private closed = false

  constructor(opts: StreamRelayOptions = {}) {
    this.preferredPort =
      typeof opts.port === 'number' && Number.isInteger(opts.port) && opts.port >= 0 ? opts.port : 0
    this.server = this.createHttpServer()
  }

  /**
   * A listener carrying the socket hygiene every stream needs: no Nagle,
   * keep-alive for players that idle between seeks, and tracked sockets so
   * teardown closes them at once.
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

  /** Bound loopback port; 0 until listen() succeeds or after close(). */
  get port(): number {
    return this.boundPort
  }

  /** Loopback origin of the relay: http://127.0.0.1:<port>. */
  get origin(): string {
    return `http://127.0.0.1:${this.boundPort}`
  }

  /**
   * Bind 127.0.0.1 only. Tries the preferred port and its neighbours (+1…+10)
   * like the turbo server, then falls back to an OS-assigned port.
   */
  async listen(preferredPort: number = this.preferredPort): Promise<number> {
    if (this.closed) throw new Error('stream relay is closed')
    const ports: number[] = []
    if (preferredPort > 0) {
      for (let i = 0; i <= PORT_LADDER_SIZE; i++) ports.push(preferredPort + i)
    }
    ports.push(0)
    for (const port of ports) {
      const bound = await this.tryListen(port)
      if (bound !== null) {
        this.boundPort = bound
        return bound
      }
      if (this.closed) throw new Error('stream relay closed while starting')
    }
    throw new Error('could not bind the stream relay on any local port')
  }

  private tryListen(port: number): Promise<number | null> {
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
        this.server.listen({ port, host: '127.0.0.1' })
      } catch {
        finish(null)
      }
    })
  }

  /**
   * Open a relay session for one candidate (upstream URL + headers). The
   * returned handle carries the stable loopback URL and a proxy() helper for
   * subtitles or other upstream resources. Null when the URL is unusable or
   * the relay is not running.
   */
  createSession(input: Pick<StreamCandidate, 'url' | 'headers'>): RelaySession | null {
    if (this.closed || this.boundPort === 0) return null
    if (!input || typeof input.url !== 'string') return null
    let parsed: URL
    try {
      parsed = new URL(input.url)
    } catch {
      return null
    }
    if (!isHttpProtocol(parsed.protocol)) return null
    parsed.hash = ''

    const token = randomBytes(18).toString('base64url')
    const state: RelaySessionState = {
      baseUrl: parsed,
      headers: headersToRecord(input.headers),
      targets: new Map(),
      keys: new Map()
    }
    const key = this.registerTarget(state, parsed)
    this.sessions.set(token, state)
    const base = state.baseUrl
    return {
      token,
      url: this.relayUrl(token, key),
      proxy: (upstreamUrl: string): string | null => {
        if (!this.sessions.has(token)) return null
        if (typeof upstreamUrl !== 'string' || upstreamUrl.trim() === '') return null
        let target: URL
        try {
          target = new URL(upstreamUrl, base)
        } catch {
          return null
        }
        if (!isHttpProtocol(target.protocol)) return null
        target.hash = ''
        return this.relayUrl(token, this.registerTarget(state, target))
      }
    }
  }

  /** Revoke one session (e.g. when playback stops). Pending URLs answer 403. */
  dropSession(token: string): void {
    this.sessions.delete(token)
  }

  /** Teardown: drop every session, destroy sockets and close the listener. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.sessions.clear()
    for (const socket of this.sockets) {
      try {
        socket.destroy()
      } catch {
        /* already gone */
      }
    }
    this.sockets.clear()
    await new Promise<void>(resolve => {
      try {
        this.server.close(() => resolve())
      } catch {
        resolve()
      }
    })
    this.boundPort = 0
  }

  /* -------------------------------------------------------------- *
   * Sessions & routing
   * -------------------------------------------------------------- */

  private relayUrl(token: string, key: string): string {
    return `${this.origin}/d/${token}/${key}`
  }

  /**
   * Map one absolute upstream URL to a relay path key and remember it.
   * Same-origin resources keep their upstream path (`/d/<token>/<path>`);
   * cross-origin resources are prefixed with their host so the relay knows
   * where to fetch them.
   */
  private registerTarget(session: RelaySessionState, target: URL): string {
    const href = target.href
    const known = session.keys.get(href)
    if (known !== undefined) return known
    const path = target.pathname.replace(/^\/+/, '')
    const sameOrigin = target.origin === session.baseUrl.origin
    const baseKey = sameOrigin ? `${path}${target.search}` : `${target.host}/${path}${target.search}`
    let key = baseKey
    let n = 1
    while (session.targets.has(key) && session.targets.get(key)?.href !== href) {
      key = `${target.host}/${n}/${path}${target.search}`
      n++
    }
    session.targets.set(key, target)
    session.keys.set(href, key)
    return key
  }

  private resolveTarget(session: RelaySessionState, key: string): URL | null {
    const mapped = session.targets.get(key)
    if (mapped) return mapped
    // Same-origin fallback for the initial URL and plain relative requests.
    const clean = key.replace(/^\/+/, '')
    try {
      const candidate = new URL('/' + clean, session.baseUrl.origin)
      if (candidate.origin !== session.baseUrl.origin) return null
      candidate.hash = ''
      return candidate
    } catch {
      return null
    }
  }

  private endEmpty(res: ServerResponse, status: number): void {
    if (res.headersSent) {
      if (!res.writableEnded) res.end()
      return
    }
    res.writeHead(status, { 'Content-Length': 0 })
    res.end()
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Loopback only — the listener already binds 127.0.0.1; this is a
      // second gate in case the socket is ever reached another way.
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        this.endEmpty(res, 403)
        return
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Content-Length': 0,
          Allow: 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range'
        })
        res.end()
        return
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD, OPTIONS', 'Content-Length': 0 })
        res.end()
        return
      }
      const rawUrl = req.url ?? '/'
      const queryAt = rawUrl.indexOf('?')
      const rawPath = queryAt >= 0 ? rawUrl.slice(0, queryAt) : rawUrl
      const rawQuery = queryAt >= 0 ? rawUrl.slice(queryAt) : ''
      if (!rawPath.startsWith('/d/')) {
        this.endEmpty(res, 404)
        return
      }
      const rest = rawPath.slice(3)
      const slashAt = rest.indexOf('/')
      const token = slashAt >= 0 ? rest.slice(0, slashAt) : rest
      const session = token !== '' ? this.sessions.get(token) : undefined
      if (!session) {
        this.endEmpty(res, 403)
        return
      }
      if (slashAt < 0) {
        this.endEmpty(res, 404)
        return
      }
      const key = rest.slice(slashAt + 1) + rawQuery
      const target = this.resolveTarget(session, key)
      if (!target) {
        this.endEmpty(res, 404)
        return
      }
      await this.forward(req, res, token, session, target)
    } catch {
      if (!res.headersSent) this.endEmpty(res, 500)
      else if (!res.destroyed) res.destroy()
    }
  }

  /* -------------------------------------------------------------- *
   * Upstream fetch, playlist rewrite & passthrough
   * -------------------------------------------------------------- */

  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
    session: RelaySessionState,
    target: URL
  ): Promise<void> {
    const method: 'GET' | 'HEAD' = req.method === 'HEAD' ? 'HEAD' : 'GET'
    const controller = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) controller.abort()
    }
    res.on('close', onClose)

    // Session headers (never logged) + the client's Range, nothing else.
    const upstreamHeaders: Record<string, string> = { ...session.headers }
    const range = req.headers.range
    if (typeof range === 'string' && range.trim() !== '') upstreamHeaders.range = range

    let upstream: UpstreamResponse
    try {
      upstream = await requestUpstream(target, method, upstreamHeaders, controller.signal)
    } catch {
      res.off('close', onClose)
      if (!res.headersSent) this.endEmpty(res, 502)
      return
    }

    const { status, headers, stream, finalUrl } = upstream
    const contentType = typeof headers['content-type'] === 'string' ? headers['content-type'] : ''
    const ok = status >= 200 && status < 300
    const playlistLike =
      ok &&
      method === 'GET' &&
      (looksLikePlaylist(contentType, finalUrl.href) || looksLikePlaylist(contentType, target.href))

    if (playlistLike) {
      try {
        const original = await readBody(stream, MAX_PLAYLIST_BYTES)
        const text = original.toString('utf8')
        const isPlaylist = text.includes('#EXTM3U')
        const body = isPlaylist
          ? rewritePlaylist(text, finalUrl.href, absoluteUrl => {
              return this.relayUrl(token, this.registerTarget(session, new URL(absoluteUrl)))
            })
          : text
        const buf = Buffer.from(body, 'utf8')
        const outType = isPlaylist
          ? !contentType || /^(text\/plain|application\/octet-stream)\b/i.test(contentType)
            ? 'application/vnd.apple.mpegurl'
            : contentType
          : contentType || 'application/octet-stream'
        res.writeHead(status, {
          'content-type': outType,
          'content-length': String(buf.length),
          'cache-control': 'no-store'
        })
        res.end(buf)
      } catch {
        if (!res.headersSent) this.endEmpty(res, 502)
        else if (!res.destroyed) res.destroy()
      } finally {
        res.off('close', onClose)
      }
      return
    }

    const outHeaders: Record<string, string> = {}
    for (const name of PASS_HEADERS) {
      const value = headerToString(headers[name])
      if (value !== undefined) outHeaders[name] = value
    }
    res.writeHead(status, outHeaders)
    if (method === 'HEAD' || !stream.readable) {
      stream.resume()
      res.end()
      res.off('close', onClose)
      return
    }
    try {
      await pipeline(stream, res)
    } catch {
      /* client went away or upstream failed mid-stream */
      if (!res.destroyed) res.destroy()
    } finally {
      res.off('close', onClose)
    }
  }
}
