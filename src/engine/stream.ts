import net from 'node:net'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import WebTorrent, { type WebTorrentFile, type WebTorrentTorrent, type WebTorrentServer } from 'webtorrent'
import parseTorrent from 'parse-torrent'
import type { KeptFile, ReadyInfo, StreamStats, StreamTarget, TorrentFileInfo } from '../types.js'
import { TRACKERS, VIDEO_EXTENSIONS } from '../constants.js'
import { describeTorrentId, infoHashFromId } from '../utils/magnet.js'
import { moveFileToKeepDir } from '../utils/keep.js'
import { createShareToken, detectLanAddress } from '../utils/lan.js'
import { probeDurationSecs, remuxPlanFor } from '../utils/remux.js'
import { estimatePositionSecs } from '../utils/phone.js'
import { watchedPosition } from '../utils/resume.js'
import { parseTvTitle, scopeLabel } from '../utils/tv.js'
import { metaCachePath } from '../utils/cache.js'
import { log, logError } from '../utils/log.js'
import { EngineHost } from './host.js'
import {
  TurboServer,
  type PhoneHandoff,
  type PhoneNext,
  type TurboFile,
  type TurboSnapshot,
  type TurboTorrent
} from './turbo-server.js'

/* ------------------------------------------------------------------ *
 * Tiny typed event emitter
 * ------------------------------------------------------------------ */

export interface EngineError {
  message: string
  hint?: string
}

type EngineEvents = {
  stats: StreamStats
  ready: ReadyInfo
  error: EngineError
  /** Payload carries the file --keep rescued, or null. */
  stopped: KeptFile | null
}

type EventKey = keyof EngineEvents

export interface EngineOptions {
  /** The shared, pre-warmed WebTorrent client owner (one per app session). */
  host: EngineHost
  cacheDir: string
  /** Preferred local port; a nearby one is picked when busy. */
  port: number
  /** Milliseconds to wait for metadata before declaring the torrent dead. */
  metadataTimeoutMs: number
  /** Keep cached pieces on teardown instead of wiping them. */
  keepCache: boolean
  /** --keep: move the streamed file here (instead of wiping it) on teardown. */
  keepDir?: string | null
  /**
   * Turbo serving: custom HTTP layer with playhead tracking, an adaptive
   * rolling priority window and stall escalation. Falls back to
   * webtorrent's built-in server when disabled or unavailable.
   */
  turbo: boolean
  /** RAM budget (MB) for the piece cache in front of the disk store. 0 = webtorrent default. */
  ramCacheMB: number
  /** Head-start bytes fetched before the player ever opens a connection. */
  headStartBytes: number
  /** Tail bytes fetched in parallel (moov / Cues / idx1 live at file end). */
  tailPrefetchBytes: number
  /** Rolling window target in seconds of video ahead of the playhead. */
  windowSecs: number
  /**
   * Where playback should start, in seconds (resume). The desktop player gets
   * the seek flag; a phone share that starts first uses the same point.
   */
  startAtSecs?: number | null
  /** --phone: bind all interfaces up front so the LAN can reach the stream. */
  preferLan?: boolean
  /** Filled in by start() — used for stat snapshots before metadata lands. */
  torrentId?: string
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Pick the file we stream: largest video file, else largest file. */
export function pickStreamFile(files: WebTorrentFile[]): WebTorrentFile {
  const score = (f: WebTorrentFile): number => {
    const ext = path.extname(f.name ?? '').toLowerCase()
    return (VIDEO_EXTENSIONS.has(ext) ? 1e15 : 0) + f.length
  }
  return files.reduce((best, f) => (score(f) > score(best) ? f : best), files[0])
}

/** Describe every file in a torrent — picker rows + episode matching. */
export function describeFiles(files: WebTorrentFile[]): TorrentFileInfo[] {
  return files.map((f, index) => {
    const name = f.name ?? `file-${index}`
    const parsed = parseTvTitle(name)
    return {
      index,
      name,
      path: f.path ?? name,
      length: f.length ?? 0,
      isVideo: VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()),
      scope: parsed.scope ?? undefined,
      scopeLabel: parsed.scope ? scopeLabel(parsed.scope) : undefined
    }
  })
}

function largestInfo(infos: TorrentFileInfo[]): TorrentFileInfo {
  return infos.reduce((best, i) => (i.length > best.length ? i : best), infos[0])
}

/**
 * The single video file of a one-file torrent, or a file that dwarfs the
 * rest (a feature upload with sample clips). null → needs the picker.
 */
function dominantVideo(infos: TorrentFileInfo[]): TorrentFileInfo | null {
  const videos = infos.filter(i => i.isVideo).sort((a, b) => b.length - a.length)
  if (videos.length === 0) return null
  if (videos.length === 1) return videos[0]
  const [top, second] = videos
  if (top.length >= 100_000_000 && top.length >= second.length * 5) return top
  return null
}

/**
 * Find the file inside a multi-file torrent that carries the wanted
 * episode. Exact SxxExx / 1xx / absolute-numbering matches first, then
 * filename heuristics; null = no confident match → interactive picker.
 */
