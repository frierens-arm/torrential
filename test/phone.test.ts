import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  PHONE_STALL_SECS,
  canSharePhone,
  estimatePositionSecs,
  formatClock,
  phoneStatus
} from '../src/utils/phone.js'
import { browserPlayable, containerLabel } from '../src/utils/media.js'

describe('canSharePhone', () => {
  it('shares once a file is attached', () => {
    assert.equal(canSharePhone('ready'), true)
    assert.equal(canSharePhone('streaming'), true)
    assert.equal(canSharePhone('done'), true)
  })

  it('refuses while there is nothing to serve', () => {
    for (const phase of ['connecting', 'metadata', 'picking', 'error', 'stopped'] as const) {
      assert.equal(canSharePhone(phase), false, phase)
    }
    assert.equal(canSharePhone(undefined), false)
  })
})

describe('formatClock', () => {
  it('reads as a player clock', () => {
    assert.equal(formatClock(0), '0:00')
    assert.equal(formatClock(9), '0:09')
    assert.equal(formatClock(65), '1:05')
    assert.equal(formatClock(600), '10:00')
    assert.equal(formatClock(3725), '1:02:05')
  })

  it('never prints nonsense for an unfinished measurement', () => {
    assert.equal(formatClock(-1), '0:00')
    assert.equal(formatClock(Number.NaN), '0:00')
    assert.equal(formatClock(Number.POSITIVE_INFINITY), '0:00')
  })
})

describe('estimatePositionSecs', () => {
  it('maps a byte position onto the duration', () => {
    assert.equal(estimatePositionSecs(500, 1000, 600), 300)
    assert.equal(estimatePositionSecs(0, 1000, 600), 0)
    assert.equal(estimatePositionSecs(1000, 1000, 600), 600)
  })

  it('refuses to invent a position without the pieces', () => {
    assert.equal(estimatePositionSecs(null, 1000, 600), null)
    assert.equal(estimatePositionSecs(500, 1000, null), null)
    assert.equal(estimatePositionSecs(500, 0, 600), null)
    assert.equal(estimatePositionSecs(500, 1000, 0), null)
  })

  it('clamps a playhead that ran past the end', () => {
    assert.equal(estimatePositionSecs(9999, 1000, 600), 600)
  })
})

describe('phoneStatus', () => {
  const base = {
    active: true,
    pending: false,
    phones: 1,
    phoneProgress: 0.25,
    phoneIdleSecs: 1,
    bufferAheadSecs: 42
  }

  it('says nothing when no share is live or queued', () => {
    assert.equal(phoneStatus({ ...base, active: false, phones: 0, phoneProgress: null }), null)
  })

  it('reports a queued share instead of silence', () => {
    const status = phoneStatus({ ...base, active: false, pending: true, phones: 0 })
    assert.equal(status?.tone, 'pending')
    assert.match(status?.text ?? '', /as soon as the stream is ready/)
  })

  it('waits for the page until a remote request arrives', () => {
    const status = phoneStatus({ ...base, phones: 0, phoneProgress: null, phoneIdleSecs: null })
    assert.equal(status?.tone, 'waiting')
    assert.match(status?.text ?? '', /waiting for your phone/)
  })

  it('prints the rate the phone is really receiving', () => {
    // A phone that buffers every few seconds looks identical to a healthy one
    // in position and cache terms; the rate is the number that separates them.
    const status = phoneStatus({ ...base, phoneBytesPerSec: 1_450_000 })
    assert.equal(status?.tone, 'playing')
    assert.match(status?.text ?? '', /1\.45 MB\/s/)
  })

  it('omits a rate too low to be meaningful', () => {
    const status = phoneStatus({ ...base, phoneBytesPerSec: 0 })
    assert.doesNotMatch(status?.text ?? '', /\/s/)
  })

  it('describes a reading phone with position and cache', () => {
    const status = phoneStatus(base)
    assert.equal(status?.tone, 'playing')
    assert.match(status?.text ?? '', /phone connected/)
    assert.match(status?.text ?? '', /25% of the file/)
    assert.match(status?.text ?? '', /reading now/)
    assert.match(status?.text ?? '', /cache ≈ 0:42 ahead/)
  })

  it('prefers the phone clock over the byte estimate', () => {
    const status = phoneStatus({
      ...base,
      phoneProgress: 0.28,
      phonePositionSecs: 754,
      phoneDurationSecs: 2700
    })
    assert.equal(status?.tone, 'playing')
    assert.match(status?.text ?? '', /12:34 \/ 45:00/)
    assert.doesNotMatch(status?.text ?? '', /of the file/)
  })

  it('reads a paused phone as paused, not as stalled', () => {
    const status = phoneStatus({
      ...base,
      phonePositionSecs: 754,
      phoneDurationSecs: 2700,
      phonePaused: true
    })
    assert.equal(status?.tone, 'playing')
    assert.equal(status?.text, 'phone paused at 12:34')
  })

  it('shows a bare clock when the phone knows no duration (live remux)', () => {
    const status = phoneStatus({ ...base, phonePositionSecs: 65, phoneDurationSecs: null })
    assert.match(status?.text ?? '', /phone connected — 1:05/)
  })

  it('separates "page loaded" from "video started"', () => {
    const status = phoneStatus({ ...base, phoneProgress: null, phoneIdleSecs: null })
    assert.equal(status?.tone, 'page')
    assert.match(status?.text ?? '', /waiting for the video to start/)
  })

  it('flags a phone that stopped pulling bytes', () => {
    const status = phoneStatus({ ...base, phoneIdleSecs: PHONE_STALL_SECS + 5 })
    assert.equal(status?.tone, 'stalled')
    assert.match(status?.text ?? '', /no data for 25s/)
  })
})

describe('container classification', () => {
  it('knows what a mobile browser can play', () => {
    assert.equal(browserPlayable('episode.mp4'), true)
    assert.equal(browserPlayable('CLIP.WEBM'), true)
    // MOV is ISO-BMFF like MP4 — H.264/AAC in it plays on both major phones.
    assert.equal(browserPlayable('movie.mov'), true)
    assert.equal(browserPlayable('movie.ts'), false)
    assert.equal(browserPlayable('episode.mkv'), false)
    assert.equal(browserPlayable('episode.avi'), false)
  })

  it('labels the container for warnings', () => {
    assert.equal(containerLabel('Show.S01E01.1080p.mkv'), 'MKV')
    assert.equal(containerLabel('no-extension'), '')
  })
})
