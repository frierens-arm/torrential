/**
 * One small navigation model for the TUI.
 *
 * Instead of ~20 parallel useState flags plus refs that mirror them, the app
 * keeps ONE route stack and a session audio preference. Every screen is a
 * route on that stack; back() is one pop(). Stale "where am I" refs disappear.
 *
 * Plain React state + reducer: no router dependency.
 */

import type { AudioTrack, SearchResult, StreamTarget } from '../types.js'
import type { SeasonRef } from '../utils/tv.js'

export type StreamRouteInfo =
  | { mode: 'direct'; row: SearchResult }
  | {
      mode: 'torrent'
      target: StreamTarget
      seriesKey?: string
      season?: number | null
      episode?: number | null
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

function hasNote(route: Route): route is ResultsRoute | EpisodesRoute | AnimeRoute {
  return route.kind === 'results' || route.kind === 'episodes' || route.kind === 'anime'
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
      return { ...state, stack: [...state.stack.slice(0, -1), { ...top, note: action.text }] }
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