export function pickEpisodeFile(
  infos: TorrentFileInfo[],
  season: number | null,
  episode: number
): TorrentFileInfo | null {
  const candidates = infos.filter(i => i.isVideo)
  if (candidates.length === 0) return null

  // 1. exact scope match: same season (or same absolute numbering),
  //    exact episode or an episodes[] range covering it.
  const exact = candidates.filter(i => {
    const s = i.scope
    if (!s || s.kind !== 'episode') return false
    if (s.season !== season) return false
    if (s.episodes) return s.episodes.includes(episode)
    return s.episode === episode
  })
  if (exact.length > 0) return largestInfo(exact)

  // 2. season-less files when the hunt itself is absolute (anime buckets).
  if (season === null) {
    const absolute = candidates.filter(i => {
      const s = i.scope
      if (!s || s.kind !== 'episode') return false
      return s.season === null && (s.episode === episode || (s.episodes?.includes(episode) ?? false))
    })
    if (absolute.length > 0) return largestInfo(absolute)
  }

  // 3. filename nomenclature, most explicit first.
  const e2 = String(episode).padStart(2, '0')
  const patterns: RegExp[] =
    season !== null
      ? [
          new RegExp(`\\bS0?${season}\\s?-?\\s?E0?${episode}\\b`, 'i'),
          new RegExp(`\\b${season}x0?${episode}\\b`, 'i'),
          new RegExp(`(?<!\\d)0?${season}${e2}(?!\\d)`),
          new RegExp(`\\bE${e2}\\b`, 'i')
        ]
      : [
          new RegExp(` - 0?${episode}(?:v\\d+)?\\s*[.\\[(]`, 'i'),
          new RegExp(`\\bE${e2}\\b`, 'i'),
          new RegExp(`(?<!\\d)${e2}(?!\\d)`)
        ]
  for (const re of patterns) {
    const hits = candidates.filter(i => re.test(i.name))
    if (hits.length > 0) return largestInfo(hits)
  }
  return null
}

/** Reserve a free TCP port near `start` without holding it (TOCTOU-tolerant). */
function findFreePort(start: number, attempts = 10): Promise<number> {
  return new Promise(resolve => {
    const tryPort = (port: number, remaining: number): void => {
      const probe = net.createServer()
      probe.once('error', () => {
        if (remaining > 0) tryPort(port + 1, remaining - 1)
        else resolve(0) // let the OS choose
      })
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve(port))
      })
    }
    tryPort(start, attempts)
  })
}

/**
 * Verify webtorrent ≥ 2 route answers, using HEAD and a short timeout.
 * The package is pinned to ^3.0.21 (v2 routing), so this is a fast sanity
 * check — on any doubt we assume the v2 format instead of stalling startup.
 */
function probeStreamRoute(origin: string, infoHash: string, timeoutMs = 750): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const req = http.request(`${origin}/webtorrent/${infoHash}`, { method: 'HEAD' }, res => {
        const ok = (res.statusCode ?? 0) < 400
        res.resume()
        resolve(ok)
        req.destroy()
      })
      req.on('error', () => resolve(false))
      req.setTimeout(timeoutMs, () => {
        req.destroy()
        resolve(false)
      })
      req.end()
    } catch {
      resolve(false)
    }
  })
}

function waitForMetadata(torrent: WebTorrentTorrent, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (torrent.metadata) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('metadata never arrived'))
    }, timeoutMs)
    const onMetadata = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      torrent.removeListener('metadata', onMetadata)
      torrent.removeListener('error', onError)
    }
    torrent.on('metadata', onMetadata)
    torrent.on('error', onError)
  })
}

/* ------------------------------------------------------------------ *
 * The engine
 * ------------------------------------------------------------------ */

export class StreamEngine {
  private listeners: { [K in EventKey]?: Array<(payload: EngineEvents[K]) => void> } = {}

  on<K extends EventKey>(event: K, cb: (payload: EngineEvents[K]) => void): this {
    const list = (this.listeners[event] ??= []) as Array<(payload: EngineEvents[K]) => void>
    list.push(cb)
    return this
  }

  private emitEvent<K extends EventKey>(event: K, payload: EngineEvents[K]): void {
    const list = this.listeners[event] as Array<(payload: EngineEvents[K]) => void> | undefined
    if (list) for (const cb of [...list]) cb(payload)
  }

  private readonly opts: EngineOptions
  private client: WebTorrent | null = null
  private torrent: WebTorrentTorrent | null = null
  private server: WebTorrentServer | null = null
  private turboServer: TurboServer | null = null
  private targetFile: WebTorrentFile | null = null
  private fileIndex = 0
  /** Parsed per-file TV metadata (populated when torrent metadata lands). */
  private fileInfos: TorrentFileInfo[] | null = null
  /** True while a multi-file torrent waits on the interactive picker. */
  private awaitingFile = false
  /** What the caller asked us to stream (auto / episode / exact file). */
  private streamTarget: StreamTarget = { kind: 'auto' }
  private url: string | null = null
  private port = 0
  private phase: StreamStats['phase'] = 'connecting'
  private errorMessage: string | undefined
  private errorHint: string | undefined
  private warnings: string[] = []
  private statsTimer: ReturnType<typeof setInterval> | null = null
  private stopping = false
  private quietSince: number | null = null
  private deadWarned = false
  private stallWarned = false
  private bufferAheadSecs: number | null = null
  private phones = 0
  private phoneProgress: number | null = null
  private phoneIdleSecs: number | null = null
  private phonePositionSecs: number | null = null
  private phoneDurationSecs: number | null = null
  private phonePaused = false
  private phoneBytesPerSec: number | null = null
  /** Duration of the served file, for byte → timestamp hand-offs. */
  private durationSecs: number | null = null
  /** Where playback is, in seconds — saved as the resume point on teardown. */
  private positionSecs: number | null = null
  /** Wall clock of the first byte the player read; caps the resume position. */
  private playbackStartedAt: number | null = null
  /**
   * The head-sized band marked around a resume point, kept so it can be
   * released once the reader is past it (see prioritiseAt / releaseResumeWindow).
   */
  private resumeWindow: { from: number; to: number; endByte: number; stream: boolean } | null = null
  private metaCacheHit = false
  /** Wall clock when start() was called — timing for the debug log. */
  private startedAt = 0

