/**
 * Stream-lane contracts shared by both lanes (torrent + direct stream).
 *
 * A StreamSource sits behind the unified search/results and returns ephemeral
 * StreamCandidate values. Candidates are resolved at play time and must never
 * be cached across runs (CDN tokens in URLs expire); only metadata and id
 * mappings may be cached.
 */

import type { AudioTrack, SkipRange, StreamSubtitle } from '../types.js'

export type Lane = 'torrent' | 'stream'

/** Upstream request headers a candidate needs. Never log these values. */
export interface StreamHeaders {
  referer?: string
  userAgent?: string
  cookie?: string
}

/** One playable option from a stream source. Ephemeral: resolve at play time. */
export interface StreamCandidate {
  sourceId: string            // 'hiyori' | 'vidsrc' | 'animesdk' | 'anicli' ...
  label: string               // display: 'hiyori 1080p sub'
  url: string                 // HLS .m3u8 or direct .mp4/.mkv
  headers?: StreamHeaders
  quality?: string            // '1080p' | '720p' | '480p' | undefined
  language?: string           // 'sub' | 'dub' | 'en' | ...
  subtitles?: StreamSubtitle[]
  intro?: SkipRange | null
  outro?: SkipRange | null
}

/** Canonical identity shared by both lanes. */
export interface TitleId {
  kind: 'movie' | 'series' | 'anime'
  imdb?: string               // 'tt1234567'
  anilistId?: number
  malId?: number
  title: string
  year?: number
}

/** What one stream source is asked to resolve. */
export interface StreamResolveInput {
  id: TitleId
  season?: number             // null/undefined for movies and anime
  episode?: number
  audio?: AudioTrack          // anime: sub/dub
}

/** One pluggable stream source (anime today, movies and TV next). */
export interface StreamSource {
  id: string
  label: string
  kind: 'api'
  /** Resolve one title or episode. Must never throw; return [] when unavailable. */
  resolve(
    input: StreamResolveInput,
    opts: { timeoutMs: number; signal?: AbortSignal }
  ): Promise<StreamCandidate[]>
}
