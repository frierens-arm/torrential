import { useCallback, useRef, useState } from 'react'
import type { StreamStats, StreamTarget } from '../../types.js'
import type { StreamEngine } from '../../engine/stream.js'
import { rankedLanAddresses } from '../../utils/lan.js'
import { canSharePhone } from '../../utils/phone.js'
import type { TorrentStreamContext } from './useStreamSession.js'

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

export const PHONE_IDLE: PhoneShareState = {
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
  label: string
  title?: string | null
  /** Magnet (or lazy magnet resolver) for a torrent next episode. */
  resolve: () => Promise<string | null>
  season: number | null
  episode: number
  /** Series key carried into the new stream route. */
  seriesKey?: string
}

export interface PhoneShareOptions {
  lanIp?: string
  getEngine: () => StreamEngine | null
  getStats: () => StreamStats | null
  getLastUrl: () => string | null
  /** Close the desktop player without ending the torrent stream. */
  closeLocalPlayer: () => void
  /** Re-open the desktop player on a stream URL (mirror switchback). */
  openLocalPlayer: (url: string, resumeAtSecs: number | null) => void
  /** Show the player block as the phone (desktop player closed). */
  setPhonePlayer: (label: string) => void
  /** Show a detached-player note when there is no URL to resume. */
  setDetachedPlayer: (label: string) => void
  /** Next episode provider for the phone page. */
  nextEpisode: () => NextEpisodeTarget | null
  /** Start the torrent for the next episode (auto-advance). */
  beginTorrent: (
    torrentId: string,
    target: StreamTarget,
    startAtSecs: number | null,
    context?: TorrentStreamContext
  ) => void
  /** True while a stream is tearing down. */
  isTearingDown: () => boolean
}

export interface PhoneShareHandle {
  phone: PhoneShareState
  togglePhoneShare: () => void
  cyclePhoneAddress: () => void
  startPhoneShare: (hostOverride?: string) => void
  /** True when `l` was pressed before the stream could start sharing. */
  isPending: () => boolean
  /** True when the phone itself asked for the next episode. */
  isAutoShare: () => boolean
  /** Reset phone state for a new stream, keeping auto-advance intent. */
  resetForStream: () => void
  /** Stop stale engines and drop all phone state (teardown). */
  cleanup: () => void
}

/**
 * LAN phone sharing + the phone page's auto-advance hand-off, extracted from
 * useStreamSession so engine lifecycle and phone handoff stay separate.
 */
export function usePhoneShare(opts: PhoneShareOptions): PhoneShareHandle {
  const [phone, setPhone] = useState<PhoneShareState>(PHONE_IDLE)
  const phoneRef = useRef<PhoneShareState>(PHONE_IDLE)
  phoneRef.current = phone
  const optsRef = useRef(opts)
  optsRef.current = opts

  const phonePendingRef = useRef(false)
  /** Engine the phone page is about to leave, kept alive for hand-off. */
  const staleEngineRef = useRef<StreamEngine | null>(null)
  const autoShareRef = useRef(false)
  const pendingLabelRef = useRef<{ label: string; title: string } | null>(null)

  const stopStaleEngine = useCallback((): void => {
    const stale = staleEngineRef.current
    staleEngineRef.current = null
    pendingLabelRef.current = null
    if (stale) void stale.stop().catch(() => {})
  }, [])

  const startPhoneShare = useCallback(
    (hostOverride?: string): void => {
      const o = optsRef.current
      const engine = o.getEngine()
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
      void engine.enablePhoneShare(hostOverride ?? o.lanIp).then(result => {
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
        o.closeLocalPlayer()
        o.setPhonePlayer('phone (scan the QR)')
        setPhone({
          active: true,
          pending: false,
          url: result.url,
          host: result.host,
          hosts,
          error: null,
          startAtSecs: result.startAtSecs
        })

        // ── auto-advance: the page asks what follows when the credits roll ──
        engine.setPhoneNext(
          o.nextEpisode
            ? () => {
                const target = o.nextEpisode()
                if (!target) return null
                return {
                  label: target.label,
                  title: target.title ?? null,
                  start: () => {
                    if (staleEngineRef.current || optsRef.current.isTearingDown()) return
                    staleEngineRef.current = engine
                    pendingLabelRef.current = {
                      label: target.label,
                      title: target.title ?? ''
                    }
                    autoShareRef.current = true
                    void target
                      .resolve()
                      .then(magnet => {
                        if (!magnet) {
                          staleEngineRef.current = null
                          pendingLabelRef.current = null
                          return
                        }
                        optsRef.current.beginTorrent(
                          magnet,
                          { kind: 'episode', season: target.season, episode: target.episode },
                          null,
                          { seriesKey: target.seriesKey, season: target.season, episode: target.episode }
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
          const timer = setTimeout(() => {
            if (staleEngineRef.current === stale) stopStaleEngine()
          }, 120_000)
          timer.unref?.()
        }
      })
    },
    [stopStaleEngine]
  )

  const togglePhoneShare = useCallback((): void => {
    const o = optsRef.current
    const current = phoneRef.current
    if (current.active) {
      const resumeAt = o.getStats()?.phonePositionSecs ?? null
      autoShareRef.current = false
      stopStaleEngine()
      o.getEngine()?.disablePhoneShare()
      setPhone(PHONE_IDLE)
      const url = o.getLastUrl()
      if (url) o.openLocalPlayer(url, resumeAt)
      else o.setDetachedPlayer('no local player — open the endpoint above')
      return
    }
    if (current.pending) {
      phonePendingRef.current = false
      setPhone(PHONE_IDLE)
      return
    }
    const phase = o.getStats()?.phase
    if (phase === 'error' || phase === 'stopped') {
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
  }, [startPhoneShare, stopStaleEngine])

  const cyclePhoneAddress = useCallback((): void => {
    const current = phoneRef.current
    if (!current.active) return
    const hosts = current.hosts.length > 0 ? current.hosts : rankedLanAddresses()
    if (hosts.length < 2) return
    const index = current.host ? hosts.indexOf(current.host) : -1
    const next = hosts[(index + 1) % hosts.length]
    if (next && next !== current.host) startPhoneShare(next)
  }, [startPhoneShare])

  const resetForStream = useCallback((): void => {
    phonePendingRef.current = false
    setPhone(PHONE_IDLE)
  }, [])

  const cleanup = useCallback((): void => {
    stopStaleEngine()
    autoShareRef.current = false
    phonePendingRef.current = false
    setPhone(PHONE_IDLE)
  }, [stopStaleEngine])

  return {
    phone,
    togglePhoneShare,
    cyclePhoneAddress,
    startPhoneShare,
    isPending: () => phonePendingRef.current,
    isAutoShare: () => autoShareRef.current,
    resetForStream,
    cleanup
  }
}