  constructor(opts: EngineOptions) {
    this.opts = opts
  }

  get currentUrl(): string | null {
    return this.url
  }

  /**
   * Expose the active file to the LAN behind a fresh token.
   *
   * Returns the phone page URL plus the address it advertises, or an
   * actionable error string. Sharing is a turbo-server feature: the plain
   * webtorrent fallback binds loopback and has no playhead-aware window to
   * keep fed, so it is refused rather than silently degraded.
   *
   * A socket that fell back to loopback is upgraded in place (prepareLan)
   * instead of demanding a restart, because convincing a user to restart
   * mid-stream is not a recovery path. That is why this is async.
   */
  async enablePhoneShare(
    hostOverride?: string
  ): Promise<{ url: string; host: string; startAtSecs: number | null } | { error: string }> {
    const turbo = this.turboServer
    if (!turbo || !this.targetFile) {
      return { error: 'phone sharing needs an active turbo stream — drop --no-turbo' }
    }
    const override = (hostOverride ?? '').trim()
    const host = override.length > 0 ? override : (detectLanAddress()?.address ?? null)
    if (!host) {
      return { error: 'no LAN IPv4 address found — pass --lan-ip <your-computer-ip>' }
    }
    if (!turbo.lanCapable && !(await turbo.prepareLan())) {
      return { error: 'this stream server is loopback-only — restart with --phone' }
    }
    // Mirroring continues where the desktop player is, not at 0:00. The socket
    // only knows bytes, so the timestamp is the playhead mapped through the
    // file's duration (probed at start; null means "start from the beginning").
    const snap = turbo.getSnapshot()
    const mirrored = snap.remotePositionSecs ?? this.positionSecs
    // A resume offset is the floor: before the player has read a byte the
    // socket still says 0, so the phone must open where the episode was left.
    const requested = this.opts.startAtSecs ?? 0
    const startAtSecs =
      mirrored !== null && mirrored > requested
        ? Math.floor(mirrored)
        : requested > 0
          ? Math.floor(requested)
          : null
    // Containers a phone cannot demux are remuxed live when ffmpeg exists:
    // video copied, audio → AAC, straight into the response. No disk, no
    // re-encode, no second copy of the file.
    const remux = remuxPlanFor(this.url)
    const url = turbo.enableSharing(host, createShareToken(), remux, startAtSecs)
    log('stream:phone-share', {
      host,
      url,
      remux: remux?.command ?? null,
      startAtSecs: startAtSecs === null ? null : Math.round(startAtSecs)
    })
    return { url, host, startAtSecs }
  }

  /** Revoke the LAN token; the local stream keeps running. */
  disablePhoneShare(): void {
    this.turboServer?.disableSharing()
    log('stream:phone-share-off')
  }

  /**
   * Queue the episode after this one for the phone page. A provider, not a
   * value: the page asks when the credits roll, and by then the app may have
   * advanced once already. Null means "this is the last one".
   */
  setPhoneNext(next: (() => PhoneNext | null) | null): void {
    this.turboServer?.setPhoneNext(next)
  }

  /** Point the current page at the next episode's stream (auto-advance). */
  setPhoneHandoff(handoff: PhoneHandoff | null, onAcked?: () => void): void {
    this.turboServer?.setPhoneHandoff(handoff, onAcked)
  }

  /** Absolute URL the phone should play for this stream, or null. */
  get sharePlayUrl(): string | null {
    return this.turboServer?.sharePlayUrl ?? null
  }

  /** Absolute URL of the token-scoped playback beacon, or null. */
  get shareTickUrl(): string | null {
    return this.turboServer?.shareTickUrl ?? null
  }

  private addWarning(text: string): void {
    if (!this.warnings.includes(text)) {
      this.warnings = [...this.warnings, text].slice(-4)
    }
  }

