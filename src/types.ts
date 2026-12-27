/**
 * Shared domain types for torrential — TV-first, dual-mode edition.
 *
 * A search returns rows shaped by toTvResult() (see utils/tv.ts): episodic
 * rows carry show/scope and group into SERIES → SEASONS → EPISODES/PACKS;
 * rows that do not parse as episodic content (movies, junk) survive as
 * GENERIC rows (scope === undefined) — the session's content mode decides
 * how they are treated (see SearchMode below).
 *
 * Every row also carries a classifier verdict (media, see
 * utils/classify.ts) so the auto-mode router can send movie-heavy result
 * sets to the flat movie list instead of the TV tiers.
 */

import type { MediaKind } from './utils/classify.js'

/* ── stream-lane contracts (defined in streams/types.ts) ── */
export type {
  Lane,
  StreamHeaders,
  StreamCandidate,
  TitleId,
  StreamResolveInput,
  StreamSource
} from './streams/types.js'

export interface QualityInfo {
  resolution?: string
  codec?: string
  source?: string
}

/* ------------------------------------------------------------------ *
 * TV scope — what a torrent (or a file inside it) covers
 * ------------------------------------------------------------------ */

/**
 * Parsed season/episode coverage of a torrent title or file name.
 * Produced by parseTvTitle() in utils/tv.ts.
 */
export type TvScope =
  | {
      kind: 'episode'
      /** null = absolute numbering with no season marker (anime style). */
      season: number | null
      episode: number
      /** Present for multi-episode files ("S02E05-E08"). */
      episodes?: number[]
    }
  | {
      kind: 'pack'
      /** Season numbers covered; empty + complete = whole series. */
      seasons: number[]
      /** True for "Complete Series" / "S01-S05" collections. */
      complete?: boolean
    }

/** One subtitle track returned by the streaming API (a VTT file). */
export interface StreamSubtitle {
  url: string
  label: string
  language?: string | null
  default?: boolean
}

/** Intro/outro window in seconds, used for skip times. */
export interface SkipRange {
  start: number
  end: number
}

/** Audio track for an anime episode. */
export type AudioTrack = 'sub' | 'dub'

/** One row of the results table. */
export interface SearchResult {
  /** Stable dedupe id: infoHash when known, else `${provider}:${normalizedTitle}:${sizeBytes}`. */
  id: string
  provider: string
  title: string
  seeders: number
  leechers: number
  sizeBytes: number
  quality: QualityInfo
  /** Human readable upload date when the source exposes it. */
  uploaded?: string
  infoHash?: string
  /** Immediately available magnet (Pirate Bay builds these from info hashes). */
  magnet?: string
  /** Detail page URL for scrapers that resolve magnets lazily. */
  detailUrl?: string
  /** Lazily resolve a magnet link (memoized by the provider). */
  fetchMagnet?: () => Promise<string>

  /* ── TV shaping (attached by toTvResult in utils/tv.ts) ── */

  /** Cleaned, display-ready show name ("Breaking Bad"). TV rows always carry it. */
  show?: string
  /**
   * Parsed season/episode coverage. scope === undefined means a generic
   * (movie/junk) row, kept in auto/movies modes (see SearchMode).
   */
  scope?: TvScope
  /** Compact display label for the scope ("S02E05", "Season 2", "Complete"). */
  scopeLabel?: string

  /* ── media classification (attached by the aggregator) ── */

  /**
   * Classifier verdict for the raw release title (utils/classify.ts).
   * 'movie' rows feed the flat movie list; 'episode'/'season-pack' rows
   * feed the TV tiers; 'unknown' degrades silently to the 2.0.0 flow.
   */
  media?: { kind: MediaKind; confidence: number }

  /* ── direct-stream (anime) fields — absent on torrent rows ── */

