# torrential 2.4.1 — a conservative resume point

The brief: a desktop resume could still land up to a minute past where the user
stopped, because the player buffers far ahead. Make the saved offset
conservative, release the extra priority window it creates, and add a test for
the save path.

## Why the point drifted

A desktop player is given a URL and reads it as fast as the swarm allows. mpv is
launched with `--cache-secs=90 --demuxer-readahead-secs=90` (see
`src/utils/players.ts`), so its HTTP reader can sit a minute past the frame on
screen. 2.4.0 saved the reader position minus a fixed 20 s, which leaves up to
70 s of overshoot.

## The two bounds (`watchedPosition`)

| Bound | Where it comes from | Errs |
|---|---|---|
| Read position − 20 s | the turbo server's playhead byte, mapped through the probed duration | high (the player's cache) |
| Wall clock since the first read + start point | `playbackStartedAt` in `engine/stream.ts` | low (pauses, stalls) |

The saved value is the lower of the two. A pause or a buffering stall makes the
clock longer than the picture, so the floor is the rewound read — still inside
one rewind of the truth. With no clock yet (a phone share opened before the
desktop player reads a byte) the rewound read is used alone, as in 2.4.0.

The phone keeps its exact clock (`tick` reports `currentTime`); the bounds only
apply to a desktop player.

## The priority band

`prioritiseAt()` marks a head-sized band at the resume point as it did before,
but now registers it in `resumeWindow`. Two changes:

- The band is a removable stream selection when the torrent exposes
  `_select`/`_deselect`, so removing it cannot clip the whole-file selection.
- `releaseResumeWindow()` deselects it the moment the reader passes the band's
  end. The rolling window has covered those bytes by then, so leaving the band
  at priority 3 only spends bandwidth behind the picture.

Pieces already marked `critical` need no release: webtorrent keeps a critical
piece only while it is missing.

## Test

`test/resume-save.test.ts` runs the save path end to end without a swarm: read
position and clock → `watchedPosition()` → `recordProgress()` → `saveState()`
→ `loadState()` → `resumeOffer()`. It pins:

- a reader at 830 s with 754 s of playback saves 754, not 830;
- the reloaded point offers the same second, the duration and the percentage;
- a started-at offset is added to the clock (`12:00` + 60 s);
- a different encode still starts from the top.

## Verification

```bash
npm run typecheck
npm test          # includes test/resume-save.test.ts
npm run build
npm run smoke
npx tsx tools/render-smoke.tsx
```

Not checked here: a live stream with a real player, which needs a swarm and mpv
or VLC installed on the machine. The clock bound and the band release are pure
and unit-tested; their effect on a real buffer is not measured.