  private snapshot(): StreamStats {
    const torrent = this.torrent
    const file = this.targetFile
    return {
      phase: this.phase,
      title: torrent?.name ?? describeTorrentId(this.opts.torrentId ?? ''),
      fileName: file?.name ?? 'resolving…',
      fileSize: file?.length ?? 0,
      fileIndex: this.fileIndex,
      fileCount: this.fileInfos?.length ?? torrent?.files.length ?? 0,
      videoFileCount: this.fileInfos ? this.fileInfos.filter(f => f.isVideo).length : 0,
      url: this.url,
      port: this.port,
      progress: file ? (file.progress ?? 0) : 0,
      overallProgress: torrent ? (torrent.progress ?? 0) : 0,
      downloaded: torrent ? (torrent.downloaded ?? 0) : 0,
      downloadSpeed: torrent ? (torrent.downloadSpeed ?? 0) : 0,
      uploadSpeed: torrent ? (torrent.uploadSpeed ?? 0) : 0,
      peers: torrent ? (torrent.numPeers ?? 0) : 0,
      timeRemaining: torrent ? (torrent.timeRemaining ?? 0) : 0,
      warnings: this.warnings,
      turbo: this.turboServer !== null,
      bufferAheadSecs: this.bufferAheadSecs,
      phones: this.phones,
      phoneProgress: this.phoneProgress,
      phoneIdleSecs: this.phoneIdleSecs,
      phonePositionSecs: this.phonePositionSecs,
      phoneDurationSecs: this.phoneDurationSecs,
      phonePaused: this.phonePaused,
      phoneBytesPerSec: this.phoneBytesPerSec,
      positionSecs: this.positionSecs,
      durationSecs: this.durationSecs,
      awaitingFile: this.awaitingFile,
      files: this.awaitingFile ? (this.fileInfos ?? undefined) : undefined,
      backend: 'torrent',
      error: this.errorMessage,
      errorHint: this.errorHint
    }
  }

  private emitStats(): void {
    this.emitEvent('stats', this.snapshot())
  }

  private fail(message: string, hint?: string): void {
    log('stream:failed', { message, hint })
    this.errorMessage = message
    this.errorHint = hint
    this.phase = 'error'
    this.emitStats()
    this.emitEvent('error', { message, hint })
  }

  /* ---------------------------------------------------------------- *
   * Metadata cache — the .torrent file is persisted per info-hash so
   * repeat streams skip the ut_metadata round-trip entirely.
   * ---------------------------------------------------------------- */

  private metaCachePath(infoHash: string): string {
    return metaCachePath(this.opts.cacheDir, infoHash)
  }

  private async loadCachedTorrentData(torrentId: string): Promise<{ data: Uint8Array; isPrivate: boolean } | null> {
    try {
      const hash = infoHashFromId(torrentId)
      if (!hash) return null
      const raw = await fs.promises.readFile(this.metaCachePath(hash))
      if (raw.byteLength === 0) return null
      const parsed = await parseTorrent(raw)
      if (!parsed || parsed.infoHash !== hash) return null
      return { data: new Uint8Array(raw), isPrivate: parsed.private === true }
    } catch {
      return null
    }
  }

  private saveMetadataCache(torrent: WebTorrentTorrent): void {
    try {
      const data = torrent.torrentFile
      if (!data || data.byteLength === 0) return
      const file = this.metaCachePath(torrent.infoHash)
      void fs.promises
        .mkdir(path.dirname(file), { recursive: true })
        .then(() => fs.promises.writeFile(file, data))
        .catch(() => {
          /* best effort — cache is a speedup, never a requirement */
        })
    } catch {
      /* best effort */
    }
  }

  /* ---------------------------------------------------------------- *
   * Head-start + tail prefetch
   *
   * Before the player opens a single connection we already mark the first
   * few megabytes as critical (first frame path) and the last couple as
   * high priority (MP4 moov atom / MKV Cues / AVI idx1 live at the end).
   * On slow links this collapses what used to be two serial player-driven
   * fetches into one parallel engine-driven fetch.
   * ---------------------------------------------------------------- */

  private applyPrefetchWindows(torrent: WebTorrentTorrent, file: WebTorrentFile): void {
    const pieceLength = torrent.pieceLength > 0 ? torrent.pieceLength : 0
    const lastPiece = torrent.pieces.length - 1
    if (pieceLength <= 0 || lastPiece < 0) return

    const fileStartPiece = Math.floor(file.offset / pieceLength)
    const headBytes = Math.min(this.opts.headStartBytes, file.length)
    let headEndPiece = fileStartPiece
    if (headBytes > 0) {
      headEndPiece = Math.min(lastPiece, Math.floor((file.offset + headBytes - 1) / pieceLength))
      try {
        torrent.select(fileStartPiece, headEndPiece, 3)
        torrent.critical(fileStartPiece, headEndPiece)
      } catch {
        /* prefetch is best effort */
      }
    }

    const tailBytes = Math.min(this.opts.tailPrefetchBytes, file.length)
    if (tailBytes > 0 && file.length > headBytes) {
      const tailStartByte = file.offset + (file.length - tailBytes)
      const tailStartPiece = Math.min(lastPiece, Math.floor(tailStartByte / pieceLength))
      if (tailStartPiece > headEndPiece) {
        try {
          torrent.select(tailStartPiece, lastPiece, 3)
          torrent.critical(tailStartPiece, lastPiece)
        } catch {
          /* prefetch is best effort */
        }
      }
    }
  }

