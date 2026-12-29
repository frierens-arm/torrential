import { useCallback, useRef, useState } from 'react'
import { useApp } from 'ink'
import type {
  AudioTrack,
  KeptFile,
  ReadyInfo,
  SearchResult,
  StreamCandidate,
  StreamStats,
  StreamTarget
} from '../../types.js'
import type { TorrentialConfig } from '../../config.js'
import { StreamEngine } from '../../engine/stream.js'
import type { EngineHost } from '../../engine/host.js'
import { StreamRelay } from '../../streams/relay.js'
import { formatBytes, oneLine, truncateStart } from '../../utils/format.js'
import {
  applyClockSnapshot,
  buildCandidateStats,
  canCycleQualityBeforePlayback,
  directSkipNote,
  planCandidatePlayback,
  planStreamRetry,
  type CandidateMeta
} from '../../utils/direct.js'
import { sourceHealth } from '../../utils/health.js'
import { hasMpvSkipScript } from '../../utils/players.js'
import { pad2 } from '../../utils/tv.js'
import { log } from '../../utils/log.js'
import { usePlayer } from './usePlayer.js'
import { usePhoneShare, type NextEpisodeTarget, type PhoneShareState } from './usePhoneShare.js'

export type { NextEpisodeTarget, PhoneShareState }

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Series/episode context carried by a torrent stream for resume + next-up. */
export interface TorrentStreamContext {
  seriesKey?: string
  season?: number | null
  episode?: number | null
}

/** What started streaming, reported to the navigation layer. */
export type StreamStartInfo =
  | { kind: 'torrent'; torrentId: string; target: StreamTarget; context?: TorrentStreamContext }
  | { kind: 'direct'; row: SearchResult }

/** What ended, reported to the navigation layer after teardown. */
export type StreamTeardown =
  | {
      kind: 'torrent'
      finished: boolean
      stats: StreamStats | null
      context?: TorrentStreamContext
    }
  | {
      kind: 'direct'
      row: SearchResult
      finished: boolean
      elapsedSecs: number
      /** Clock position at stop (mpv/IINA IPC); null without a clock. */
      positionSecs: number | null
      /** Clock/API duration at stop; null when unknown. */
      durationSecs: number | null
      /** True when the stream ended on an error (no resume, no next-up). */
      failed: boolean
      audio: AudioTrack
      stats: StreamStats | null
    }

/** Input for one direct stream-lane playback (movie, episode or anime). */
export interface DirectPlayInput {
  /** Canonical row describing the title/episode (stats, resume, next-up). */
  row: SearchResult
  /** The selected candidate. */
  candidate: StreamCandidate
  /** Ordered candidates for fallback/quality cycling (defaults to [candidate]). */
  queue?: readonly StreamCandidate[]
  startAtSecs?: number | null
}

/** Live view of the direct candidate on screen (for StreamScreen). */
export interface DirectViewState {
  candidate: StreamCandidate
  /** 0-based index in the queue (quality / fallback position). */
  index: number
  total: number
  /** True when the playback URL and subtitles go through the loopback relay. */
  relayed: boolean
  /** ms timestamp the candidate launched (wall-clock elapsed fallback). */
  startedAt: number
  /** True once the mpv/IINA IPC clock is connected. */
  clockConnected: boolean
}

export interface UseStreamSessionOptions {
  config: TorrentialConfig
  host: EngineHost
  noPlayer: boolean
  playerOverride?: string
  /** --phone: skip the desktop player and share to the LAN as soon as possible. */
  phone?: boolean
  /** --lan-ip: advertise this address instead of auto-detecting one. */
  lanIp?: string
  /** --keep: rescue the streamed file into config.keep_directory on stop. */
  keep: boolean
  /** Called when a stream starts (the navigation layer opens the stream route). */
  onBegin: (info: StreamStartInfo) => void
  /** Called after every teardown, with what happened. */
  onTeardown: (result: StreamTeardown) => void
  /**
   * What plays after the current episode. Read when the phone's page asks, so
   * the answer describes the episode streaming now. Absent/null = no
   * auto-advance.
   */
  nextEpisode?: () => NextEpisodeTarget | null
}

