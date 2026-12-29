import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  HEALTH_COOLDOWN_MS,
  HEALTH_FAILURE_THRESHOLD,
  createHealthTracker,
  emptyHealthState,
  getSourceHealth,
  isSourceDown,
  recordHealthFailure,
  recordHealthSuccess,
  remainingCooldownMs,
  sortSourceIdsByHealth,
  sourceHealth,
  sourceHealthStatus
} from '../src/utils/health.js'

const T0 = 1_700_000_000_000
const MIN = 60_000

describe('health circuit breaker (pure)', () => {
  it('uses a 3-failure threshold and a 30 minute cooldown', () => {
    assert.equal(HEALTH_FAILURE_THRESHOLD, 3)
    assert.equal(HEALTH_COOLDOWN_MS, 30 * MIN)
  })

  it('does not trip before the third consecutive failure', () => {
    let state = emptyHealthState()
    state = recordHealthFailure(state, 'vidsrc', T0, 'first')
    assert.equal(getSourceHealth(state, 'vidsrc')?.consecutiveFailures, 1)
    assert.equal(isSourceDown(getSourceHealth(state, 'vidsrc'), T0), false)
    assert.equal(sourceHealthStatus(getSourceHealth(state, 'vidsrc'), T0), 'unknown')

    state = recordHealthFailure(state, 'vidsrc', T0 + 1000, 'second')
    assert.equal(isSourceDown(getSourceHealth(state, 'vidsrc'), T0 + 1000), false)

    state = recordHealthFailure(state, 'vidsrc', T0 + 2000, 'third')
    const entry = getSourceHealth(state, 'vidsrc')
    assert.equal(entry?.consecutiveFailures, 3)
    assert.equal(entry?.downUntil, T0 + 2000 + HEALTH_COOLDOWN_MS)
    assert.equal(isSourceDown(entry, T0 + 2000), true)
    assert.equal(sourceHealthStatus(entry, T0 + 2000), 'down')
    assert.equal(remainingCooldownMs(entry, T0 + 2000), HEALTH_COOLDOWN_MS)
    assert.equal(remainingCooldownMs(entry, T0 + 2000 + 10 * MIN), 20 * MIN)
    assert.equal(entry?.lastError, 'third')
  })

  it('one success clears the breaker and the failure streak', () => {
    let state = emptyHealthState()
    for (let i = 0; i < 3; i++) state = recordHealthFailure(state, 'hiyori', T0 + i)
    assert.equal(sourceHealthStatus(getSourceHealth(state, 'hiyori'), T0 + 3), 'down')

    state = recordHealthSuccess(state, 'hiyori', T0 + 10)
    const entry = getSourceHealth(state, 'hiyori')
    assert.equal(entry?.consecutiveFailures, 0)
    assert.equal(entry?.downUntil, null)
    assert.equal(entry?.lastError, null)
    assert.equal(entry?.lastSuccessAt, T0 + 10)
    assert.equal(isSourceDown(entry, T0 + 10), false)
    assert.equal(sourceHealthStatus(entry, T0 + 10), 'ok')

    // After a success, two failures are not enough to trip again.
    state = recordHealthFailure(state, 'hiyori', T0 + 20, 'x')
    state = recordHealthFailure(state, 'hiyori', T0 + 30, 'y')
    assert.equal(isSourceDown(getSourceHealth(state, 'hiyori'), T0 + 30), false)
    assert.equal(sourceHealthStatus(getSourceHealth(state, 'hiyori'), T0 + 30), 'unknown')
    state = recordHealthFailure(state, 'hiyori', T0 + 40, 'z')
    assert.equal(sourceHealthStatus(getSourceHealth(state, 'hiyori'), T0 + 40), 'down')
  })

  it('a success between failures resets the streak', () => {
    let state = emptyHealthState()
    state = recordHealthFailure(state, 'vidsrc', T0)
    state = recordHealthFailure(state, 'vidsrc', T0 + 1)
    state = recordHealthSuccess(state, 'vidsrc', T0 + 2)
    state = recordHealthFailure(state, 'vidsrc', T0 + 3)
    state = recordHealthFailure(state, 'vidsrc', T0 + 4)
    assert.equal(getSourceHealth(state, 'vidsrc')?.consecutiveFailures, 2)
    assert.equal(isSourceDown(getSourceHealth(state, 'vidsrc'), T0 + 4), false)
  })

  it('recovers after the cooldown expires and re-trips on the next failure', () => {
    let state = emptyHealthState()
    for (let i = 0; i < 3; i++) state = recordHealthFailure(state, 'vidsrc', T0)
    const expiry = T0 + HEALTH_COOLDOWN_MS

    // One millisecond before expiry it is still down; at expiry it is eligible.
    assert.equal(isSourceDown(getSourceHealth(state, 'vidsrc'), expiry - 1), true)
    assert.equal(isSourceDown(getSourceHealth(state, 'vidsrc'), expiry), false)
    assert.equal(remainingCooldownMs(getSourceHealth(state, 'vidsrc'), expiry), 0)
    assert.equal(sourceHealthStatus(getSourceHealth(state, 'vidsrc'), expiry), 'unknown')

    // Failing again after expiry re-arms the cooldown immediately.
    state = recordHealthFailure(state, 'vidsrc', expiry + 5, 'still down')
    const entry = getSourceHealth(state, 'vidsrc')
    assert.equal(entry?.consecutiveFailures, 4)
    assert.equal(entry?.downUntil, expiry + 5 + HEALTH_COOLDOWN_MS)
    assert.equal(isSourceDown(entry, expiry + 5), true)

    // A success after expiry clears it.
    state = recordHealthSuccess(state, 'vidsrc', expiry + 10_000)
    assert.equal(sourceHealthStatus(getSourceHealth(state, 'vidsrc'), expiry + 10_000), 'ok')
  })

  it('accepts a custom threshold and cooldown policy', () => {
    let state = emptyHealthState()
    state = recordHealthFailure(state, 'anicli', T0, null as unknown as string, { threshold: 2, cooldownMs: 5 * MIN })
    assert.equal(isSourceDown(getSourceHealth(state, 'anicli'), T0), false)
    state = recordHealthFailure(state, 'anicli', T0 + 1, 'boom', { threshold: 2, cooldownMs: 5 * MIN })
    assert.equal(isSourceDown(getSourceHealth(state, 'anicli'), T0 + 1), true)
    assert.equal(remainingCooldownMs(getSourceHealth(state, 'anicli'), T0 + 1), 5 * MIN)
  })

  it('keeps pure transitions immutable and ignores blank ids', () => {
    const initial = emptyHealthState()
    const next = recordHealthFailure(initial, 'vidsrc', T0, 'e')
    const ok = recordHealthSuccess(next, 'vidsrc', T0 + 1)
    assert.deepEqual(initial.entries, {})
    assert.equal(next.entries.vidsrc.consecutiveFailures, 1)
    assert.equal(ok.entries.vidsrc.consecutiveFailures, 0)
    assert.equal(recordHealthFailure(next, '   ', T0), next)
    assert.equal(recordHealthSuccess(next, '', T0), next)
    assert.equal(getSourceHealth(null, 'vidsrc'), null)
    assert.equal(sourceHealthStatus(null, T0), 'unknown')
    assert.equal(sourceHealthStatus(undefined, T0), 'unknown')
  })

  it('trims and caps stored error messages', () => {
    const long = 'line one\n' + 'x'.repeat(500)
    const state = recordHealthFailure(emptyHealthState(), 'vidsrc', T0, long)
    const entry = getSourceHealth(state, ' vidsrc ')
    assert.ok(entry)
    assert.equal(entry?.lastError, 'line one')
    assert.ok((entry?.lastError ?? '').length <= 300)
    const blank = recordHealthFailure(emptyHealthState(), 'vidsrc', T0, '   ')
    assert.equal(getSourceHealth(blank, 'vidsrc')?.lastError, null)
  })

  it('sorts down sources last and keeps the rest stable', () => {
    let state = emptyHealthState()
    for (let i = 0; i < 3; i++) state = recordHealthFailure(state, 'hiyori', T0)
    state = recordHealthSuccess(state, 'vidsrc', T0)
    const sorted = sortSourceIdsByHealth(['hiyori', 'vidsrc', 'twoembed', 'autoembed'], state, T0 + 1)
    assert.deepEqual(sorted, ['vidsrc', 'twoembed', 'autoembed', 'hiyori'])
    // Once the cooldown passes the source returns to its original position.
    assert.deepEqual(
      sortSourceIdsByHealth(['hiyori', 'vidsrc', 'twoembed'], state, T0 + HEALTH_COOLDOWN_MS),
      ['hiyori', 'vidsrc', 'twoembed']
    )
  })
})