  /**
   * Mark a head-sized window at `positionSecs` as high priority.
   *
   * The normal head-start fetches byte 0; when the player is told to resume at
   * 12:34 that is wasted bandwidth and the real start stays cold. This runs as
   * soon as the duration probe answers, before the player's first read lands.
   *
   * The band is registered in resumeWindow so releaseResumeWindow() can drop it
   * again: unlike the rolling window it never moves, and a band left at
   * priority 3 pulls bytes the player already has.
   */
  private prioritiseAt(
    torrent: WebTorrentTorrent,
    file: WebTorrentFile,
    durationSecs: number,
    positionSecs: number
  ): void {
    if (positionSecs <= 0 || durationSecs <= 0) return
    const pieceLength = torrent.pieceLength > 0 ? torrent.pieceLength : 0
    const lastPiece = torrent.pieces.length - 1
    if (pieceLength <= 0 || lastPiece < 0) return
    const ratio = Math.min(1, Math.max(0, positionSecs / durationSecs))
    const startInFile = Math.floor(file.length * ratio)
    const headBytes = Math.max(1, Math.min(this.opts.headStartBytes, file.length))
    const startByte = file.offset + startInFile
    const from = Math.floor(startByte / pieceLength)
    const to = Math.min(lastPiece, Math.floor((startByte + headBytes - 1) / pieceLength))
    if (from > to) return
    // A stream selection can be removed by exact match without clipping the
    // whole-file selection; the plain API is the fallback on webtorrent 2.
    const selector = torrent as unknown as TurboTorrent
    const streamSelection =
      typeof selector._select === 'function' && typeof selector._deselect === 'function'
    try {
      if (streamSelection) selector._select?.(from, to, 3, undefined, true)
      else torrent.select(from, to, 3)
      torrent.critical(from, to)
      this.resumeWindow = { from, to, endByte: startInFile + headBytes, stream: streamSelection }
    } catch {
      this.resumeWindow = null
    }
  }

  /**
   * Drop the resume band once the reader is past it.
   *
   * The rolling window follows the playhead, so by the time the reader reaches
   * the end of the band those bytes are either downloaded or covered by the
   * window that moved with it. Leaving the band selected only spends bandwidth
   * behind the picture.
   */
  private releaseResumeWindow(playheadByte: number): void {
    const band = this.resumeWindow
    const torrent = this.torrent
    if (!band || !torrent) return
    if (!Number.isFinite(playheadByte) || playheadByte < band.endByte) return
    this.resumeWindow = null
    const selector = torrent as unknown as TurboTorrent
    try {
      if (band.stream && typeof selector._deselect === 'function') {
        selector._deselect(band.from, band.to, true)
      } else {
        torrent.deselect(band.from, band.to)
      }
    } catch {
      /* already gone — fine */
    }
    log('stream:resume-window-released', { from: band.from, to: band.to, atByte: playheadByte })
  }

  /* ---------------------------------------------------------------- *
   * Lifecycle
   * ---------------------------------------------------------------- */

  /**
   * Add a torrent and bring the local stream server up.
   * Resolves once the endpoint is live; rejects on fatal problems
   * (dead swarm, invalid id, port trouble).
   */
  async start(torrentId: string, target: StreamTarget = { kind: 'auto' }): Promise<void> {
    this.startedAt = Date.now()
    log('stream:start', { torrent: describeTorrentId(torrentId), target: target.kind, turbo: this.opts.turbo })
    this.opts.torrentId = torrentId
    this.streamTarget = target
    this.stopping = false
    this.awaitingFile = false
    this.fileInfos = null
    this.phones = 0
    this.phoneProgress = null
    this.phoneIdleSecs = null
    this.phonePositionSecs = null
    this.phoneDurationSecs = null
    this.phonePaused = false
    this.phoneBytesPerSec = null
    this.durationSecs = null
    this.positionSecs = null
    this.playbackStartedAt = null
    this.resumeWindow = null
    this.phase = 'connecting'
    this.metaCacheHit = false
    this.emitStats()

    const client = this.opts.host.client
    this.client = client

    // ── bring the HTTP endpoint up while the swarm is still being contacted ──
    // (the turbo server doesn't need metadata to listen — only to answer)
    if (this.opts.turbo) {
      try {
        const turbo = new TurboServer({
          port: this.opts.port,
          windowSecs: this.opts.windowSecs,
          preferLan: this.opts.preferLan,
          resolveTorrent: hash => {
            const found = client.torrents.find(t => t.infoHash === hash)
            return (found as unknown as TurboTorrent) ?? null
          }
        })
        const port = await turbo.listen(this.opts.port)
        this.turboServer = turbo
        this.port = port
        log('stream:turbo-listen', { port })
      } catch (err) {
        // Turbo is a speedup, not a requirement — fall back to the
        // battle-tested webtorrent server below.
        this.turboServer = null
        logError('stream:turbo-bind-failed', err, { preferredPort: this.opts.port })
      }
    }

    // ── metadata fast path: reuse a previously saved .torrent when possible ──
    const cached = await this.loadCachedTorrentData(torrentId)
    this.metaCacheHit = cached !== null

    let torrent: WebTorrentTorrent
    try {
      const addOpts: Record<string, unknown> = {
        path: this.opts.cacheDir,
        deselect: true // nothing is downloaded until we select the stream file
      }
      if (this.opts.ramCacheMB > 0) {
        // Slots are pieces; assume a typical ~2 MB media piece so the RAM
        // budget lands in the right ballpark regardless of real piece size.
        addOpts.storeCacheSlots = Math.min(4096, Math.max(16, Math.round((this.opts.ramCacheMB * 1_000_000) / 2_000_000)))
      }
      if (cached) {
        // The saved .torrent already carries the original announce list; the
        // public tracker roster is merged on top unless the torrent is private.
        if (!cached.isPrivate) addOpts.announce = [...TRACKERS]
        torrent = client.add(cached.data, addOpts)
      } else {
        torrent = client.add(torrentId, addOpts)
      }
    } catch (err) {
      await this.destroyInternals()
      this.fail(
        `"${describeTorrentId(torrentId)}" is not a usable magnet or torrent URL`,
        'magnet links look like magnet:?xt=urn:btih:…'
      )
      throw err instanceof Error ? err : new Error(String(err))
    }
    this.torrent = torrent

    torrent.on('error', err => {
      if (!this.stopping) this.fail(err.message)
    })
    torrent.on('noPeers', (source: string) => {
      this.addWarning(`no peers via ${source} yet`)
    })

    try {
      await waitForMetadata(torrent, this.opts.metadataTimeoutMs)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await this.destroyInternals()
      const dead =
        message === 'metadata never arrived'
          ? `no metadata after ${Math.round(this.opts.metadataTimeoutMs / 1000)}s — this swarm looks dead (0 reachable seeds?)`
          : message
      this.fail(dead, 'try another result with more seeders, or check your connection')
      throw new Error(dead)
    }

    this.phase = 'metadata'
    this.emitStats()
    log('stream:metadata', {
      torrent: torrent.infoHash,
      cacheHit: this.metaCacheHit,
      files: torrent.files.length,
      tookMs: Date.now() - this.startedAt
    })
    this.saveMetadataCache(torrent)

    // ── TV file resolution: which file inside the torrent do we serve? ──
    const infos = describeFiles(torrent.files)
    this.fileInfos = infos
    const file = this.resolveTargetFile(infos, target)

    if (file === null) {
      // Multi-file torrent with no confident match — hand the choice to
      // the interactive picker. The engine sits idle (nothing selected)
      // until selectFile() names the file.
      this.awaitingFile = true
      this.phase = 'picking'
      this.emitStats()
      return
    }

    await this.activateFile(torrent, file)
  }

