/**
 * Stream source health: an in-memory circuit breaker per source id.
 *
 * Three consecutive failures mark a source `down` for 30 minutes. A down
 * source sorts last (the UI marks it) and is skipped until its cooldown
 * passes; after that it is eligible again. One success clears the breaker.
 *
 * Pure state transitions with an explicit `now` (injected clock) plus a
 * small tracker the session can call. Nothing is persisted: stream URLs and
 * provider health are per-run state.
 */

export const HEALTH_FAILURE_THRESHOLD = 3
export const HEALTH_COOLDOWN_MS = 30 * 60_000

export type SourceHealthStatus = 'ok' | 'down' | 'unknown'

export interface SourceHealthEntry {
  sourceId: string
  consecutiveFailures: number
  lastSuccessAt: number | null
  lastFailureAt: number | null
  lastError: string | null
  /** Epoch ms until which the tripped source is down; null when not tripped. */
  downUntil: number | null
}

export interface HealthState {
  entries: Record<string, SourceHealthEntry>
}

export interface HealthPolicy {
  /** Consecutive failures that trip the breaker (default 3). */
  threshold?: number
  /** How long a tripped source stays down (default 30 minutes). */
  cooldownMs?: number
}

export interface SourceHealthReport {
  sourceId: string
  status: SourceHealthStatus
  consecutiveFailures: number
  remainingCooldownMs: number
  lastSuccessAt: number | null
  lastFailureAt: number | null
  lastError: string | null
}

export interface HealthTrackerOptions extends HealthPolicy {
  /** Injected clock (tests); defaults to Date.now. */
  now?: () => number
}

export interface HealthTracker {
  /** Record a successful resolve: clears the breaker for this source. */
  success(id: string): void
  /** Record a failed/empty resolve: trips the breaker on the Nth in a row. */
  failure(id: string, error?: string): void
  isDown(id: string): boolean
  status(id: string): SourceHealthStatus
  remainingCooldownMs(id: string): number
  /** Source ids with down ones moved to the end (stable otherwise). */
  sort<T extends string>(ids: readonly T[]): T[]
  report(id: string): SourceHealthReport
  snapshot(): Record<string, SourceHealthReport>
  reset(): void
}

function resolvePolicy(policy?: HealthPolicy): { threshold: number; cooldownMs: number } {
  const threshold =
    typeof policy?.threshold === 'number' && Number.isFinite(policy.threshold) && policy.threshold >= 1
      ? Math.trunc(policy.threshold)
      : HEALTH_FAILURE_THRESHOLD
  const cooldownMs =
    typeof policy?.cooldownMs === 'number' && Number.isFinite(policy.cooldownMs) && policy.cooldownMs > 0
      ? policy.cooldownMs
      : HEALTH_COOLDOWN_MS
  return { threshold, cooldownMs }
}

/* ------------------------------------------------------------------ *
 * Pure state transitions
 * ------------------------------------------------------------------ */

export function emptyHealthState(): HealthState {
  return { entries: {} }
}

export function getSourceHealth(state: HealthState | null | undefined, id: string): SourceHealthEntry | null {
  if (!state || typeof id !== 'string') return null
  return state.entries[id.trim()] ?? null
}

/** True while a tripped source is still inside its cooldown window. */
export function isSourceDown(entry: SourceHealthEntry | null | undefined, now: number): boolean {
  return !!entry && entry.downUntil !== null && now < entry.downUntil
}

/** Remaining cooldown in ms (0 when not down). */
export function remainingCooldownMs(entry: SourceHealthEntry | null | undefined, now: number): number {
  if (!entry || entry.downUntil === null || now >= entry.downUntil) return 0
  return entry.downUntil - now
}

/**
 * Display status: 'down' while tripped and inside cooldown; 'ok' when the
 * last outcome was a success; 'unknown' otherwise (never seen, failing but
 * not tripped yet, or cooldown expired and waiting for a probe).
 */
export function sourceHealthStatus(
  entry: SourceHealthEntry | null | undefined,
  now: number
): SourceHealthStatus {
  if (!entry) return 'unknown'
  if (isSourceDown(entry, now)) return 'down'
  if (
    entry.lastSuccessAt !== null &&
    (entry.lastFailureAt === null || entry.lastSuccessAt >= entry.lastFailureAt)
  ) {
    return 'ok'
  }
  return 'unknown'
}

