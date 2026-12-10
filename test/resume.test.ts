import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  RESUME_MIN_SECS,
  RESUME_REWIND_SECS,
  resumeOffer,
  rewindPosition,
  sameRelease
} from '../src/utils/resume.js'
import type { ResumePoint, WatchedEntry } from '../src/utils/state.js'

const TORRENT = 'Breaking.Bad.S01E03.720p.WEB-DL'
const FILE = 'Breaking.Bad.S01E03.720p.WEB-DL.mkv'

const point = (over: Partial<ResumePoint> = {}): ResumePoint => ({
  positionSecs: 754,
  durationSecs: 2700,
  torrent: TORRENT,
  fileName: FILE,
  ...over
})

const entry = (over: Partial<ResumePoint> = {}): WatchedEntry => ({
  season: 1,
  episode: 3,
  at: '2026-12-10T00:00:00.000Z',
  resume: point(over)
})

describe('sameRelease', () => {
  it('ignores case and spacing', () => {
    assert.equal(sameRelease(TORRENT, 'breaking.bad.s01e03.720p.web-dl'), true)
    assert.equal(sameRelease('  Breaking.Bad  ', 'breaking.bad'), true)
  })

  it('never matches an empty or different name', () => {
    assert.equal(sameRelease('', TORRENT), false)
    assert.equal(sameRelease(null, TORRENT), false)
    assert.equal(sameRelease(TORRENT, 'Breaking.Bad.S01E03.1080p.BluRay'), false)
  })
})

describe('resumeOffer', () => {
  it('offers the saved clock for the same release', () => {
    const offer = resumeOffer(entry(), TORRENT)
    assert.equal(offer?.positionSecs, 754)
    assert.equal(offer?.durationSecs, 2700)
    assert.ok(Math.abs((offer?.progress ?? 0) - 754 / 2700) < 1e-9)
  })

  it('matches the release the card names, not the file inside a pack', () => {
    // The torrent title is what the pre-flight card shows.
    assert.ok(resumeOffer(entry(), ' breaking.bad.s01e03.720p.web-dl '))
  })

  it('refuses a different encode of the same episode', () => {
    assert.equal(resumeOffer(entry(), 'Breaking.Bad.S01E03.1080p.BluRay'), null)
  })

  it('says nothing when no point was saved', () => {
    assert.equal(resumeOffer({ season: 1, episode: 3, at: '2026-12-10T00:00:00.000Z' }, TORRENT), null)
    assert.equal(resumeOffer(null, TORRENT), null)
    assert.equal(resumeOffer(undefined, TORRENT), null)
  })

  it('treats a barely-started file as a restart', () => {
    assert.equal(resumeOffer(entry({ positionSecs: RESUME_MIN_SECS - 1 }), TORRENT), null)
    assert.ok(resumeOffer(entry({ positionSecs: RESUME_MIN_SECS }), TORRENT))
  })

  it('starts over when the file is mostly watched', () => {
    const duration = 2700
    assert.equal(resumeOffer(entry({ positionSecs: 0.9 * duration, durationSecs: duration }), TORRENT), null)
    assert.ok(resumeOffer(entry({ positionSecs: 0.8 * duration, durationSecs: duration }), TORRENT))
  })

  it('starts over when only seconds are left', () => {
    // On a 45-minute episode the 90% rule already covers the last minute; the
    // floor matters for short files (clips, specials): 50 s left at 83%.
    assert.equal(resumeOffer(entry({ positionSecs: 250, durationSecs: 300 }), TORRENT), null)
    assert.ok(resumeOffer(entry({ positionSecs: 200, durationSecs: 300 }), TORRENT))
  })

  it('offers without a percentage when the duration is unknown', () => {
    const offer = resumeOffer(entry({ durationSecs: null }), TORRENT)
    assert.equal(offer?.positionSecs, 754)
    assert.equal(offer?.durationSecs, null)
    assert.equal(offer?.progress, null)
  })

  it('refuses a broken saved point instead of guessing', () => {
    for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(resumeOffer(entry({ positionSecs: bad }), TORRENT), null)
    }
    for (const bad of [0, -1, Number.NaN]) {
      assert.equal(resumeOffer(entry({ durationSecs: bad }), TORRENT), null)
    }
  })

  it('floors the second instead of handing a player a fraction', () => {
    assert.equal(resumeOffer(entry({ positionSecs: 754.9 }), TORRENT)?.positionSecs, 754)
  })
})

describe('rewindPosition', () => {
  it('takes the readahead back and never goes below zero', () => {
    assert.equal(rewindPosition(754), 754 - RESUME_REWIND_SECS)
    assert.equal(rewindPosition(5), 0)
    assert.equal(rewindPosition(Number.NaN), 0)
  })
})
