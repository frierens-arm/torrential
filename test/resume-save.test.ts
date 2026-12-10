import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RESUME_REWIND_SECS, resumeOffer, watchedPosition } from '../src/utils/resume.js'
import { EMPTY_STATE, loadState, recordProgress, saveState } from '../src/utils/state.js'

/**
 * The SAVE path: engine read position → watchedPosition() → recordProgress()
 * → state.json → loadState() → the offer on the pre-flight card.
 *
 * The bug this covers: mpv is launched with --cache-secs=90, so the reader can
 * be a minute past the picture. A point saved from the socket verbatim resumes
 * past where the user stopped.
 */

const TORRENT = 'Breaking.Bad.S01E03.720p.WEB-DL'
const FILE = 'Breaking.Bad.S01E03.720p.WEB-DL.mkv'
const SERIES_KEY = 'breaking bad'
const DURATION = 2700

describe('watchedPosition', () => {
  it('keeps the clock when the player read far ahead', () => {
    // Played 754 s; the reader is at 830 s (76 s of mpv cache ahead).
    assert.equal(watchedPosition(830, 754), 754)
  })

  it('takes the rewind back when the reader is only a little ahead', () => {
    assert.equal(watchedPosition(500, 400), 400)
    assert.equal(watchedPosition(430, 400), 400)
    assert.equal(watchedPosition(410, 400), 410 - RESUME_REWIND_SECS)
  })

  it('counts the episode start when the stream resumed', () => {
    // Started at 12:00 and played for 2 minutes: the clock says 12:00 + 2:00,
    // and the reader is 5 minutes into the file.
    assert.equal(watchedPosition(1020, 120, 720), 720 + 120)
  })

  it('stays on the safe side of a clock that outran the picture', () => {
    // Paused or stalled: the clock is longer than what was read.
    assert.equal(watchedPosition(300, 400), 300 - RESUME_REWIND_SECS)
  })

  it('never goes below zero and never past the read', () => {
    assert.equal(watchedPosition(5, 0.4), 0)
    assert.equal(watchedPosition(5, null), 0)
    assert.ok((watchedPosition(120, 60) ?? -1) <= 120)
  })

  it('falls back to the rewound read when no clock exists yet', () => {
    // A phone share opened before the desktop player reads: no clock.
    assert.equal(watchedPosition(754, null), 754 - RESUME_REWIND_SECS)
    assert.equal(watchedPosition(754, Number.NaN), 754 - RESUME_REWIND_SECS)
  })

  it('says nothing without a read position', () => {
    assert.equal(watchedPosition(null, 100), null)
    assert.equal(watchedPosition(Number.NaN, 100), null)
  })
})

describe('saving and offering a conservative point', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-resume-'))
  const stateFile = path.join(dir, 'state.json')
  after(() => fs.rmSync(dir, { recursive: true, force: true }))

  /** What teardown does: measure, record, write to disk. */
  const saveStop = (readSecs: number, elapsedSecs: number, startSecs = 0) => {
    const positionSecs = watchedPosition(readSecs, elapsedSecs, startSecs)
    assert.notEqual(positionSecs, null)
    const next = recordProgress(EMPTY_STATE, SERIES_KEY, {
      season: 1,
      episode: 3,
      positionSecs: positionSecs as number,
      durationSecs: DURATION,
      torrent: TORRENT,
      fileName: FILE
    })
    assert.equal(saveState(next, stateFile), true)
    return loadState(stateFile)
  }

  it('writes the watched clock, not the read position', () => {
    const state = saveStop(830, 754)
    assert.equal(state.watched[SERIES_KEY]?.resume?.positionSecs, 754)
    assert.equal(state.watched[SERIES_KEY]?.resume?.durationSecs, DURATION)
    assert.equal(state.watched[SERIES_KEY]?.episode, 3)
  })

  it('reloads the same point and offers it on the card', () => {
    const state = saveStop(830, 754)
    const offer = resumeOffer(state.watched[SERIES_KEY], TORRENT)
    assert.equal(offer?.positionSecs, 754)
    assert.equal(offer?.durationSecs, DURATION)
    assert.ok(Math.abs((offer?.progress ?? 0) - 754 / DURATION) < 1e-9)
  })

  it('never offers a clock past what was watched', () => {
    // The reader ran 90 s ahead of a 120 s stretch of playback.
    const state = saveStop(210, 120)
    const offer = resumeOffer(state.watched[SERIES_KEY], TORRENT)
    assert.ok((offer?.positionSecs ?? 0) <= 120)
  })

  it('offers nothing for a different encode of the same episode', () => {
    const state = saveStop(830, 754)
    assert.equal(resumeOffer(state.watched[SERIES_KEY], 'Breaking.Bad.S01E03.1080p.BluRay'), null)
  })

  it('saves a resumed stop relative to where it started', () => {
    const state = saveStop(1500, 120, 720)
    assert.equal(state.watched[SERIES_KEY]?.resume?.positionSecs, 720 + 120)
  })
})
