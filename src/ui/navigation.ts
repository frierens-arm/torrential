/**
 * One small navigation model for the TUI.
 *
 * Instead of ~20 parallel useState flags plus refs that mirror them, the app
 * keeps ONE route stack and a session audio preference. Every screen is a
 * route on that stack; back() is one pop(). Stale "where am I" refs disappear.
 *
 * Plain React state + reducer: no router dependency.
 */

import type { AudioTrack, Lane, SearchResult, StreamTarget } from '../types.js'
import type { SeasonRef } from '../utils/tv.js'

export type StreamRouteInfo =
  | { mode: 'direct'; row: SearchResult; card?: SourceCardContext }
  | {
      mode: 'torrent'
      target: StreamTarget
      seriesKey?: string
      season?: number | null
      episode?: number | null
      card?: SourceCardContext
    }

export interface ResultsRoute {
  kind: 'results'
  selected: number
  note?: string | null
}

export interface SeasonsRoute {
  kind: 'seasons'
  seriesKey: string
  selected: number
}

export interface EpisodesRoute {
  kind: 'episodes'
  seriesKey: string
  ref: SeasonRef
  selected: number
  note?: string | null
}

export interface DetailRoute {
  kind: 'detail'
  /** Movie rows pick from the flat movie list; series rows use ref/episode. */
  source: 'movie' | 'series'
  seriesKey?: string
  ref?: SeasonRef
  episode?: number | null
  index: number
}

export interface AnimeRoute {
  kind: 'anime'
  anilistId: number
  title: string
  selected: number
  /** Episode number to highlight (next-up / resume). */
  focusEpisode?: number
  /** Provider the session last played this show from (next-episode continuity). */
  preferredProvider?: string
  note?: string | null
  busy?: boolean
}

/** What one source card is about. Shared by the card, the stream route and fallback. */
export type SourceCardContext =
  | { kind: 'movie'; resultId: string; title: string }
  | { kind: 'episode'; seriesKey: string; ref: SeasonRef; episode: number; title: string }
  | { kind: 'pack'; seriesKey: string; ref: SeasonRef; title: string }
  | {
      kind: 'anime'
      anilistId: number
      malId?: number
      title: string
      episode: number
      audio: AudioTrack
      episodeTitle?: string
      episodeDurationSecs?: number
      animeProvider?: string
      year?: number
    }

export type SourceCardKind = SourceCardContext['kind']

/** Where the cursor is inside a source card: lane + per-lane index. */
export interface CardCursor {
  lane: Lane
  /** Index within the torrent list (0 when empty). */
  torrentIndex: number
  /** Index within the flat stream list (0 when empty). */
  streamIndex: number
}

export interface CardCounts {
  torrents: number
  streams: number
}

export interface SourceCardRoute extends CardCursor {
  kind: 'sourcecard'
  ctx: SourceCardContext
  note?: string | null
  /** Play this lane as soon as the card has rows (fallback / lane switch). */
  autoPlay?: Lane | null
}

export interface StreamRoute {
  kind: 'stream'
  info: StreamRouteInfo
}

export type Route =
  | { kind: 'search' }
  | ResultsRoute
  | SeasonsRoute
  | EpisodesRoute
  | DetailRoute
  | AnimeRoute
  | SourceCardRoute
  | StreamRoute

export interface NavState {
  stack: Route[]
  /** Sub/dub choice sticks for the whole session (default sub). */
  audio: AudioTrack
}

export const INITIAL_NAV: NavState = { stack: [{ kind: 'search' }], audio: 'sub' }

export type NavAction =
  | { type: 'push'; route: Route }
  | { type: 'pop' }
  | { type: 'replace'; route: Route }
  | { type: 'reset'; stack: Route[] }
  | { type: 'select'; index: number }
  | { type: 'setNote'; text: string | null }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setDetailIndex'; index: number }
  | { type: 'cardCursor'; cursor: CardCursor }
  | { type: 'cardNote'; text: string | null }
  | { type: 'setAudio'; audio: AudioTrack }
  | { type: 'toggleAudio' }
  | { type: 'rewindTo'; kind: Route['kind']; patch?: Record<string, unknown> }

type SelectableKind = 'results' | 'seasons' | 'episodes' | 'anime'

function hasSelection(route: Route): route is Extract<Route, { kind: SelectableKind }> {
  return (
    route.kind === 'results' ||
    route.kind === 'seasons' ||
    route.kind === 'episodes' ||
    route.kind === 'anime'
  )
}

function hasNote(route: Route): route is ResultsRoute | EpisodesRoute | AnimeRoute | SourceCardRoute {
  return (
    route.kind === 'results' ||
    route.kind === 'episodes' ||
    route.kind === 'anime' ||
    route.kind === 'sourcecard'
  )
}