  /** True for rows backed by a streaming API, not a torrent. */
  anime?: boolean
  /** AniList id of the show. */
  anilistId?: number
  /** MyAnimeList id when known (used for AniSkip). */
  malId?: number
  /** Episode number for an anime episode row. */
  episodeNumber?: number
  /** Audio track of this episode row. */
  audio?: AudioTrack
  /** Playable HLS playlist URL. */
  streamUrl?: string
  /** HTTP Referer required by the playlist, variants, segments and subtitles. */
  referer?: string
  /** Subtitle tracks returned with the watch response. */
  subtitles?: StreamSubtitle[]
  /** Intro window in seconds, when known. */
  intro?: SkipRange | null
  /** Outro window in seconds, when known. */
  outro?: SkipRange | null
  /** Streaming backend provider key (for example "bee" or "sun"). */
  animeProvider?: string
  /** Hiyori watch id ("watch/bee/154587/sub/anikoto-1"). */
  animeWatchId?: string
  /** Episode title returned by the API, when present. */
  episodeTitle?: string
  /** Show format for anime show rows ("TV", "MOVIE", …). */
  animeFormat?: string
  /** Release year for anime show rows. */
  animeYear?: number
  /** Total episode count for anime show rows. */
  episodeCount?: number
  /** Episode length in seconds from the streaming API, when present. */
  episodeDurationSecs?: number
  /** One-line error when a direct stream could not be resolved. */
  streamError?: string
}

/* ------------------------------------------------------------------ *
 * Content mode
 * ------------------------------------------------------------------ */

/**
 * Session content mode — what the hunt targets.
 *
 * Providers read it to pick their search route (1337x uses its TV category
 * scrape in 'tv' mode, the plain catalogue search in 'auto'/'movies'). Rows
 * are TAGGED, not filtered, in this release: mode-aware list filtering is
 * the next roadmap step.
 */
export type SearchMode = 'auto' | 'tv' | 'movies'

/* ------------------------------------------------------------------ *
 * Providers
 * ------------------------------------------------------------------ */

export interface ProviderInfo {
  id: string
  label: string
  host: string
  /**
   * Where results come from. 'torrent' rows are resolved to magnets and
   * streamed peer-to-peer; the 'api' slot is reserved for future
   * API-backed streaming backends (debrid / direct media APIs) that can
   * slot into the same search pipeline without touching the UI.
   */
  kind?: 'torrent' | 'api'
}

export type ProviderState = 'pending' | 'running' | 'done' | 'error'

export interface ProviderStatus extends ProviderInfo {
  state: ProviderState
  count: number
  error?: string
}

export type SearchEvent =
  | { type: 'provider-start'; provider: ProviderInfo }
  | { type: 'provider-done'; provider: ProviderInfo; count: number }
  | { type: 'provider-error'; provider: ProviderInfo; error: string }
  | { type: 'results'; provider: ProviderInfo; results: SearchResult[] }
  | { type: 'all-done' }

export interface Provider {
  info: ProviderInfo
  /**
   * `signal` is the session's cancellation token: a superseded search (new
   * query, /mode change, app exit) aborts it, and every HTTP request the
   * provider makes must be dropped with it instead of running to its timeout.
   */
  search(query: string, opts: {
    timeoutMs: number
    x1337Mirrors?: string[]
    mode?: SearchMode
    signal?: AbortSignal
  }): Promise<SearchResult[]>
}

/* ------------------------------------------------------------------ *
 * Streaming
 * ------------------------------------------------------------------ */

/**
 * Which file inside a torrent the engine should stream.
 *
 *  - auto:    engine decides — single video file plays directly; a
 *             multi-file season pack flips the UI into the interactive
 *             file picker (unless one file dwarfs the rest, e.g. samples)
 *  - episode: match the season/episode against FILE names (SxxExx,
 *             1xx and absolute-numbering forms all understood)
 *  - file:    exact index, as picked interactively
 */
export type StreamTarget =
  | { kind: 'auto' }
  | { kind: 'episode'; season: number | null; episode: number }
  | { kind: 'file'; fileIndex: number }