export interface StreamSession {
  stats: StreamStats | null
  player: ReturnType<typeof usePlayer>['player']
  /** Phone share state (QR URL, errors) for the stream screen. */
  phone: PhoneShareState
  togglePhoneShare: () => void
  cyclePhoneAddress: () => void
  keepNote: string | null
  clearKeepNote: () => void
  /** Direct-stream candidate view (quality/source/relay), null for torrents. */
  direct: DirectViewState | null
  /** Cycle to the next quality candidate before playback starts (q). */
  cycleQuality: () => void
  beginStream: (
    torrentId: string,
    target?: StreamTarget,
    startAtSecs?: number | null,
    context?: TorrentStreamContext
  ) => void
  /** Open a direct stream-lane candidate without touching WebTorrent. */
  beginDirectStream: (input: DirectPlayInput) => void
  teardownStream: (reason?: 'stop' | 'player-exit') => Promise<void>
  selectFile: (fileIndex: number) => void
  /** Full app shutdown: player, engine, relay, shared client, then exit Ink. */
  shutdown: () => Promise<void>
}

function describeKept(kept: KeptFile): string {
  const pct = Math.floor((kept.progress ?? 0) * 100)
  const completeness = (kept.progress ?? 0) < 0.999 ? `${pct}% downloaded` : 'complete'
  return `saved → ${truncateStart(kept.destPath, 64)} (${formatBytes(kept.sizeBytes)}, ${completeness})`
}

function candidateMetaFor(row: SearchResult, candidate: StreamCandidate): CandidateMeta {
  const episode = row.episodeNumber
  const mediaTitle = episode !== undefined ? `${row.title} S01E${pad2(episode)}` : row.title
  return {
    title: row.title,
    mediaTitle,
    episode: episode ?? 0,
    audio: row.audio === 'dub' ? 'dub' : 'sub',
    language: candidate.language,
    episodeTitle: row.episodeTitle,
    anilistId: row.anilistId,
    malId: row.malId,
    durationSecs: row.episodeDurationSecs ?? null
  }
}

interface DirectRuntime {
  row: SearchResult
  queue: StreamCandidate[]
  index: number
  startedAt: number
  startAtSecs: number | null
  retriesUsed: number
  relay: StreamRelay | null
  relayToken: string | null
  stats: StreamStats
}

interface LaunchDirectOptions {
  index: number
  startAtSecs: number | null
  retriesUsed: number
  /** True for retries/quality cycles that reuse the live relay session. */
  keepRelay?: boolean
}

/**
 * Stream session orchestration: torrent engine lifecycle + direct stream-lane
 * playback. Player process handling lives in usePlayer, phone sharing and
 * auto-advance hand-off live in usePhoneShare, and teardown reports an
 * explicit result instead of guessing which screen to show.
 *
 * Direct streams:
 *  - with `stream_relay` on, the candidate goes through the loopback relay
 *    (upstream headers stay on the relay session, subtitles are proxied);
 *  - with `stream_fallback` on, a failed candidate tries the next one once;
 *  - with `mpv_ipc` on and mpv/IINA, clock events feed
 *    StreamStats.positionSecs / durationSecs (never a fake percentage).
 */
