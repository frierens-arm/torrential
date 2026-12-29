/**
 * Direct-stream helpers: turn a resolved anime SearchResult or a stream-lane
 * StreamCandidate into what the player, the source card and the stream screen
 * need. No torrent engine involved.
 */

import type {
  AudioTrack,
  DirectStreamInfo,
  SearchResult,
  SkipRange,
  StreamStats,
  StreamSubtitle
} from '../types.js'
import type { StreamCandidate } from '../streams/types.js'
import type { PlaybackClockSnapshot } from './mpv-ipc.js'
import { pickDefaultSubtitle } from './hiyori.js'
import { formatClock } from './phone.js'
import { pad2 } from './tv.js'

export interface DirectPlaybackSpec {
  /** HLS playlist URL (relay URL when the relay is on). */
  url: string
  /** HTTP Referer required by the CDN (playlist, variants, segments, subs). */
  referer?: string
  /** Title shown by the player: "<show> SxxExx". */
  title: string
  /** Default subtitle VTT URL, when the stream carries one. */
  subtitleUrl?: string | null
  intro?: SkipRange | null
  outro?: SkipRange | null
}

/** "<show> SxxExx" title for the player media title. */
export function directMediaTitle(row: SearchResult): string {
  const episode = row.episodeNumber ?? 0
  return `${row.title} S01E${pad2(episode)}`
}

/** "E01" label for the episode. */
export function directEpisodeLabel(row: SearchResult): string {
  return `E${pad2(row.episodeNumber ?? 0)}`
}

/** Build the mpv `--script-opts` value from intro/outro windows. */
export function buildSkipScriptOpts(intro?: SkipRange | null, outro?: SkipRange | null): string | null {
  const parts: string[] = []
  if (intro) {
    parts.push(`skip-op_start=${formatSeconds(intro.start)}`, `skip-op_end=${formatSeconds(intro.end)}`)
  }
  if (outro) {
    parts.push(`skip-ed_start=${formatSeconds(outro.start)}`, `skip-ed_end=${formatSeconds(outro.end)}`)
  }
  return parts.length > 0 ? parts.join(',') : null
}

function formatSeconds(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)))
}

/** Everything needed to launch the player for a resolved anime row. */
export function buildDirectPlaybackSpec(row: SearchResult): DirectPlaybackSpec | null {
  if (!row.streamUrl) return null
  const subtitle = pickDefaultSubtitle(row.subtitles ?? [])
  return {
    url: row.streamUrl,
    referer: row.referer,
    title: directMediaTitle(row),
    subtitleUrl: subtitle?.url ?? null,
    intro: row.intro ?? null,
    outro: row.outro ?? null
  }
}

/**
 * Note shown when skip times were passed but the mpv skip script looks
 * missing. Playback must never fail because of it.
 */
export function directSkipNote(row: SearchResult, skipScriptInstalled: boolean): string | undefined {
  const hasSkip = Boolean(row.intro || row.outro)
  if (!hasSkip || skipScriptInstalled) return undefined
  return 'skip times need the mpv skip script (ani-skip) — it was not found; playback works without it'
}

/* ------------------------------------------------------------------ *
 * Stream-lane candidates (movie / TV / anime)
 * ------------------------------------------------------------------ */

/** What the player, stats and stream screen need to know about one candidate. */
export interface CandidateMeta {
  /** Show / movie title. */
  title: string
  /** Media title passed to the player (for example "Frieren S01E01"). */
  mediaTitle: string
  episode?: number
  audio?: AudioTrack
  /** Audio language advertised by the candidate ("en", "sub", …). */
  language?: string
  episodeTitle?: string
  anilistId?: number
  malId?: number
  durationSecs?: number | null
}

/** The relay surface planCandidatePlayback needs (RelaySession fits). */
export interface PlaybackRelayLike {
  url: string
  proxy(upstreamUrl: string): string | null
}

export interface CandidatePlaybackPlan {
  spec: DirectPlaybackSpec
  /** Subtitle tracks for the screen (relay URLs when relayed). */
  subtitles: StreamSubtitle[]
  /** True when the playback URL and subtitles go through the loopback relay. */
  relayed: boolean
  /** Subtitle track the player gets by default. */
  defaultSubtitle: StreamSubtitle | null
}

