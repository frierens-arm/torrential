import { useCallback, useRef, useState } from 'react'
import type { ChildProcess } from 'node:child_process'
import type { TorrentialConfig } from '../../config.js'
import type { DirectPlaybackSpec } from '../../utils/direct.js'
import { resolveDirectLaunchChain, resolveLaunchChain, trySpawnPlayer, killPlayer } from '../../utils/players.js'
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
 * launch notes, and watch for the close event. Extracted from the stream
 * session so torrent and direct streams share one player path.
 */
export function usePlayer(opts: UsePlayerOptions): PlayerHandle {
  const [player, setPlayer] = useState<PlayerInfo | null>(null)
  const childRef = useRef<ChildProcess | null>(null)
  const suppressExitRef = useRef(false)
  const optsRef = useRef(opts)
  optsRef.current = opts

  const close = useCallback(async (): Promise<void> => {
    const child = childRef.current
    childRef.current = null
    if (!child) return
    suppressExitRef.current = true
    try {
      await Promise.race([killPlayer(child), delay(2500)])
    } finally {
      suppressExitRef.current = false
    }
  }, [])

  const launch = useCallback((req: LaunchRequest): void => {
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
    const { chain, note } = req.direct
      ? resolveDirectLaunchChain(
          preference,
          o.config.player_fallbacks,
          req.direct,
          o.config.player_flags,
          req.startAtSecs ?? null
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
      const launchedAt = Date.now()
      if (!launch.detached) {
        child.once('exit', () => {
          if (suppressExitRef.current) return
          if (childRef.current === child) childRef.current = null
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
            return
          }
          req.onExit(livedMs)
        })
      }
    })
  }, [])

  return { player, setPlayer, launch, close }
}