/** One success clears the breaker. Returns a new state (never mutates). */
export function recordHealthSuccess(state: HealthState, id: string, now: number): HealthState {
  const key = typeof id === 'string' ? id.trim() : ''
  if (key.length === 0) return state
  const prev = state.entries[key]
  return {
    entries: {
      ...state.entries,
      [key]: {
        sourceId: key,
        consecutiveFailures: 0,
        lastSuccessAt: now,
        lastFailureAt: prev?.lastFailureAt ?? null,
        lastError: null,
        downUntil: null
      }
    }
  }
}

/**
 * One failure: increments the streak and, on the threshold-th failure in a
 * row, trips the breaker for `cooldownMs`. A failure while already tripped
 * (or after cooldown expiry) keeps the streak and re-arms the cooldown.
 */
export function recordHealthFailure(
  state: HealthState,
  id: string,
  now: number,
  error?: string,
  policy?: HealthPolicy
): HealthState {
  const key = typeof id === 'string' ? id.trim() : ''
  if (key.length === 0) return state
  const { threshold, cooldownMs } = resolvePolicy(policy)
  const prev = state.entries[key]
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1
  const tripped = consecutiveFailures >= threshold
  const lastError =
    typeof error === 'string' && error.trim().length > 0
      ? error.trim().split('\n')[0].slice(0, 300)
      : null
  return {
    entries: {
      ...state.entries,
      [key]: {
        sourceId: key,
        consecutiveFailures,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        lastFailureAt: now,
        lastError,
        downUntil: tripped ? now + cooldownMs : null
      }
    }
  }
}

/**
 * Order source ids for the UI: down sources last, everything else keeps its
 * incoming order (stable).
 */
export function sortSourceIdsByHealth<T extends string>(
  ids: readonly T[],
  state: HealthState,
  now: number
): T[] {
  const up: T[] = []
  const down: T[] = []
  for (const id of ids) {
    const entry = state.entries[typeof id === 'string' ? id.trim() : '']
    if (isSourceDown(entry, now)) down.push(id)
    else up.push(id)
  }
  return [...up, ...down]
}

/* ------------------------------------------------------------------ *
 * Tracker (in-memory breaker with an injected clock)
 * ------------------------------------------------------------------ */

export function createHealthTracker(options: HealthTrackerOptions = {}): HealthTracker {
  const now = options.now ?? ((): number => Date.now())
  const policy: HealthPolicy = { threshold: options.threshold, cooldownMs: options.cooldownMs }
  let state = emptyHealthState()

  const reportOf = (entry: SourceHealthEntry | null, id: string): SourceHealthReport => {
    const at = now()
    return {
      sourceId: entry?.sourceId ?? id,
      status: sourceHealthStatus(entry, at),
      consecutiveFailures: entry?.consecutiveFailures ?? 0,
      remainingCooldownMs: remainingCooldownMs(entry, at),
      lastSuccessAt: entry?.lastSuccessAt ?? null,
      lastFailureAt: entry?.lastFailureAt ?? null,
      lastError: entry?.lastError ?? null
    }
  }
  const keyOf = (id: string): string => (typeof id === 'string' ? id.trim() : '')

  return {
    success(id: string): void {
      const key = keyOf(id)
      if (key.length === 0) return
      state = recordHealthSuccess(state, key, now())
    },
    failure(id: string, error?: string): void {
      const key = keyOf(id)
      if (key.length === 0) return
      state = recordHealthFailure(state, key, now(), error, policy)
    },
    isDown(id: string): boolean {
      return isSourceDown(state.entries[keyOf(id)], now())
    },
    status(id: string): SourceHealthStatus {
      return sourceHealthStatus(state.entries[keyOf(id)], now())
    },
    remainingCooldownMs(id: string): number {
      return remainingCooldownMs(state.entries[keyOf(id)], now())
    },
    sort<T extends string>(ids: readonly T[]): T[] {
      return sortSourceIdsByHealth(ids, state, now())
    },
    report(id: string): SourceHealthReport {
      const key = keyOf(id)
      return reportOf(state.entries[key] ?? null, key)
    },
    snapshot(): Record<string, SourceHealthReport> {
      const out: Record<string, SourceHealthReport> = {}
      for (const [id, entry] of Object.entries(state.entries)) out[id] = reportOf(entry, id)
      return out
    },
    reset(): void {
      state = emptyHealthState()
    }
  }
}

/** Process-wide tracker for the session (integrator calls this). */
export const sourceHealth = createHealthTracker()
