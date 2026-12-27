import { useCallback, useRef, useState } from 'react'
import type { ChildProcess } from 'node:child_process'
import type { TorrentialConfig } from '../../config.js'
import type { DirectPlaybackSpec } from '../../utils/direct.js'
import { resolveDirectLaunchChain, resolveLaunchChain, trySpawnPlayer, killPlayer } from '../../utils/players.js'
import { openMpvClock, mpvSocketPath, type PlaybackClock } from '../../utils/mpv-ipc.js'
import { formatClock } from '../../utils/phone.js'
import { log } from '../../utils/log.js'
import type { PlayerInfo } from '../screens/StreamScreen.js'

/**
 * A player must live this long before its exit means "playback finished".
 * iina-cli handing the URL to an already-running IINA app and launchers that
 * fail on a codec both die instantly without ever showing a frame.
 */
export const MIN_PLAYER_LIFETIME_MS = 2500

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export interface LaunchRequest {
  url: string
  startAtSecs?: number | null
  /** Direct HLS spec (referer, subtitle, skip times); absent for torrent URLs. */
  direct?: DirectPlaybackSpec
  /** Called when a non-detached player exits after a real playback session. */
  onExit: (livedMs: number) => void
  /** Direct streams: the player died before a real session (broken candidate). */
  onEarlyExit?: (livedMs: number) => void
  /** Direct streams: no launchable player / spawn failed. */
  onLaunchFailed?: (reason: string) => void
  /** Playback clock events (mpv / IINA JSON IPC, when mpv_ipc is on). */
  onClockPosition?: (positionSecs: number) => void
  onClockDuration?: (durationSecs: number) => void
  onClockStatus?: (connected: boolean) => void
}

export interface UsePlayerOptions {
  config: TorrentialConfig
  noPlayer: boolean
  playerOverride?: string
}

export interface PlayerHandle {
  player: PlayerInfo | null
  setPlayer: (info: PlayerInfo | null) => void
  launch: (req: LaunchRequest) => void
  /** Kill the local player silently (teardown / phone hand-off). */
  close: () => Promise<void>
}

/**
 * Local player process lifecycle: resolve the launch chain, spawn, report
 * launch notes, watch for the close event, and (for direct streams with
 * mpv_ipc on) open the mpv/IINA playback clock on the IPC socket the argv
 * asked for. Extracted from the stream session so torrent and direct streams
 * share one player path.
 */
export function usePlayer(opts: UsePlayerOptions): PlayerHandle {
  const [player, setPlayer] = useState<PlayerInfo | null>(null)
  const childRef = useRef<ChildProcess | null>(null)
  const clockRef = useRef<PlaybackClock | null>(null)
  const suppressExitRef = useRef(false)
  const optsRef = useRef(opts)
  optsRef.current = opts

  const closeClock = useCallback((): void => {
    const clock = clockRef.current
    clockRef.current = null
    if (!clock) return
    void Promise.race([clock.close(), delay(1000)]).catch(() => {})
  }, [])

  const close = useCallback(async (): Promise<void> => {
    const child = childRef.current
    childRef.current = null
    closeClock()
    if (!child) return
    suppressExitRef.current = true
    try {
      await Promise.race([killPlayer(child), delay(2500)])
    } finally {
      suppressExitRef.current = false
    }
  }, [closeClock])

  const launch = useCallback(
    (req: LaunchRequest): void => {
      const o = optsRef.current
      if (o.noPlayer) {
        setPlayer({
          label: req.direct
            ? 'none (--no-player) — play the stream URL with the Referer header above'
            : 'none (--no-player) — open the endpoint above',
          detached: true
        })
        return
      }
      const preference = o.playerOverride ?? o.config.default_player
      // Playback clock: mpv and IINA get their IPC socket option; other
      // players ignore it. Only direct streams consume the clock events.
      const socketPath = req.direct && o.config.mpv_ipc ? mpvSocketPath() : null
      const { chain, note } = req.direct
        ? resolveDirectLaunchChain(
            preference,
            o.config.player_fallbacks,
            req.direct,
            o.config.player_flags,
            req.startAtSecs ?? null,
            socketPath
          )
        : resolveLaunchChain(
            preference,
            o.config.player_fallbacks,
            req.url,
            o.config.player_flags,
            req.startAtSecs ?? null
          )
      if (chain.length === 0) {
        setPlayer({
          label: req.direct
            ? 'no player found — direct streams need mpv, vlc or iina'
            : 'no player found — open the endpoint above manually',
          detached: true,
          note: req.direct
            ? 'install mpv or vlc, or set default_player / --player to a binary you have'
            : 'install mpv or vlc (see README) or set default_player / --player to a binary you have'
        })
        if (req.direct) {
          req.onLaunchFailed?.(
            note ?? 'no player found — direct streams need mpv, vlc or iina'
          )
        }
        return
      }
      void trySpawnPlayer(chain).then(({ child, launch }) => {
        if (!child || !launch) {
          setPlayer({
            label: req.direct
              ? 'player launch failed — direct streams need mpv, vlc or iina'
              : 'player launch failed — open the endpoint above manually',
            detached: true,
            note
          })
          if (req.direct) req.onLaunchFailed?.(note ?? 'player launch failed')
          return
        }
        childRef.current = child
        const notes: string[] = []
        if (launch.startSecs) notes.push(`resumed at ${formatClock(launch.startSecs)}`)
        if (note) notes.push(note)
        setPlayer({
          label: launch.name,
          detached: launch.detached,
          note: notes.length > 0 ? notes.join(' · ') : undefined
        })

        // Playback clock: connect to the mpv/IINA IPC socket the argv named.
        if (launch.ipcSocketPath) {
          closeClock()
          const clock = openMpvClock(launch.ipcSocketPath)
          clockRef.current = clock
          clock.on('position', event => req.onClockPosition?.(event.positionSecs))
          clock.on('duration', event => req.onClockDuration?.(event.durationSecs))
          clock.on('status', event => req.onClockStatus?.(event.connected))
        }

        const launchedAt = Date.now()
        if (!launch.detached) {
          child.once('exit', () => {
            if (suppressExitRef.current) return
            if (childRef.current === child) childRef.current = null
            closeClock()
            const livedMs = Date.now() - launchedAt
            if (livedMs < MIN_PLAYER_LIFETIME_MS) {
              log('player:exited-early', { name: launch.name, livedMs })
              setPlayer({
                label: req.direct
                  ? `${launch.name} closed straight away — check the player and press q to go back`
                  : `${launch.name} closed straight away — open the endpoint above`,
                detached: true,
                note: req.direct ? undefined : 'press l to mirror again, or q to stop'
              })
              req.onEarlyExit?.(livedMs)
              return
            }
            req.onExit(livedMs)
          })
        }
      })
    },
    [closeClock]
  )

  return { player, setPlayer, launch, close }
}