describe('createHealthTracker', () => {
  it('uses the injected clock and exposes status, sort and reports', () => {
    let now = T0
    const tracker = createHealthTracker({ now: () => now })
    assert.equal(tracker.status('vidsrc'), 'unknown')
    assert.equal(tracker.isDown('vidsrc'), false)

    tracker.success('vidsrc')
    assert.equal(tracker.status('vidsrc'), 'ok')
    assert.equal(tracker.isDown('vidsrc'), false)

    now = T0 + 1000
    tracker.failure('vidsrc', 'timeout')
    now = T0 + 2000
    tracker.failure('vidsrc', 'timeout')
    assert.equal(tracker.isDown('vidsrc'), false)
    now = T0 + 3000
    tracker.failure('vidsrc', 'timeout')
    assert.equal(tracker.isDown('vidsrc'), true)
    assert.equal(tracker.status('vidsrc'), 'down')
    assert.equal(tracker.remainingCooldownMs('vidsrc'), HEALTH_COOLDOWN_MS)
    assert.deepEqual(tracker.sort(['vidsrc', 'hiyori']), ['hiyori', 'vidsrc'])

    const report = tracker.report('vidsrc')
    assert.equal(report.sourceId, 'vidsrc')
    assert.equal(report.status, 'down')
    assert.equal(report.consecutiveFailures, 3)
    assert.equal(report.remainingCooldownMs, HEALTH_COOLDOWN_MS)
    assert.equal(report.lastSuccessAt, T0)
    assert.equal(report.lastFailureAt, T0 + 3000)
    assert.equal(report.lastError, 'timeout')
    assert.deepEqual(Object.keys(tracker.snapshot()), ['vidsrc'])

    // Advance past the cooldown: no longer down, eligible again.
    now = T0 + 3000 + HEALTH_COOLDOWN_MS
    assert.equal(tracker.isDown('vidsrc'), false)
    assert.equal(tracker.status('vidsrc'), 'unknown')
    assert.equal(tracker.remainingCooldownMs('vidsrc'), 0)
    assert.deepEqual(tracker.sort(['vidsrc', 'hiyori']), ['vidsrc', 'hiyori'])

    now += 10
    tracker.success('vidsrc')
    assert.equal(tracker.status('vidsrc'), 'ok')

    tracker.reset()
    assert.equal(tracker.status('vidsrc'), 'unknown')
    assert.deepEqual(tracker.snapshot(), {})
  })

  it('honours a custom policy and ignores blank ids', () => {
    let now = T0
    const tracker = createHealthTracker({ threshold: 2, cooldownMs: 1000, now: () => now })
    tracker.failure('anicli')
    assert.equal(tracker.isDown('anicli'), false)
    tracker.failure('anicli')
    assert.equal(tracker.isDown('anicli'), true)
    assert.equal(tracker.remainingCooldownMs('anicli'), 1000)
    now = T0 + 1000
    assert.equal(tracker.isDown('anicli'), false)
    tracker.failure('')
    tracker.success('  ')
    assert.deepEqual(tracker.snapshot(), { anicli: tracker.report('anicli') })
  })

  it('exports a process-wide tracker for the session', () => {
    assert.equal(typeof sourceHealth.success, 'function')
    assert.equal(typeof sourceHealth.failure, 'function')
    assert.equal(typeof sourceHealth.sort, 'function')
    assert.equal(typeof sourceHealth.isDown, 'function')
    assert.equal(typeof sourceHealth.status, 'function')
  })
})