/** One file inside a torrent, as listed by the engine / file picker. */
export interface TorrentFileInfo {
  /** Index inside torrent.files — the value selectFile() expects. */
  index: number
  name: string
  path: string
  length: number
  isVideo: boolean
  /** TV scope parsed from the FILE name (episode packs label per file). */
  scope?: TvScope
  scopeLabel?: string
}

/** Info shown by StreamScreen for a direct (non-torrent) stream. */
export interface DirectStreamInfo {
  anilistId: number
  malId?: number
  title: string
  episode: number
  audio: AudioTrack
  provider: string
  episodeTitle?: string
  streamUrl: string
  referer?: string
  subtitles: StreamSubtitle[]
  /** Note about skip times and the mpv skip script, when relevant. */
  skipNote?: string
}

/** Live snapshot rendered by the stream screen. */
export interface StreamStats {
  phase: 'connecting' | 'metadata' | 'picking' | 'ready' | 'streaming' | 'done' | 'error' | 'stopped'
  /** Torrent display name (may be the info hash until metadata arrives). */
  title: string
  fileName: string
  fileSize: number
  fileIndex: number
  /** Total files / video files inside the torrent (season-pack context). */
  fileCount: number
  videoFileCount: number
  /** Local HTTP endpoint the player is pointed at. */
  url: string | null
  port: number
  /** Buffering progress of the target file (0..1). */
  progress: number
  /** Whole-torrent progress (0..1). */
  overallProgress: number
  downloaded: number
  downloadSpeed: number
  uploadSpeed: number
  peers: number
  timeRemaining: number
  warnings: string[]
  /** True while the turbo serving layer (playhead windows) is active. */
  turbo: boolean
  /** Estimated seconds of video ready in cache ahead of the playhead. */
  bufferAheadSecs: number | null
  /** Active HTTP readers from other devices — >0 means the phone is playing. */
  phones: number
  /** Where the phone is reading (0..1 of the file); null until it pulls bytes. */
  phoneProgress: number | null
  /** Seconds since the phone last pulled bytes; null until it pulls bytes. */
  phoneIdleSecs: number | null
  /** Playback clock the phone reported (seconds); null until it starts playing. */
  phonePositionSecs: number | null
  /** Duration the phone sees (seconds); null when it knows none (live remux). */
  phoneDurationSecs: number | null
  /** True while the phone reports that it is paused. */
  phonePaused: boolean
  /**
   * Bytes per second currently reaching the phone. A phone that buffers while
   * this machine has plenty cached shows a low number here — which is the
   * difference between "the swarm is behind" and "the phone link is".
   */
  phoneBytesPerSec: number | null
  /**
   * Where playback is, in seconds, for the saved resume point. Null until the
   * file duration is known (ffprobe) and a reader has started pulling bytes.
   */
  positionSecs: number | null
  /** Length of the streamed file, once probed; null when ffprobe is missing. */
  durationSecs: number | null
  /**
   * Multi-file torrent waiting on the interactive file picker: `files`
   * carries the candidate list; the UI calls engine.selectFile(index).
   */
  awaitingFile: boolean
  files?: TorrentFileInfo[]
  /**
   * Which backend is serving this stream. 'torrent' today; 'api' is the
   * reserved slot for a future direct-streaming fallback service.
   */
  backend: 'torrent' | 'api'
  /** Present only for direct (api) streams. */
  direct?: DirectStreamInfo
  error?: string
  /** Actionable next step shown with the error (dead swarm, port clash…). */
  errorHint?: string
}

export interface ReadyInfo {
  url: string
  title: string
  fileName: string
  fileSize: number
  fileIndex: number
  port: number
}

/** A file preserved via --keep: moved out of the cache before it is wiped. */
export interface KeptFile {
  fileName: string
  destPath: string
  sizeBytes: number
  /** Download completion 0..1 at the moment playback stopped. */
  progress: number
}
