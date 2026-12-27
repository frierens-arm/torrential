/**
 * Direct-stream helpers: turn a resolved anime SearchResult into what the
 * player and the stream screen need. No torrent engine involved.
 */

import type { SearchResult, SkipRange, StreamStats } from '../types.js'
import { pickDefaultSubtitle } from './hiyori.js'
import { pad2 } from './tv.js'

export interface DirectPlaybackSpec {
  /** HLS playlist URL. */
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

/** StreamStats snapshot for a direct stream. Torrent numbers stay zero and are not shown. */
export function buildDirectStats(row: SearchResult): StreamStats {
  const audio = row.audio ?? 'sub'
  const episode = row.episodeNumber ?? 0
  const subtitles = row.subtitles ?? []
  return {
    phase: 'streaming',
    title: row.title,
    fileName: `${row.title} ${directEpisodeLabel(row)}`,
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
    durationSecs: row.episodeDurationSecs ?? null,
    awaitingFile: false,
    backend: 'api',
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
  }
}