  /**
   * Resolve a StreamTarget against the parsed file list.
   * null = no confident answer → the UI takes over with the picker.
   */
  private resolveTargetFile(infos: TorrentFileInfo[], target: StreamTarget): WebTorrentFile | null {
    const torrent = this.torrent
    if (!torrent) return null

    if (target.kind === 'file') {
      return torrent.files[target.fileIndex] ?? null
    }

    if (target.kind === 'episode') {
      const hit = pickEpisodeFile(infos, target.season, target.episode)
      return hit ? (torrent.files[hit.index] ?? null) : null
    }

    // auto: a lone video file (or one that dwarfs the rest) plays
    // directly; genuine multi-file season packs go to the picker.
    const dominant = dominantVideo(infos)
    if (dominant) return torrent.files[dominant.index] ?? null
    if (infos.filter(i => i.isVideo).length === 0) {
      const biggest = infos.reduce((best, i) => (i.length > best.length ? i : best), infos[0])
      this.addWarning('no video file in this torrent — serving the largest file anyway')
      return torrent.files[biggest.index] ?? null
    }
    return null
  }

  /**
   * Answer to the interactive picker: stream `fileIndex` from the
   * awaiting state. Ignored when no pick is pending.
   */
  selectFile(fileIndex: number): void {
    if (!this.awaitingFile) return
    const torrent = this.torrent
    if (!torrent) return
    const file = torrent.files[fileIndex]
    if (!file) return
    this.awaitingFile = false
    this.phase = 'ready'
    this.emitStats()
    void this.activateFile(torrent, file).catch(() => {
      /* fail() already surfaced the error through the stats channel */
    })
  }