export function currentRoute(state: NavState): Route {
  return state.stack[state.stack.length - 1] ?? { kind: 'search' }
}

export function canGoBack(state: NavState): boolean {
  return state.stack.length > 1
}

export function findLastRouteIndex(stack: Route[], kind: Route['kind']): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]?.kind === kind) return i
  }
  return -1
}

export function navReducer(state: NavState, action: NavAction): NavState {
  const top = currentRoute(state)
  switch (action.type) {
    case 'push':
      return { ...state, stack: [...state.stack, action.route] }
    case 'pop':
      if (state.stack.length <= 1) return state
      return { ...state, stack: state.stack.slice(0, -1) }
    case 'replace':
      if (state.stack.length === 0) return { ...state, stack: [action.route] }
      return { ...state, stack: [...state.stack.slice(0, -1), action.route] }
    case 'reset':
      return {
        ...state,
        stack: action.stack.length > 0 ? action.stack : [{ kind: 'search' }]
      }
    case 'select': {
      if (!hasSelection(top)) return state
      const index = Math.max(0, Math.floor(action.index))
      if (top.selected === index) return state
      return { ...state, stack: [...state.stack.slice(0, -1), { ...top, selected: index }] }
    }
    case 'setNote': {
      if (!hasNote(top)) return state
      if ((top.note ?? null) === action.text) return state
      const next: Route =
        top.kind === 'sourcecard'
          ? { ...top, note: action.text, autoPlay: null }
          : { ...top, note: action.text }
      return { ...state, stack: [...state.stack.slice(0, -1), next] }
    }
    case 'setBusy': {
      if (top.kind !== 'anime') return state
      if ((top.busy ?? false) === action.busy) return state
      return { ...state, stack: [...state.stack.slice(0, -1), { ...top, busy: action.busy }] }
    }
    case 'setDetailIndex': {
      if (top.kind !== 'detail') return state
      if (top.index === action.index) return state
      return { ...state, stack: [...state.stack.slice(0, -1), { ...top, index: action.index }] }
    }
    case 'cardCursor': {
      if (top.kind !== 'sourcecard') return state
      const c = action.cursor
      if (
        top.lane === c.lane &&
        top.torrentIndex === c.torrentIndex &&
        top.streamIndex === c.streamIndex &&
        (top.autoPlay ?? null) === null
      ) {
        return state
      }
      return {
        ...state,
        stack: [
          ...state.stack.slice(0, -1),
          {
            ...top,
            lane: c.lane,
            torrentIndex: c.torrentIndex,
            streamIndex: c.streamIndex,
            autoPlay: null
          }
        ]
      }
    }
    case 'cardNote': {
      if (top.kind !== 'sourcecard') return state
      if ((top.note ?? null) === action.text && (top.autoPlay ?? null) === null) return state
      return {
        ...state,
        stack: [
          ...state.stack.slice(0, -1),
          { ...top, note: action.text, autoPlay: null }
        ]
      }
    }
    case 'setAudio':
      return state.audio === action.audio ? state : { ...state, audio: action.audio }
    case 'toggleAudio':
      return { ...state, audio: state.audio === 'sub' ? 'dub' : 'sub' }
    case 'rewindTo': {
      const index = findLastRouteIndex(state.stack, action.kind)
      if (index < 0) return state
      const target = state.stack[index] as Route
      const updated = { ...target, ...(action.patch ?? {}) } as Route
      return { ...state, stack: [...state.stack.slice(0, index), updated] }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Source card cursor + lane rules (pure, unit-tested)
 * ------------------------------------------------------------------ */

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(Math.floor(value), min), Math.max(min, max))
}

export function normalizeCardCursor(cursor: CardCursor, counts: CardCounts): CardCursor {
  const torrents = Math.max(0, Math.trunc(counts.torrents || 0))
  const streams = Math.max(0, Math.trunc(counts.streams || 0))
  const torrentIndex = torrents > 0 ? clamp(cursor.torrentIndex, 0, torrents - 1) : 0
  const streamIndex = streams > 0 ? clamp(cursor.streamIndex, 0, streams - 1) : 0
  let lane: Lane = cursor.lane === 'stream' ? 'stream' : 'torrent'
  if (lane === 'torrent' && torrents === 0 && streams > 0) lane = 'stream'
  if (lane === 'stream' && streams === 0 && torrents > 0) lane = 'torrent'
  return { lane, torrentIndex, streamIndex }
}

/** Flat position of the cursor: torrents first, then streams. */
export function cardFlatIndex(cursor: CardCursor, counts: CardCounts): number {
  const c = normalizeCardCursor(cursor, counts)
  const torrents = Math.max(0, Math.trunc(counts.torrents || 0))
  return c.lane === 'torrent' ? c.torrentIndex : torrents + c.streamIndex
}

/** Move up/down through both sections of the card. */
export function moveCardCursor(cursor: CardCursor, delta: number, counts: CardCounts): CardCursor {
  const torrents = Math.max(0, Math.trunc(counts.torrents || 0))
  const streams = Math.max(0, Math.trunc(counts.streams || 0))
  const total = torrents + streams
  const c = normalizeCardCursor(cursor, counts)
  if (total === 0) return c
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0
  const next = clamp(cardFlatIndex(c, counts) + step, 0, total - 1)
  if (next < torrents) return { lane: 'torrent', torrentIndex: next, streamIndex: c.streamIndex }
  return { lane: 'stream', torrentIndex: c.torrentIndex, streamIndex: next - torrents }
}

/** Land on the remembered row of one lane; unchanged when that lane is empty. */
export function jumpCardLane(cursor: CardCursor, lane: Lane, counts: CardCounts): CardCursor {
  const c = normalizeCardCursor(cursor, counts)
  const available = lane === 'torrent' ? counts.torrents > 0 : counts.streams > 0
  if (!available) return c
  return normalizeCardCursor({ ...c, lane }, counts)
}

/** Next stream candidate (quality cycle) with wrap-around; needs 2+ streams. */
export function cycleCardStream(cursor: CardCursor, counts: CardCounts): CardCursor {
  const c = normalizeCardCursor(cursor, counts)
  const streams = Math.max(0, Math.trunc(counts.streams || 0))
  if (streams < 2) return c
  return normalizeCardCursor(
    { ...c, lane: 'stream', streamIndex: (c.streamIndex + 1) % streams },
    counts
  )
}

/** `1`..`9` picks the nth stream candidate (1-based), or null when absent. */
export function cardDigitCursor(
  cursor: CardCursor,
  digit: number,
  counts: CardCounts
): CardCursor | null {
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) return null
  const streams = Math.max(0, Math.trunc(counts.streams || 0))
  if (digit > streams) return null
  const c = normalizeCardCursor(cursor, counts)
  return normalizeCardCursor({ ...c, lane: 'stream', streamIndex: digit - 1 }, counts)
}