/** Rewrite every subtitle URL through the relay proxy, dropping failures. */
export function proxySubtitles(
  subtitles: readonly StreamSubtitle[] | undefined | null,
  proxy: (url: string) => string | null
): StreamSubtitle[] {
  if (!Array.isArray(subtitles)) return []
  const out: StreamSubtitle[] = []
  for (const sub of subtitles) {
    if (!sub || typeof sub.url !== 'string' || sub.url.trim() === '') continue
    const url = proxy(sub.url)
    if (!url) continue
    out.push(sub.url === url ? sub : { ...sub, url })
  }
  return out
}

/**
 * Turn one resolved StreamCandidate into playback inputs. With a relay
 * session the player receives the relay URL and relayed subtitle URLs; the
 * upstream headers stay on the relay session (no Referer is passed to the
 * player). Without a relay (stream_relay off) the candidate URL is used
 * directly and the Referer rides on the player argv as before.
 */
export function planCandidatePlayback(
  candidate: StreamCandidate,
  meta: CandidateMeta,
  relay: PlaybackRelayLike | null
): CandidatePlaybackPlan {
  const relayed = relay !== null
  const subtitles = relayed
    ? proxySubtitles(candidate.subtitles, url => relay.proxy(url))
    : [...(candidate.subtitles ?? [])]
  const defaultSubtitle = pickDefaultSubtitle(subtitles)
  const referer = relayed ? undefined : candidate.headers?.referer
  const spec: DirectPlaybackSpec = {
    url: relayed ? relay.url : candidate.url,
    ...(referer ? { referer } : {}),
    title: meta.mediaTitle,
    subtitleUrl: defaultSubtitle?.url ?? null,
    intro: candidate.intro ?? null,
    outro: candidate.outro ?? null
  }
  return { spec, subtitles, relayed, defaultSubtitle }
}

function emptyDirectInfo(fields: {
  title: string
  fileName: string
  durationSecs: number | null
  direct: DirectStreamInfo
}): StreamStats {
  return {
    phase: 'streaming',
    title: fields.title,
    fileName: fields.fileName,
    fileSize: 0,
    fileIndex: 0,
    fileCount: 0,
    videoFileCount: 0,
    url: null,
    port: 0,
    progress: 0,
    overallProgress: 0,
    downloaded: 0,
    downloadSpeed: 0,
    uploadSpeed: 0,
    peers: 0,
    timeRemaining: 0,
    warnings: [],
    turbo: false,
    bufferAheadSecs: null,
    phones: 0,
    phoneProgress: null,
    phoneIdleSecs: null,
    phonePositionSecs: null,
    phoneDurationSecs: null,
    phonePaused: false,
    phoneBytesPerSec: null,
    positionSecs: null,
    durationSecs: fields.durationSecs,
    awaitingFile: false,
    backend: 'api',
    direct: fields.direct
  }
}

/** StreamStats snapshot for a direct stream. Torrent numbers stay zero and are not shown. */
export function buildDirectStats(row: SearchResult): StreamStats {
  const audio = row.audio ?? 'sub'
  const episode = row.episodeNumber ?? 0
  const subtitles = row.subtitles ?? []
  return emptyDirectInfo({
    title: row.title,
    fileName: `${row.title} ${directEpisodeLabel(row)}`,
    durationSecs: row.episodeDurationSecs ?? null,
    direct: {
      anilistId: row.anilistId ?? 0,
      malId: row.malId,
      title: row.title,
      episode,
      audio,
      provider: row.animeProvider ?? 'anime',
      episodeTitle: row.episodeTitle,
      streamUrl: row.streamUrl ?? '',
      referer: row.referer,
      subtitles
    }
  })
}

/** StreamStats snapshot for one stream-lane candidate (movie, episode or anime). */
export function buildCandidateStats(
  candidate: StreamCandidate,
  meta: CandidateMeta,
  subtitles: readonly StreamSubtitle[] = candidate.subtitles ?? []
): StreamStats {
  const audio: AudioTrack = meta.audio === 'dub' ? 'dub' : 'sub'
  const tracks = [...subtitles]
  return emptyDirectInfo({
    title: meta.title,
    fileName: meta.mediaTitle,
    durationSecs: meta.durationSecs ?? null,
    direct: {
      anilistId: meta.anilistId ?? 0,
      malId: meta.malId,
      title: meta.title,
      episode: meta.episode ?? 0,
      audio,
      provider: candidate.sourceId,
      episodeTitle: meta.episodeTitle,
      streamUrl: candidate.url,
      referer: candidate.headers?.referer,
      subtitles: tracks
    }
  })
}