  /** Common activation path once the target file is known. */
  private async activateFile(torrent: WebTorrentTorrent, file: WebTorrentFile): Promise<void> {
    const client = this.client ?? this.opts.host.client
    this.targetFile = file
    this.fileIndex = torrent.files.indexOf(file)
    try {
      torrent.files.forEach(f => {
        try {
          f.deselect()
        } catch {
          /* already deselected */
        }
      })
      file.select() // whole file at priority 0 — spare bandwidth fills it
    } catch {
      /* selection is best-effort; the HTTP server drives critical pieces anyway */
    }

    // Race the player to the bytes: head + tail are already moving before
    // the player's first Range request arrives.
    this.applyPrefetchWindows(torrent, file)

    // ── resolve the URL the player will open ──
    if (this.turboServer) {
      this.turboServer.attach(torrent as unknown as TurboTorrent, file as unknown as TurboFile)
      this.url = this.turboServer.canonicalUrl(torrent.infoHash, file as unknown as TurboFile)
    } else {
      try {
        const port = this.port !== 0 ? this.port : await findFreePort(this.opts.port)
        this.port = port
        const server = client.createServer()
        this.server = server
        await new Promise<void>((resolve, reject) => {
          const httpServer = server.listen(port, '127.0.0.1') as unknown as {
            once?: (ev: string, cb: (...args: unknown[]) => void) => void
          }
          const onError = (err: unknown): void =>
            reject(err instanceof Error ? err : new Error(String(err)))
          const onListening = (): void => resolve()
          if (httpServer?.once) {
            httpServer.once('error', onError)
            httpServer.once('listening', onListening)
          } else {
            resolve() // legacy API without events — assume it worked
          }
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await this.destroyInternals()
        this.fail(`could not start the local stream server: ${message}`, `is port ${this.opts.port} already in use?`)
        throw new Error(message)
      }

      const origin = `http://127.0.0.1:${this.port}`
      const segments = (file.path ?? file.name).split(/[\\/]/).map(encodeURIComponent).join('/')
      const v2Url = `${origin}/webtorrent/${torrent.infoHash}/${segments}`
      const v2Ok = await probeStreamRoute(origin, torrent.infoHash)
      if (v2Ok) {
        this.url = v2Url
      } else {
        // Legacy webtorrent 1.x routing: http://127.0.0.1:<port>/<fileIndex>
        this.url = `${origin}/${this.fileIndex}`
        this.addWarning('using legacy stream URL format')
      }
    }

    // Duration is only used to translate the playhead (bytes) into a clock for
    // a phone hand-off; probe it in the background so it never delays playback.
    const endpoint = this.url
    if (endpoint) {
      void probeDurationSecs(endpoint).then(secs => {
        this.durationSecs = secs
        // A resumed stream starts in the middle of the file: fetch that window
        // first instead of waiting for the player's first Range request.
        if (secs !== null && this.torrent && !this.stopping) {
          this.prioritiseAt(this.torrent, file, secs, this.opts.startAtSecs ?? 0)
        }
        log('stream:duration', { secs })
      })
    }

    if (this.metaCacheHit) this.addWarning('metadata cache hit — torrent known from a previous session')

    log('stream:ready', {
      torrent: torrent.infoHash,
      file: file.name,
      bytes: file.length,
      fileIndex: this.fileIndex,
      port: this.port,
      url: this.url,
      turbo: this.turboServer !== null,
      tookMs: Date.now() - this.startedAt
    })

    this.phase = 'streaming'
    this.emitStats()
    this.emitEvent('ready', {
      url: this.url,
      title: torrent.name,
      fileName: file.name,
      fileSize: file.length,
      fileIndex: this.fileIndex,
      port: this.port
    })

    torrent.on('done', () => {
      this.phase = 'done'
      this.emitStats()
    })

    // Live stats + stall detection at a calm 4 Hz.
    this.statsTimer = setInterval(() => {
      if (this.stopping) return
      const t = this.torrent
      if (!t) return
      const quiet = t.numPeers === 0 || t.downloadSpeed < 1
      if (quiet && this.phase !== 'done') {
        this.quietSince ??= Date.now()
        const quietFor = Date.now() - this.quietSince
        if (quietFor > 25_000 && !this.deadWarned) {
          this.deadWarned = true
          this.addWarning('swarm is quiet — no peers or data for 25s; this torrent may be dead')
        }
      } else {
        this.quietSince = null
      }

      // turbo telemetry → honest "buffering" feedback in the TUI
      let snap: TurboSnapshot | null = null
      try {
        snap = this.turboServer?.getSnapshot() ?? null
      } catch {
        snap = null
      }
      if (snap) {
        // A phone that has loaded the page but not started the video (iOS
        // blocks autoplay until a tap) still counts as connected: the TUI
        // must stop saying "waiting for your phone" the moment it arrives.
        this.phones = snap.remoteConnections > 0 ? snap.remoteConnections : snap.remoteSeen ? 1 : 0
        // Where the phone actually is, so a stalled hand-off reads as a number
        // instead of an endless "connected" label.
        const size = this.targetFile?.length ?? 0
        this.phoneProgress =
          snap.remotePlayheadByte !== null && size > 0
            ? Math.min(1, snap.remotePlayheadByte / size)
            : null
        this.phoneIdleSecs =
          snap.remoteLastReadAt !== null
            ? Math.max(0, Math.round((Date.now() - snap.remoteLastReadAt) / 1000))
            : null
        // The page's own clock is exact; the byte position is the fallback for
        // a phone that has not sent its first beacon yet.
        this.phonePositionSecs =
          snap.remotePositionSecs ?? estimatePositionSecs(snap.remotePlayheadByte, size, this.durationSecs)
        this.phoneDurationSecs = snap.remoteDurationSecs ?? (this.durationSecs ?? null)
        this.phonePaused = snap.remotePaused && this.phonePositionSecs !== null
        this.phoneBytesPerSec = snap.remoteBytesPerSec
        this.bufferAheadSecs = snap.bufferAheadSecs
        // Where playback is, for the resume point at teardown. The phone clock
        // is exact. The socket position is the reader's and runs ahead of the
        // picture by the player's cache (mpv reads up to 90 s), so the wall
        // clock since the first read caps it: the picture cannot be further
        // along than the time playback has had.
        const fromBytes = estimatePositionSecs(snap.playheadByte, size, this.durationSecs)
        if (this.playbackStartedAt === null && snap.playheadByte > 0) {
          this.playbackStartedAt = Date.now()
        }
        const elapsedSecs =
          this.playbackStartedAt !== null ? (Date.now() - this.playbackStartedAt) / 1000 : null
        this.positionSecs =
          this.phonePositionSecs ?? watchedPosition(fromBytes, elapsedSecs, this.opts.startAtSecs ?? 0)
        this.releaseResumeWindow(snap.playheadByte)
        if (snap.bufferAheadSecs !== null && snap.bufferAheadSecs < 10 && this.phase === 'streaming') {
          if (!this.stallWarned) {
            this.stallWarned = true
            this.addWarning('buffer ahead is low — the swarm is slower than playback right now')
          }
        } else if (snap.bufferAheadSecs !== null && snap.bufferAheadSecs > 25) {
          this.stallWarned = false
        }
      } else {
        this.bufferAheadSecs = null
        this.phones = 0
        this.phoneProgress = null
        this.phoneIdleSecs = null
        this.phonePositionSecs = null
        this.phonePaused = false
        this.phoneBytesPerSec = null
        this.positionSecs = null
      }

      this.emitStats()
    }, 250)
  }

  /**
   * Tear everything down: stats timer, HTTP server, torrent (the shared
   * client survives — the next stream reuses warm DHT/tracker state),
   * and (unless configured otherwise) the on-disk piece cache.
   *
   * With `keepDir` set, the streamed file is hoisted out of the cache and
   * moved there before the wipe — the disk still ends up clean, but the
   * movie survives in the user's media folder.
   */
  async stop(): Promise<KeptFile | null> {
    if (this.stopping) return null
    this.stopping = true
    if (this.statsTimer) {
      clearInterval(this.statsTimer)
      this.statsTimer = null
    }
    const torrentName = this.torrent?.name
    // Snapshot what --keep needs before destroyInternals() nulls the refs.
    const keepInfo =
      this.opts.keepDir && this.torrent && this.targetFile
        ? {
            src: path.resolve(this.opts.cacheDir, this.targetFile.path),
            fileName: this.targetFile.name,
            sizeBytes: this.targetFile.length,
            progress: this.targetFile.progress ?? 0
          }
        : null

    // Rescue the file BEFORE the destroy gauntlet: a rename completes in
    // microseconds on POSIX even while the store still has the file open,
    // so the movie is safe even if the process exits mid-teardown. Windows
    // can block renames of open files, so retry after destroy releases them.
    let kept = keepInfo ? await this.moveKeptFile(keepInfo, true) : null

    await this.destroyInternals()
    if (keepInfo && kept === null) {
      kept = await this.moveKeptFile(keepInfo, false)
    }
    if (!this.opts.keepCache && torrentName && torrentName.length > 0) {
      await this.wipeTorrentCache(torrentName)
    }
    this.phase = 'stopped'
    this.bufferAheadSecs = null
    this.emitStats()
    log('stream:stopped', { torrent: torrentName, kept: kept?.destPath ?? null, progress: kept?.progress ?? null })
    this.emitEvent('stopped', kept)
    return kept
  }

  /** Move the just-streamed file into opts.keepDir; never throws. */
  private async moveKeptFile(
    info: { src: string; fileName: string; sizeBytes: number; progress: number },
    quiet: boolean
  ): Promise<KeptFile | null> {
    try {
      const destPath = await moveFileToKeepDir(info.src, this.opts.keepDir!)
      if (!destPath) return null // nothing ever hit the disk
      return {
        fileName: info.fileName,
        destPath,
        sizeBytes: info.sizeBytes,
        progress: info.progress
      }
    } catch (err) {
      // quiet = first attempt, before destroy: a lock failure here is
      // expected on Windows and gets one retry after handles release.
      if (!quiet) {
        const message = err instanceof Error ? err.message : String(err)
        this.addWarning(`could not keep ${info.fileName}: ${message}`)
      }
      return null
    }
  }

  private async destroyInternals(): Promise<void> {
    if (this.statsTimer) {
      clearInterval(this.statsTimer)
      this.statsTimer = null
    }
    const turbo = this.turboServer
    const server = this.server
    const client = this.client
    const torrent = this.torrent
    this.turboServer = null
    this.server = null
    this.client = null
    this.torrent = null

    // Close the HTTP layer first — the player loses its source either way.
    if (turbo) {
      await Promise.race([turbo.close().catch(() => {}), delay(1500)])
    }
    if (server) {
      await new Promise<void>(resolve => {
        try {
          server.destroy(() => resolve())
          setTimeout(resolve, 2000).unref?.()
        } catch {
          resolve()
        }
      })
    }
    if (client && torrent) {
      // Remove only this torrent from the shared client. destroyStore: false
      // closes the store handles (unblocking Windows deletes) without
      // deleting data — the cache policy below handles that, and the DHT
      // routing table stays warm for the next stream.
      await new Promise<void>(resolve => {
        try {
          void Promise.resolve(client.remove(torrent, { destroyStore: false })).then(
            () => resolve(),
            () => resolve()
          )
          setTimeout(resolve, 3000).unref?.()
        } catch {
          resolve()
        }
      })
    }
  }

  /** Remove this torrent's cache folder, guarding against path escape. */
  private async wipeTorrentCache(torrentName: string): Promise<void> {
    try {
      const cacheRoot = path.resolve(this.opts.cacheDir)
      const target = path.resolve(cacheRoot, torrentName)
      if (target !== cacheRoot && target.startsWith(cacheRoot + path.sep)) {
        await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
      }
    } catch {
      // Windows file locks can briefly hold store files — non-fatal.
    }
  }
}
