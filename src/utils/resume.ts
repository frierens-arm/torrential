import type { WatchedEntry } from './state.js'

/**
 * Resume playback rules.
 *
 * A saved point is only offered when it is useful and safe:
 *
 *  - the SAME release must be picked again — resuming a 720p rip at the byte
 *    position of a 1080p encode is nonsense, and an episode of a different
 *    length makes the offset a lie;
 *  - almost nothing watched (< 30 s) is not a resume, it is a restart;
 *  - a file that is mostly or entirely watched starts over (>= 90%, or under a
 *    minute left), because "resume at 44:30 / 45:00" ends before the player
 *    can settle.
 *
 * The reader's HTTP position runs ahead of the picture: a player buffers tens
 * of seconds of readahead (mpv is launched with `--cache-secs=90`). A saved
 * point must never be past what was watched, so `watchedPosition()` takes the
 * lower of two bounds: the read position minus a rewind, and the wall clock
 * since playback started (nothing can have played for longer than that).
 */

/** Below this, the episode was barely started: offer nothing. */
export const RESUME_MIN_SECS = 30

/** At or past this share of the file, start over. */
export const RESUME_FINISHED_RATIO = 0.9

/** Also start over when less than this is left, however long the file is. */
export const RESUME_MIN_LEFT_SECS = 60

/** Seconds taken back from the socket position to absorb player readahead. */
export const RESUME_REWIND_SECS = 20

export interface ResumeOffer {
  /** Second the player should start at (never negative). */
  positionSecs: number
  /** File length at save time, or null when the probe failed. */
  durationSecs: number | null
  /** 0..1 watched, for the "42% watched" hint; null when the length is unknown. */
  progress: number | null
}

/** Release names differ only in spacing and case, in practice. */
export function normaliseRelease(title: string): string {
  return title.replace(/\s+/g, ' ').trim().toLowerCase()
}

export function sameRelease(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return normaliseRelease(a) === normaliseRelease(b)
}

/**
 * The offer for one candidate torrent, or null.
 *
 * `torrentTitle` is the release the card currently points at, so cycling with
 * `n`/`p` shows the resume line only on the torrent that was actually watched.
 */
export function resumeOffer(
  entry: WatchedEntry | null | undefined,
  torrentTitle: string
): ResumeOffer | null {
  const point = entry?.resume
  if (!point) return null
  if (!sameRelease(point.torrent, torrentTitle)) return null

  const position = point.positionSecs
  if (!Number.isFinite(position) || position < RESUME_MIN_SECS) return null

  const duration = point.durationSecs
  if (duration !== null) {
    if (!Number.isFinite(duration) || duration <= 0) return null
    if (position / duration >= RESUME_FINISHED_RATIO) return null
    if (duration - position < RESUME_MIN_LEFT_SECS) return null
  }

  return {
    positionSecs: Math.floor(position),
    durationSecs: duration,
    progress: duration !== null ? Math.min(1, position / duration) : null
  }
}

/** Take the readahead back from a socket-derived position (never below 0). */
export function rewindPosition(positionSecs: number): number {
  if (!Number.isFinite(positionSecs)) return 0
  return Math.max(0, Math.floor(positionSecs - RESUME_REWIND_SECS))
}

/**
 * The clock to save, from two imperfect bounds.
 *
 * `readSecs` is where the player's HTTP reader is. It is ALWAYS ahead of the
 * picture: mpv reads up to 90 s of cache, VLC 10 s or more. A point saved there
 * can land a minute past what was watched.
 *
 * `elapsedSecs` is wall clock since playback began. Nothing can have played for
 * longer than that, so it caps the read position. A pause or a buffering stall
 * makes the clock longer than the picture, which errs low — the safe side.
 *
 * Without a clock (no player started yet, or a share opened first) the rewound
 * read position is used alone. Returns null when there is no read to go on.
 */
export function watchedPosition(
  readSecs: number | null,
  elapsedSecs: number | null,
  startSecs = 0
): number | null {
  if (readSecs === null || !Number.isFinite(readSecs)) return null
  const rewound = rewindPosition(readSecs)
  if (elapsedSecs === null || !Number.isFinite(elapsedSecs) || elapsedSecs < 0) return rewound
  const base = Number.isFinite(startSecs) && startSecs > 0 ? startSecs : 0
  const byClock = Math.max(0, Math.floor(base + elapsedSecs))
  return Math.min(rewound, byClock)
}
