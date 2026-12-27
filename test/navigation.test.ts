import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  INITIAL_NAV,
  canGoBack,
  currentRoute,
  findLastRouteIndex,
  navReducer,
  type NavState
} from '../src/ui/navigation.js'

describe('navReducer', () => {
  it('starts on search and cannot pop past the root', () => {
    assert.deepEqual(currentRoute(INITIAL_NAV), { kind: 'search' })
    assert.equal(canGoBack(INITIAL_NAV), false)
    assert.equal(navReducer(INITIAL_NAV, { type: 'pop' }), INITIAL_NAV)
  })

  it('pushes and pops routes like a stack', () => {
    let nav = navReducer(INITIAL_NAV, { type: 'push', route: { kind: 'results', selected: 0 } })
    nav = navReducer(nav, {
      type: 'push',
      route: { kind: 'seasons', seriesKey: 'breakingbad', selected: 0 }
    })
    assert.equal(nav.stack.length, 3)
    assert.equal(canGoBack(nav), true)
    nav = navReducer(nav, { type: 'pop' })
    assert.equal(currentRoute(nav).kind, 'results')
    nav = navReducer(nav, { type: 'pop' })
    assert.equal(currentRoute(nav), nav.stack[0])
    assert.equal(currentRoute(nav).kind, 'search')
  })

  it('updates the selection and notes on the top route only', () => {
    let nav: NavState = {
      stack: [
        { kind: 'search' },
        { kind: 'results', selected: 0 },
        { kind: 'anime', anilistId: 154587, title: 'Frieren', selected: 0 }
      ],
      audio: 'sub'
    }
    nav = navReducer(nav, { type: 'select', index: 3 })
    nav = navReducer(nav, { type: 'setNote', text: 'loading stream…' })
    assert.equal(currentRoute(nav).kind, 'anime')
    const anime = currentRoute(nav)
    assert.equal(anime.kind === 'anime' ? anime.selected : -1, 3)
    assert.equal(anime.kind === 'anime' ? anime.note : null, 'loading stream…')
    assert.equal(nav.stack[1]?.kind === 'results' ? nav.stack[1].selected : -1, 0)
  })

  it('keeps the sub/dub choice across pushes and toggles it', () => {
    let nav = navReducer(INITIAL_NAV, { type: 'toggleAudio' })
    assert.equal(nav.audio, 'dub')
    nav = navReducer(nav, { type: 'push', route: { kind: 'results', selected: 0 } })
    assert.equal(nav.audio, 'dub')
    nav = navReducer(nav, { type: 'setAudio', audio: 'sub' })
    assert.equal(nav.audio, 'sub')
  })

  it('rewinds to the last matching route and patches it (next episode return)', () => {
    const nav: NavState = {
      stack: [
        { kind: 'search' },
        { kind: 'results', selected: 2 },
        { kind: 'anime', anilistId: 154587, title: 'Frieren', selected: 0 },
        {
          kind: 'stream',
          info: { mode: 'direct', row: { id: 'x', provider: 'anime', title: 'Frieren', seeders: 0, leechers: 0, sizeBytes: 0, quality: {} } }
        }
      ],
      audio: 'sub'
    }
    assert.equal(findLastRouteIndex(nav.stack, 'anime'), 2)
    const next = navReducer(nav, {
      type: 'rewindTo',
      kind: 'anime',
      patch: { focusEpisode: 2, note: 'finished E01 — next up E02 · ⏎ to play' }
    })
    assert.equal(next.stack.length, 3)
    const anime = currentRoute(next)
    assert.equal(anime.kind, 'anime')
    assert.equal(anime.kind === 'anime' ? anime.focusEpisode : -1, 2)
    assert.match(anime.kind === 'anime' ? (anime.note ?? '') : '', /next up E02/)
  })

  it('ignores actions for routes that are not on top', () => {
    const nav = navReducer(INITIAL_NAV, { type: 'select', index: 4 })
    assert.equal(nav, INITIAL_NAV)
    const detail = navReducer(
      navReducer(INITIAL_NAV, {
        type: 'push',
        route: { kind: 'detail', source: 'movie', index: 0 }
      }),
      { type: 'setDetailIndex', index: 2 }
    )
    const top = currentRoute(detail)
    assert.equal(top.kind === 'detail' ? top.index : -1, 2)
  })
})