/**
 * The lane the card starts on: `prefer` decides; 'auto' uses the lane
 * remembered for this show (session memory), else torrents when present,
 * else streams.
 */
export function defaultCardLane(input: {
  prefer?: string | null
  remembered?: Lane | null
  hasTorrents: boolean
  streamsAvailable: boolean
}): Lane {
  const prefer = String(input.prefer ?? 'auto').trim().toLowerCase()
  const canTorrent = input.hasTorrents
  const canStream = input.streamsAvailable
  if (prefer === 'stream') return canStream ? 'stream' : 'torrent'
  if (prefer === 'torrent') return canTorrent ? 'torrent' : canStream ? 'stream' : 'torrent'
  if (input.remembered === 'stream' && canStream) return 'stream'
  if (input.remembered === 'torrent' && canTorrent) return 'torrent'
  if (canTorrent) return 'torrent'
  return canStream ? 'stream' : 'torrent'
}

/** Stable per-show key for the session lane memory. */
export function laneMemoryKey(ctx: SourceCardContext): string {
  if (ctx.kind === 'anime') return `anime:${ctx.anilistId}`
  if (ctx.kind === 'movie') return `movie:${ctx.resultId}`
  return `series:${ctx.seriesKey}`
}

export interface LaneFallbackOffer {
  failed: Lane
  /** The lane offered instead. */
  lane: Lane
  /** Key that triggers it on the stream screen. */
  key: 's' | 't'
  hint: string
}

/**
 * Offer the other lane after a failure on the stream screen, for the same
 * title or episode (no new search). Packs and cards without the other lane
 * offer nothing.
 */
export function fallbackOfferFor(input: {
  failed: Lane
  card: SourceCardContext | undefined | null
  otherAvailable: boolean
}): LaneFallbackOffer | null {
  const card = input.card
  if (!card || card.kind === 'pack') return null
  if (!input.otherAvailable) return null
  const noun = card.kind === 'movie' ? 'movie' : 'episode'
  if (input.failed === 'torrent') {
    return {
      failed: 'torrent',
      lane: 'stream',
      key: 's',
      hint: `press s to try a stream for this ${noun}`
    }
  }
  return {
    failed: 'stream',
    lane: 'torrent',
    key: 't',
    hint: `press t to try a torrent for this ${noun}`
  }
}
