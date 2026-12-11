import { useCallback, useRef, useState } from 'react'
import { useApp } from 'ink'
import type { ChildProcess } from 'node:child_process'
import type { KeptFile, ReadyInfo, StreamStats, StreamTarget } from '../../types.js'
import type { TorrentialConfig } from '../../config.js'
import { StreamEngine } from '../../engine/stream.js'
import type { EngineHost } from '../../engine/host.js'
import { resolveLaunchChain, trySpawnPlayer, killPlayer, type PlayerLaunch } from '../../utils/players.js'
import { formatBytes, truncateStart } from '../../utils/format.js'
import { rankedLanAddresses } from '../../utils/lan.js'
import { canSharePhone, formatClock } from '../../utils/phone.js'
import { log } from '../../utils/log.js'
import type { PlayerInfo } from '../screens/StreamScreen.js'

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * A player must live this long before its exit means "playback finished".
 *
 * Two real cases die instantly without ever showing a frame: `iina-cli`
 * handing the URL to an IINA app that is already running, and a launcher that
 * fails on a codec. Tearing the stream down for those would end a session the
 * user never watched — and on a switchback it would end it right after the
 * phone was stopped.
 */
const MIN_PLAYER_LIFETIME_MS = 2500

/** Live state of the "watch on your phone" share. */
export interface PhoneShareState {
  active: boolean
  /** Asked for before the stream was ready — it starts on 'ready'. */
  pending: boolean
  /** QR/landing-page URL while sharing, null otherwise. */
  url: string | null
  /** LAN address advertised on the QR. */
  host: string | null
  /** Every LAN address the phone could try, best first (host first). */
  hosts: string[]
  /** Actionable reason sharing could not start (no LAN IP, loopback bind…). */
  error: string | null
  /** Second the phone was told to start at (mirrored mid-film), if any. */
  startAtSecs: number | null
}

const PHONE_IDLE: PhoneShareState = {
  active: false,
  pending: false,
  url: null,
  host: null,
  hosts: [],
  error: null,
  startAtSecs: null
}

/** The episode after the one streaming, as the phone page sees it. */
export interface NextEpisodeTarget {
  /** Badge shown on the countdown card ("S01E02"). */
  label: string
  /** Release title for the card. */
  title?: string | null
  /**
   * Resolve the magnet to start. Async because some indexers only hand it
   * over from the detail page, exactly like the pre-flight card does.
   */
  resolve: () => Promise<string | null>
  /** null = absolute-numbering bucket (anime-style shows). */
  season: number | null
  episode: number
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
  /** Called before a stream starts (the screen flips to 'stream'). */
  onBegin: () => void
  /** Called once a stream is actually starting, with its target. */
  onStreamed?: (torrentId: string, target: StreamTarget) => void
  /**
   * Called after teardown finishes. Lives in App because only it knows which
   * screen the stream was launched from.
   */
  onTeardown: () => void
  /**
   * What plays after the current episode. Read when the phone's page asks, so
   * the answer describes the episode streaming now. Absent/null = a movie, a
   * magnet, or the last episode of the season: no auto-advance.
   */
  nextEpisode?: () => NextEpisodeTarget | null
}

export interface StreamSession {
  stats: StreamStats | null
  player: PlayerInfo | null
  /** Phone share state (QR URL, errors) for the stream screen. */
  phone: PhoneShareState
  /** Enable or revoke LAN sharing for the active stream (`l`). */
  togglePhoneShare: () => void
  /** Re-share on the next ranked LAN address (`a`) — VPN / second NIC fix. */
  cyclePhoneAddress: () => void
  /** "saved → …" note from a --keep teardown, shown on the search screen. */
  keepNote: string | null
  clearKeepNote: () => void
  beginStream: (torrentId: string, target?: StreamTarget, startAtSecs?: number | null) => void
  teardownStream: () => Promise<void>
  selectFile: (fileIndex: number) => void
  /** Full app shutdown: player, engine, shared client, then exit Ink. */
  shutdown: () => Promise<void>
}

/** Human line for a file --keep rescued out of the cache. */
function describeKept(kept: KeptFile): string {
  const pct = Math.floor((kept.progress ?? 0) * 100)
  const completeness = (kept.progress ?? 0) < 0.999 ? `${pct}% downloaded` : 'complete'
  return `saved → ${truncateStart(kept.destPath, 64)} (${formatBytes(kept.sizeBytes)}, ${completeness})`
}

/**
 * One stream's lifecycle: engine construction, player hand-off, stats, and
 * teardown. Extracted from App.tsx so the provider/search side and the
 * playback side cannot entangle, and so a future remote-player mode has a
 * single place to hook into.
 */