/* ------------------------------------------------------------------ *
 * Playback clock (mpv / IINA IPC) → stats
 * ------------------------------------------------------------------ */

/**
 * Copy clock position/duration into a stats snapshot. A null value keeps the
 * existing number, so a duration event never clears a known position (and
 * the other way round). Returns the same object when nothing changed.
 */
export function applyClockSnapshot(
  stats: StreamStats,
  snapshot: Pick<PlaybackClockSnapshot, 'positionSecs' | 'durationSecs'>
): StreamStats {
  const positionSecs =
    typeof snapshot.positionSecs === 'number' &&
    Number.isFinite(snapshot.positionSecs) &&
    snapshot.positionSecs >= 0
      ? snapshot.positionSecs
      : stats.positionSecs
  const durationSecs =
    typeof snapshot.durationSecs === 'number' &&
    Number.isFinite(snapshot.durationSecs) &&
    snapshot.durationSecs > 0
      ? snapshot.durationSecs
      : stats.durationSecs
  if (positionSecs === stats.positionSecs && durationSecs === stats.durationSecs) return stats
  return { ...stats, positionSecs, durationSecs }
}

export interface DirectClockView {
  /** Clock position in seconds (null until mpv reports time-pos). */
  positionSecs: number | null
  /** Stream length from the clock or API metadata. */
  durationSecs: number | null
  /** Wall-clock seconds since the player launched (no-clock fallback). */
  elapsedSecs: number | null
}

/**
 * The clock line for the direct block. With a clock it shows position and
 * duration; without one it shows elapsed wall-clock time only. It never
 * produces a percentage.
 */
export function directClockLabel(view: DirectClockView): string | null {
  if (
    view.positionSecs !== null &&
    typeof view.positionSecs === 'number' &&
    Number.isFinite(view.positionSecs) &&
    view.positionSecs >= 0
  ) {
    const position = formatClock(view.positionSecs)
    if (
      view.durationSecs !== null &&
      typeof view.durationSecs === 'number' &&
      Number.isFinite(view.durationSecs) &&
      view.durationSecs > 0
    ) {
      return `at ${position} / ${formatClock(view.durationSecs)}`
    }
    return `at ${position}`
  }
  if (
    view.elapsedSecs !== null &&
    typeof view.elapsedSecs === 'number' &&
    Number.isFinite(view.elapsedSecs) &&
    view.elapsedSecs >= 0
  ) {
    return `elapsed ${formatClock(view.elapsedSecs)}`
  }
  return null
}

/** Seconds after launch during which q may still cycle quality. */
export const DIRECT_PLAYBACK_GRACE_SECS = 3

/**
 * True while q may cycle quality on a direct stream: more than one candidate
 * exists and playback has not visibly started (no clock position yet and the
 * player launch is still inside the grace window).
 */
export function canCycleQualityBeforePlayback(input: {
  candidateCount: number
  phase: StreamStats['phase']
  positionSecs: number | null
  elapsedSecs: number | null
}): boolean {
  if (input.candidateCount < 2) return false
  if (input.phase === 'error' || input.phase === 'stopped') return false
  if (input.positionSecs !== null && input.positionSecs > 0) return false
  if (input.elapsedSecs !== null && input.elapsedSecs >= DIRECT_PLAYBACK_GRACE_SECS) return false
  return true
}

/**
 * One fallback retry for the stream lane: with stream_fallback on, a failed
 * candidate tries the next candidate in the queue once before the error is
 * shown. Returns the next index, or null when the error must be surfaced.
 */
export function planStreamRetry(input: {
  fallbackEnabled: boolean
  retriesUsed: number
  index: number
  total: number
}): number | null {
  if (!input.fallbackEnabled) return null
  if (!Number.isFinite(input.retriesUsed) || input.retriesUsed >= 1) return null
  if (!Number.isFinite(input.index) || input.index < 0) return null
  if (input.index + 1 >= input.total) return null
  return input.index + 1
}

/** True when a torrent stream failed in a way that suggests a dead swarm. */
export function torrentFailureLooksDead(
  stats: Pick<StreamStats, 'phase' | 'error' | 'peers'> | null | undefined
): boolean {
  if (!stats || stats.phase !== 'error') return false
  const text = String(stats.error ?? '').toLowerCase()
  if (/swarm|metadata|dead|0 reachable|no peers|timed? ?out/.test(text)) return true
  return stats.peers === 0 && text.length > 0
}