export function useStreamSession(opts: UseStreamSessionOptions): StreamSession {
  const { exit } = useApp()
  const [stats, setStats] = useState<StreamStats | null>(null)
  const [keepNote, setKeepNote] = useState<string | null>(null)
  const [direct, setDirect] = useState<DirectViewState | null>(null)

  const playerHandle = usePlayer({
    config: opts.config,
    noPlayer: opts.noPlayer,
    playerOverride: opts.playerOverride
  })
  const { player, setPlayer } = playerHandle
  const statsRef = useRef<StreamStats | null>(null)
  statsRef.current = stats
  const engineRef = useRef<StreamEngine | null>(null)
  const tearingDownRef = useRef(false)
  const shuttingDownRef = useRef(false)
  const lastUrlRef = useRef<string | null>(null)
  const directRef = useRef<DirectRuntime | null>(null)
  const relayRef = useRef<StreamRelay | null>(null)
  const relayBootingRef = useRef<Promise<StreamRelay | null> | null>(null)
  const relayEpochRef = useRef(0)
  const directSeqRef = useRef(0)
  const torrentContextRef = useRef<TorrentStreamContext | undefined>(undefined)
  const optsRef = useRef(opts)
  optsRef.current = opts

  const teardownRef = useRef<(reason?: 'stop' | 'player-exit') => Promise<void>>(async () => {})
  const launchUrlRef = useRef<(url: string, startAtSecs: number | null) => void>(() => {})
  const beginStreamRef = useRef<
    (
      torrentId: string,
      target?: StreamTarget,
      startAtSecs?: number | null,
      context?: TorrentStreamContext
    ) => void
  >(() => {})

  const phoneHandle = usePhoneShare({
    lanIp: opts.lanIp,
    getEngine: () => engineRef.current,
    getStats: () => statsRef.current,
    getLastUrl: () => lastUrlRef.current,
    closeLocalPlayer: () => {
      void playerHandle.close()
    },
    openLocalPlayer: (url, resumeAtSecs) => launchUrlRef.current(url, resumeAtSecs),
    setPhonePlayer: label => setPlayer({ label, detached: true }),
    setDetachedPlayer: label => setPlayer({ label, detached: true }),
    nextEpisode: () => optsRef.current.nextEpisode?.() ?? null,
    beginTorrent: (torrentId, target, startAtSecs, context) =>
      beginStreamRef.current(torrentId, target, startAtSecs, context),
    isTearingDown: () => tearingDownRef.current
  })
  const {
    phone,
    togglePhoneShare,
    cyclePhoneAddress,
    startPhoneShare,
    resetForStream,
    cleanup: cleanupPhone
  } = phoneHandle

  /* ------------------------------------------------------------------ *
   * Relay + playback clock helpers
   * ------------------------------------------------------------------ */

  const ensureRelay = useCallback(async (): Promise<StreamRelay | null> => {
    if (relayRef.current) return relayRef.current
    const epoch = relayEpochRef.current
    if (!relayBootingRef.current) {
      relayBootingRef.current = (async () => {
        const relay = new StreamRelay()
        try {
          await relay.listen(0)
          if (relayEpochRef.current !== epoch) {
            await relay.close().catch(() => {})
            return null
          }
          relayRef.current = relay
          log('relay:listening', { port: relay.port })
          return relay
        } catch {
          log('relay:failed')
          return null
        } finally {
          relayBootingRef.current = null
        }
      })()
    }
    return relayBootingRef.current
  }, [])

  const updateDirectClock = useCallback((positionSecs?: number, durationSecs?: number): void => {
    const current = statsRef.current
    if (!current || current.backend !== 'api') return
    const next = applyClockSnapshot(current, {
      positionSecs: typeof positionSecs === 'number' ? positionSecs : null,
      durationSecs: typeof durationSecs === 'number' ? durationSecs : null
    })
    if (next === current) return
    statsRef.current = next
    if (directRef.current) directRef.current.stats = next
    setStats(next)
  }, [])

  const updateDirectClockRef = useRef(updateDirectClock)
  updateDirectClockRef.current = updateDirectClock

  const launchDirectCandidateRef = useRef<
    (input: DirectPlayInput, options: LaunchDirectOptions) => Promise<void>
  >(async () => {})

  const handleDirectFailure = useCallback((message: string): void => {
    const runtime = directRef.current
    if (!runtime || tearingDownRef.current) return
    const o = optsRef.current
    const failed = runtime.queue[runtime.index]
    if (failed) sourceHealth.failure(failed.sourceId, message)
    const nextIndex = planStreamRetry({
      fallbackEnabled: o.config.stream_fallback,
      retriesUsed: runtime.retriesUsed,
      index: runtime.index,
      total: runtime.queue.length
    })
    log('stream:direct-failed', {
      index: runtime.index,
      total: runtime.queue.length,
      retry: nextIndex !== null
    })
    if (nextIndex !== null) {
      runtime.retriesUsed += 1
      void launchDirectCandidateRef.current(
        { row: runtime.row, candidate: runtime.queue[nextIndex], queue: runtime.queue },
        {
          index: nextIndex,
          startAtSecs: runtime.startAtSecs,
          retriesUsed: runtime.retriesUsed,
          keepRelay: true
        }
      )
      return
    }
    const failedStats: StreamStats = {
      ...runtime.stats,
      phase: 'error',
      error: oneLine(message, 200) || 'direct stream failed',
      errorHint: 'the other lane is one key away — or press b to go back'
    }
    statsRef.current = failedStats
    runtime.stats = failedStats
    setStats(failedStats)
    setDirect(current => (current ? { ...current, clockConnected: false } : current))
  }, [])

  const handleDirectFailureRef = useRef(handleDirectFailure)
  handleDirectFailureRef.current = handleDirectFailure

  const launchDirectCandidate = useCallback(
    async (input: DirectPlayInput, options: LaunchDirectOptions): Promise<void> => {
      const o = optsRef.current
      const queue = input.queue && input.queue.length > 0 ? [...input.queue] : [input.candidate]
      const index = Math.max(0, Math.min(Math.trunc(options.index), queue.length - 1))
      const candidate = queue[index]
      if (!candidate) return
      const seq = ++directSeqRef.current
      await playerHandle.close()
      if (seq !== directSeqRef.current) return

      const prev = directRef.current
      if (prev?.relay && prev.relayToken) prev.relay.dropSession(prev.relayToken)
      let relay: StreamRelay | null = options.keepRelay
        ? (relayRef.current ?? prev?.relay ?? null)
        : null
      if (o.config.stream_relay) {
        if (!relay) relay = await ensureRelay()
      } else {
        relay = null
      }
      if (seq !== directSeqRef.current) return

      const session = relay ? relay.createSession({ url: candidate.url, headers: candidate.headers }) : null
      const meta = candidateMetaFor(input.row, candidate)
      const plan = planCandidatePlayback(candidate, meta, session)
      const directStats = buildCandidateStats(candidate, meta, plan.subtitles)
      const skipNote = directSkipNote(
        { ...input.row, intro: candidate.intro ?? null, outro: candidate.outro ?? null },
        hasMpvSkipScript()
      )
      if (skipNote && directStats.direct) directStats.direct.skipNote = skipNote
      const startedAt = Date.now()
      const runtime: DirectRuntime = {
        row: input.row,
        queue,
        index,
        startedAt,
        startAtSecs: options.startAtSecs,
        retriesUsed: options.retriesUsed,
        relay,
        relayToken: session?.token ?? null,
        stats: directStats
      }
      directRef.current = runtime
      statsRef.current = directStats
      setStats(directStats)
      setDirect({
        candidate,
        index,
        total: queue.length,
        relayed: plan.relayed,
        startedAt,
        clockConnected: false
      })
      log('stream:direct', { relayed: plan.relayed, index, total: queue.length })

      playerHandle.launch({
        url: plan.spec.url,
        startAtSecs: options.startAtSecs,
        direct: plan.spec,
        onExit: () => {
          void teardownRef.current('player-exit')
        },
        onEarlyExit: () => {
          handleDirectFailureRef.current('player closed before playback started')
        },
        onLaunchFailed: reason => {
          handleDirectFailureRef.current(oneLine(reason, 140) || 'player launch failed')
        },
        onClockPosition: secs => updateDirectClockRef.current(secs, undefined),
        onClockDuration: secs => updateDirectClockRef.current(undefined, secs),
        onClockStatus: connected =>
          setDirect(current => (current ? { ...current, clockConnected: connected } : current))
      })
    },
    [ensureRelay, playerHandle]
  )
  launchDirectCandidateRef.current = launchDirectCandidate

  /* ------------------------------------------------------------------ *
   * Torrent paths
   * ------------------------------------------------------------------ */

  /** Launch the desktop player for a torrent endpoint URL (no phone checks). */
  const launchTorrentLocal = useCallback(
    (url: string, startAtSecs: number | null): void => {
      lastUrlRef.current = url
      playerHandle.launch({
        url,
        startAtSecs,
        onExit: () => {
          void teardownRef.current('player-exit')
        }
      })
    },
    [playerHandle]
  )
  launchUrlRef.current = launchTorrentLocal

  /** Torrent engine 'ready': hand to the phone when asked, else local player. */
  const readyTorrent = useCallback(
    (url: string, startAtSecs: number | null): void => {
      lastUrlRef.current = url
      if (optsRef.current.phone || phoneHandle.isPending() || phoneHandle.isAutoShare()) {
        startPhoneShare()
        return
      }
      launchTorrentLocal(url, startAtSecs)
    },
    [phoneHandle, startPhoneShare, launchTorrentLocal]
  )

  const stopInternal = useCallback(
    async (reason: 'stop' | 'player-exit'): Promise<StreamTeardown | null> => {
      if (tearingDownRef.current) return null
      tearingDownRef.current = true
      directSeqRef.current++
      cleanupPhone()
      const directRuntime = directRef.current
      const engine = engineRef.current
      const finalStats = statsRef.current
      const context = torrentContextRef.current
      directRef.current = null
      engineRef.current = null
      torrentContextRef.current = undefined
      lastUrlRef.current = null
      log('stream:teardown', { player: playerHandle.player !== null, engine: engine !== null })
      await playerHandle.close()
      // Drop the relay session and close the loopback relay for this stream.
      relayEpochRef.current++
      const relay = relayRef.current ?? directRuntime?.relay ?? null
      relayRef.current = null
      if (relay) {
        if (directRuntime?.relayToken) {
          try {
            relay.dropSession(directRuntime.relayToken)
          } catch {
            /* already gone */
          }
        }
        await Promise.race([relay.close().catch(() => {}), delay(1500)])
      }
      if (engine) await Promise.race([engine.stop(), delay(3000)])
      setPlayer(null)
      setStats(null)
      setDirect(null)
      statsRef.current = null
      tearingDownRef.current = false

      if (directRuntime) {
        const elapsedSecs = Math.max(0, (Date.now() - directRuntime.startedAt) / 1000)
        const failed = finalStats?.phase === 'error'
        return {
          kind: 'direct',
          row: directRuntime.row,
          finished: reason === 'player-exit' && !failed,
          elapsedSecs,
          positionSecs: finalStats?.positionSecs ?? null,
          durationSecs: finalStats?.durationSecs ?? directRuntime.row.episodeDurationSecs ?? null,
          failed,
          audio: directRuntime.row.audio ?? 'sub',
          stats: finalStats
        }
      }
      if (finalStats || engine) {
        return {
          kind: 'torrent',
          finished: (finalStats?.progress ?? 0) >= 0.95,
          stats: finalStats,
          context
        }
      }
      return null
    },
    [cleanupPhone, playerHandle, setPlayer]
  )

  const teardownStream = useCallback(
    async (reason: 'stop' | 'player-exit' = 'stop'): Promise<void> => {
      const result = await stopInternal(reason)
      if (result) optsRef.current.onTeardown(result)
    },
    [stopInternal]
  )
  teardownRef.current = teardownStream

  const beginStream = useCallback(
    (
      torrentId: string,
      target: StreamTarget = { kind: 'auto' },
      startAtSecs: number | null = null,
      context?: TorrentStreamContext
    ): void => {
      const o = optsRef.current
      directSeqRef.current++
      directRef.current = null
      setDirect(null)
      torrentContextRef.current = context
      statsRef.current = null
      setStats(null)
      setPlayer(null)
      resetForStream()
      lastUrlRef.current = null
      o.onBegin({ kind: 'torrent', torrentId, target, context })

      const engine = new StreamEngine({
        host: o.host,
        cacheDir: o.config.cache_directory,
        port: o.config.port,
        metadataTimeoutMs: o.config.metadata_timeout * 1000,
        keepCache: o.config.keep_cache,
        keepDir: o.keep ? o.config.keep_directory : null,
        turbo: o.config.turbo,
        ramCacheMB: o.config.ram_cache_mb,
        headStartBytes: o.config.head_start_mb * 1_000_000,
        tailPrefetchBytes: o.config.tail_prefetch_mb * 1_000_000,
        windowSecs: o.config.window_secs,
        startAtSecs,
        preferLan: o.phone === true
      })
      engineRef.current = engine
      engine.on('stats', s => {
        statsRef.current = s
        setStats(s)
      })
      engine.on('error', () => {
        /* stats carries the error surfaced in the UI */
      })
      engine.on('stopped', kept => {
        if (kept) setKeepNote(describeKept(kept))
      })
      engine.on('ready', (info: ReadyInfo) => {
        readyTorrent(info.url, startAtSecs)
      })
      engine.start(torrentId, target).catch(() => {
        /* stats.phase === 'error' drives the error block in the UI */
      })
    },
    [readyTorrent, resetForStream, setPlayer]
  )
  beginStreamRef.current = beginStream

  /* ------------------------------------------------------------------ *
   * Direct stream-lane paths
   * ------------------------------------------------------------------ */

  const beginDirectStream = useCallback(
    (input: DirectPlayInput): void => {
      const o = optsRef.current
      if (!input || !input.row || !input.candidate) return
      directSeqRef.current++
      directRef.current = null
      engineRef.current = null
      torrentContextRef.current = undefined
      lastUrlRef.current = null
      resetForStream()
      setDirect(null)
      o.onBegin({ kind: 'direct', row: input.row })
      void launchDirectCandidateRef.current(input, {
        index: 0,
        startAtSecs: input.startAtSecs ?? null,
        retriesUsed: 0
      })
    },
    [resetForStream]
  )

  const cycleQuality = useCallback((): void => {
    const runtime = directRef.current
    if (!runtime || runtime.queue.length < 2) return
    const current = statsRef.current
    const elapsed = Math.max(0, (Date.now() - runtime.startedAt) / 1000)
    if (
      !canCycleQualityBeforePlayback({
        candidateCount: runtime.queue.length,
        phase: current?.phase ?? 'streaming',
        positionSecs: current?.positionSecs ?? null,
        elapsedSecs: elapsed
      })
    ) {
      return
    }
    const next = (runtime.index + 1) % runtime.queue.length
    log('stream:direct-quality', { index: next, total: runtime.queue.length })
    void launchDirectCandidateRef.current(
      { row: runtime.row, candidate: runtime.queue[next], queue: runtime.queue },
      {
        index: next,
        startAtSecs: runtime.startAtSecs,
        retriesUsed: runtime.retriesUsed,
        keepRelay: true
      }
    )
  }, [])

  const selectFile = useCallback((fileIndex: number): void => {
    engineRef.current?.selectFile(fileIndex)
  }, [])

  const shutdown = useCallback(async (): Promise<void> => {
    if (shuttingDownRef.current) return
    shuttingDownRef.current = true
    log('app:shutdown')
    const result = await stopInternal('stop')
    if (result) optsRef.current.onTeardown(result)
    await Promise.race([optsRef.current.host.destroy(), delay(3500)])
    exit()
  }, [exit, stopInternal])

  const clearKeepNote = useCallback((): void => setKeepNote(null), [])

  return {
    stats,
    player,
    phone,
    togglePhoneShare,
    cyclePhoneAddress,
    keepNote,
    clearKeepNote,
    direct,
    cycleQuality,
    beginStream,
    beginDirectStream,
    teardownStream,
    selectFile,
    shutdown
  }
}