export function useStreamSession(opts: UseStreamSessionOptions): StreamSession {
  const { exit } = useApp()
  const [stats, setStats] = useState<StreamStats | null>(null)
  const [player, setPlayer] = useState<PlayerInfo | null>(null)
  const [phone, setPhone] = useState<PhoneShareState>(PHONE_IDLE)
  const [keepNote, setKeepNote] = useState<string | null>(null)

  const engineRef = useRef<StreamEngine | null>(null)
  const playerChildRef = useRef<ChildProcess | null>(null)
  const tearingDownRef = useRef(false)
  const shuttingDownRef = useRef(false)
  /** True while we are deliberately closing the player for phone hand-off. */
  const playerExitSuppressedRef = useRef(false)
  /**
   * A share requested before the stream could serve one. Pressing `l` during
   * metadata / priming used to do nothing at all, which is indistinguishable
   * from a broken feature; the intent is remembered and honoured on 'ready'.
   */
  const phonePendingRef = useRef(false)
  /** Endpoint of the current stream — where a revoked share resumes locally. */
  const lastUrlRef = useRef<string | null>(null)

  /**
   * The engine the phone page is about to leave. It stays alive just long
   * enough to tell that page where the next episode lives, then stops.
   */
  const staleEngineRef = useRef<StreamEngine | null>(null)
  /** True when the phone itself asked for the next episode. */
  const autoShareRef = useRef(false)
  /** Label/title of the episode the phone asked for, for the hand-off card. */
  const pendingLabelRef = useRef<{ label: string; title: string } | null>(null)
  /** beginStream reads this, so startPhoneShare can call it before it exists. */
  const beginStreamRef = useRef<
    (torrentId: string, target?: StreamTarget, startAtSecs?: number | null) => void
  >(() => {})

  const stopStaleEngine = useCallback((): void => {
    const stale = staleEngineRef.current
    staleEngineRef.current = null
    pendingLabelRef.current = null
    if (stale) void stale.stop().catch(() => {})
  }, [])

  const statsRef = useRef<StreamStats | null>(null)
  statsRef.current = stats
  const phoneRef = useRef<PhoneShareState>(PHONE_IDLE)
  phoneRef.current = phone

  // Latest options behind a ref: engine callbacks fire long after the render
  // that created them, and re-creating beginStream would restart playback.
  const optsRef = useRef(opts)
  optsRef.current = opts

  const teardownStream = useCallback(async (): Promise<void> => {
    if (tearingDownRef.current) return
    tearingDownRef.current = true
    // A hand-off page that never came back must not keep a torrent alive.
    stopStaleEngine()
    autoShareRef.current = false
    const child = playerChildRef.current
    playerChildRef.current = null
    const engine = engineRef.current
    engineRef.current = null
    phonePendingRef.current = false
    lastUrlRef.current = null
    setPlayer(null)
    setPhone(PHONE_IDLE)
    playerExitSuppressedRef.current = false
    log('stream:teardown', { player: child !== null, engine: engine !== null })
    if (child) await Promise.race([killPlayer(child), delay(2500)])
    if (engine) await Promise.race([engine.stop(), delay(3000)])
    tearingDownRef.current = false
    optsRef.current.onTeardown()
  }, [stopStaleEngine])

  /**
   * Close the desktop player without tearing the engine down.
   *
   * The player-exit → teardown wiring is suppressed for this one close: the
   * stream must survive losing its local player when the phone takes over.
   */
  const stopLocalPlayer = useCallback((): void => {
    const child = playerChildRef.current
    playerChildRef.current = null
    if (!child) return
    playerExitSuppressedRef.current = true
    void killPlayer(child).then(() => {
      playerExitSuppressedRef.current = false
    })
  }, [])

  /**
   * Hand the stream to a local player.
   *
   * Used both when a stream becomes ready and when a share is revoked — the
   * share closed the desktop player, so revoking used to leave playback with
   * nowhere to go.
   */
  const launchDesktopPlayer = useCallback(
    (url: string, resumeAtSecs: number | null = null): void => {
      const o = optsRef.current
      if (o.noPlayer) {
        setPlayer({ label: 'none (--no-player) — open the endpoint above', detached: true })
        return
      }
      const preference = o.playerOverride ?? o.config.default_player
      const { chain, note } = resolveLaunchChain(
        preference,
        o.config.player_fallbacks,
        url,
        o.config.player_flags,
        resumeAtSecs
      )
      if (chain.length === 0) {
        setPlayer({
          label: 'no player found — open the endpoint above manually',
          detached: true,
          note: 'install mpv or vlc (see README) or set default_player / --player to a binary you have'
        })
        return
      }
      void trySpawnPlayer(chain).then(({ child, launch }: { child: ChildProcess | null; launch: PlayerLaunch | null }) => {
        if (!child || !launch) {
          setPlayer({ label: 'player launch failed — open the endpoint above manually', detached: true, note })
          return
        }
        playerChildRef.current = child
        // Report the offset the argv really carries: a custom binary or the OS
        // opener cannot seek, and a note claiming otherwise would be a lie.
        const resumed = launch.startSecs ? `resumed at ${formatClock(launch.startSecs)}` : undefined
        setPlayer({ label: launch.name, detached: launch.detached, note: resumed ?? note })
        const launchedAt = Date.now()
        if (!launch.detached) {
          child.once('exit', () => {
            if (playerExitSuppressedRef.current) return // phone hand-off
            const livedMs = Date.now() - launchedAt
            if (livedMs < MIN_PLAYER_LIFETIME_MS) {
              // Never really played — keep the stream up instead of killing it.
              log('player:exited-early', { name: launch.name, livedMs })
              setPlayer({
                label: `${launch.name} closed straight away — open the endpoint above`,
                detached: true,
                note: 'press l to mirror again, or q to stop'
              })
              return
            }
            // Player window closed → stop streaming, keep the TUI alive.
            void teardownStream()
          })
        }
      })
    },
    [teardownStream]
  )

  /**
   * Move playback to the phone: expose the stream on the LAN and close the
   * desktop player without tearing the engine down. The engine keeps
   * downloading and seeding, and the turbo playhead follows the phone's
   * HTTP reads from here on out.
   *
   * `hostOverride` re-shares on a different address; the engine upgrades a
   * loopback-only socket itself, so no restart is ever required.
   */
  const startPhoneShare = useCallback(
    (hostOverride?: string): void => {
      const engine = engineRef.current
      if (!engine) {
        phonePendingRef.current = false
        setPhone({
        ...PHONE_IDLE,
        error: 'no active stream to share',
        hosts: rankedLanAddresses()
      })
        return
      }
      const hosts = rankedLanAddresses()
      void engine.enablePhoneShare(hostOverride ?? optsRef.current.lanIp).then(result => {
        if ('error' in result) {
          phonePendingRef.current = false
          setPhone({
            active: false,
            pending: false,
            url: null,
            host: null,
            hosts,
            error: result.error,
            startAtSecs: null
          })
          return
        }
        phonePendingRef.current = false
        stopLocalPlayer()
        setPlayer({ label: 'phone (scan the QR)', detached: true })
        setPhone({
          active: true,
          pending: false,
          url: result.url,
          host: result.host,
          hosts,
          error: null,
          startAtSecs: result.startAtSecs
        })

        // ── auto-advance ──
        // The page asks what follows when the credits roll. The answer is read
        // from the app at that moment, so a chain of episodes keeps working
        // without the phone doing anything between them.
        const o = optsRef.current
        engine.setPhoneNext(
          o.nextEpisode
            ? () => {
                const target = o.nextEpisode?.() ?? null
                if (!target) return null
                return {
                  label: target.label,
                  title: target.title ?? null,
                  start: () => {
                    // Guard: one hand-off at a time, and never mid-teardown.
                    if (staleEngineRef.current || tearingDownRef.current) return
                    staleEngineRef.current = engine
                    pendingLabelRef.current = {
                      label: target.label,
                      title: target.title ?? ''
                    }
                    autoShareRef.current = true
                    // The lazy magnet (1337x, nyaa) needs a fetch first. That
                    // is why the page polls instead of expecting a URL now.
                    void target
                      .resolve()
                      .then(magnet => {
                        if (!magnet) {
                          staleEngineRef.current = null
                          pendingLabelRef.current = null
                          return
                        }
                        beginStreamRef.current(
                          magnet,
                          { kind: 'episode', season: target.season, episode: target.episode },
                          null
                        )
                      })
                      .catch(() => {
                        staleEngineRef.current = null
                        pendingLabelRef.current = null
                      })
                  }
                }
              }
            : null
        )
        // This share was asked for by a page already playing: hand it over.
        const stale = staleEngineRef.current
        if (stale && stale !== engine) {
          const queued = pendingLabelRef.current
          stale.setPhoneHandoff(
            {
              pageUrl: result.url,
              playUrl: engine.sharePlayUrl,
              tickUrl: engine.shareTickUrl,
              label: queued?.label ?? '',
              title: queued?.title ?? ''
            },
            () => stopStaleEngine()
          )
          // A phone that never comes back must not leave two torrents running.
          const timer = setTimeout(() => {
            if (staleEngineRef.current === stale) stopStaleEngine()
          }, 120_000)
          timer.unref?.()
        }
      })
    },
    [stopLocalPlayer, stopStaleEngine]
  )

  const togglePhoneShare = useCallback((): void => {
    const current = phoneRef.current
    if (current.active) {
      // Take the phone's clock BEFORE revoking: disableSharing drops the
      // telemetry, and this number is where the desktop picks the film up.
      const resumeAt = statsRef.current?.phonePositionSecs ?? null
      autoShareRef.current = false
      stopStaleEngine()
      engineRef.current?.disablePhoneShare()
      setPhone(PHONE_IDLE)
      // The desktop player was closed at hand-off: give playback back to this
      // machine, on the same second the phone was on, with the stream intact.
      const url = lastUrlRef.current
      if (url) launchDesktopPlayer(url, resumeAt)
      else setPlayer({ label: 'no local player — open the endpoint above', detached: true })
      return
    }
    if (current.pending) {
      // `l` again cancels a queued share.
      phonePendingRef.current = false
      setPhone(PHONE_IDLE)
      return
    }
    const phase = statsRef.current?.phase
    if (phase === 'error' || phase === 'stopped') {
      // There is no stream to mirror, and no future 'ready' to wait for: a
      // queued share here would silently never start.
      setPhone({
        active: false,
        pending: false,
        url: null,
        host: null,
        hosts: rankedLanAddresses(),
        error: 'this stream has not started — pick a torrent, then press l',
        startAtSecs: null
      })
      return
    }
    if (!canSharePhone(phase)) {
      phonePendingRef.current = true
      setPhone({
        active: false,
        pending: true,
        url: null,
        host: null,
        hosts: rankedLanAddresses(),
        error: null,
        startAtSecs: null
      })
      return
    }
    startPhoneShare()
  }, [launchDesktopPlayer, startPhoneShare])

  const cyclePhoneAddress = useCallback((): void => {
    const current = phoneRef.current
    if (!current.active) return
    const hosts = current.hosts.length > 0 ? current.hosts : rankedLanAddresses()
    if (hosts.length < 2) return
    const index = current.host ? hosts.indexOf(current.host) : -1
    const next = hosts[(index + 1) % hosts.length]
    if (next && next !== current.host) startPhoneShare(next)
  }, [startPhoneShare])

  const beginStream = useCallback((torrentId: string, target: StreamTarget = { kind: 'auto' }, startAtSecs: number | null = null): void => {
    const o = optsRef.current
    setStats(null)
    setPlayer(null)
    setPhone(PHONE_IDLE)
    playerExitSuppressedRef.current = false
    phonePendingRef.current = false
    lastUrlRef.current = null
    o.onBegin()
    o.onStreamed?.(torrentId, target)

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
    engine.on('stats', s => setStats(s))
    engine.on('error', () => {
      /* stats carries the error surfaced in the UI */
    })
    engine.on('stopped', kept => {
      if (kept) setKeepNote(describeKept(kept))
    })

    engine.on('ready', (info: ReadyInfo) => {
      lastUrlRef.current = info.url
      if (o.phone || phonePendingRef.current || autoShareRef.current) {
        // --phone, `l` pressed while the stream was still coming up, or the
        // phone asked for the next episode: the phone is the player, so
        // nothing launches locally.
        startPhoneShare()
        return
      }
      launchDesktopPlayer(info.url, startAtSecs)
    })

    engine.start(torrentId, target).catch(() => {
      /* stats.phase === 'error' drives the error block in the UI */
    })
  }, [startPhoneShare, launchDesktopPlayer, teardownStream])

  // Late-bound: startPhoneShare owns the auto-advance callback, beginStream
  // owns the engine. Assigning after both exist keeps the graph acyclic.
  beginStreamRef.current = beginStream

  const selectFile = useCallback((fileIndex: number): void => {
    engineRef.current?.selectFile(fileIndex)
  }, [])

  const shutdown = useCallback(async (): Promise<void> => {
    if (shuttingDownRef.current) return
    shuttingDownRef.current = true
    const child = playerChildRef.current
    const engine = engineRef.current
    playerChildRef.current = null
    engineRef.current = null
    log('app:shutdown')
    if (child) void killPlayer(child)
    if (engine) await Promise.race([engine.stop(), delay(2500)])
    // The shared client is destroyed only on app exit.
    await Promise.race([optsRef.current.host.destroy(), delay(3500)])
    exit()
  }, [exit])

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
    teardownStream,
    selectFile,
    shutdown
  }
}
