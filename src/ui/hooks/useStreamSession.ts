import { useCallback, useRef, useState } from 'react'
import { useApp } from 'ink'
import type {
  AudioTrack,
  KeptFile,
  ReadyInfo,
  SearchResult,
  StreamStats,
  StreamTarget
} from '../../types.js'
import type { TorrentialConfig } from '../../config.js'
import { StreamEngine } from '../../engine/stream.js'
import type { EngineHost } from '../../engine/host.js'
import { formatBytes, truncateStart } from '../../utils/format.js'
import { buildDirectPlaybackSpec, buildDirectStats, directSkipNote } from '../../utils/direct.js'
import { hasMpvSkipScript } from '../../utils/players.js'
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
      audio: AudioTrack
      stats: StreamStats | null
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
  beginStream: (
    torrentId: string,
    target?: StreamTarget,
    startAtSecs?: number | null,
    context?: TorrentStreamContext
  ) => void
  /** Open a direct HLS stream (anime) without touching WebTorrent. */
  beginDirectStream: (row: SearchResult, startAtSecs?: number | null) => void
  teardownStream: (reason?: 'stop' | 'player-exit') => Promise<void>
  selectFile: (fileIndex: number) => void
  /** Full app shutdown: player, engine, shared client, then exit Ink. */
  shutdown: () => Promise<void>
}

function describeKept(kept: KeptFile): string {
  const pct = Math.floor((kept.progress ?? 0) * 100)
  const completeness = (kept.progress ?? 0) < 0.999 ? `${pct}% downloaded` : 'complete'
  return `saved → ${truncateStart(kept.destPath, 64)} (${formatBytes(kept.sizeBytes)}, ${completeness})`
}

/**
 * Stream session orchestration: torrent engine lifecycle + direct HLS
 * playback. Player process handling lives in usePlayer, phone sharing and
 * auto-advance hand-off live in usePhoneShare, and teardown reports an
 * explicit result instead of guessing which screen to show.
 */
export function useStreamSession(opts: UseStreamSessionOptions): StreamSession {
  const { exit } = useApp()
  const [stats, setStats] = useState<StreamStats | null>(null)
  const [keepNote, setKeepNote] = useState<string | null>(null)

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
  const directRef = useRef<{ row: SearchResult; startedAt: number } | null>(null)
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
      cleanupPhone()
      const direct = directRef.current
      const engine = engineRef.current
      const finalStats = statsRef.current
      const context = torrentContextRef.current
      directRef.current = null
      engineRef.current = null
      torrentContextRef.current = undefined
      lastUrlRef.current = null
      log('stream:teardown', { player: playerHandle.player !== null, engine: engine !== null })
      await playerHandle.close()
      if (engine) await Promise.race([engine.stop(), delay(3000)])
      setPlayer(null)
      setStats(null)
      statsRef.current = null
      tearingDownRef.current = false

      if (direct) {
        const elapsedSecs = Math.max(0, (Date.now() - direct.startedAt) / 1000)
        return {
          kind: 'direct',
          row: direct.row,
          finished: reason === 'player-exit',
          elapsedSecs,
          audio: direct.row.audio ?? 'sub',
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
      directRef.current = null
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

  const beginDirectStream = useCallback(
    (row: SearchResult, startAtSecs: number | null = null): void => {
      if (!row.anime || !row.streamUrl) return
      const spec = buildDirectPlaybackSpec(row)
      if (!spec) return
      const o = optsRef.current
      const directStats = buildDirectStats(row)
      const skipNote = directSkipNote(row, hasMpvSkipScript())
      if (skipNote && directStats.direct) directStats.direct.skipNote = skipNote

      engineRef.current = null
      torrentContextRef.current = undefined
      lastUrlRef.current = null
      setPlayer(null)
      resetForStream()
      directRef.current = { row, startedAt: Date.now() }
      statsRef.current = directStats
      setStats(directStats)
      o.onBegin({ kind: 'direct', row })

      playerHandle.launch({
        url: spec.url,
        startAtSecs,
        direct: spec,
        onExit: () => {
          void teardownRef.current('player-exit')
        }
      })
    },
    [playerHandle, resetForStream, setPlayer]
  )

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
    beginStream,
    beginDirectStream,
    teardownStream,
    selectFile,
    shutdown
  }
}
