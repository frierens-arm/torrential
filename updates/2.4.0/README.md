# torrential 2.4.0 — resume playback

The brief: save the playback offset per episode in `state.json`, offer
`resume at 12:34` on the pre-flight card, and start over when the file is
mostly watched. This folder records the rules and what is deliberately not
covered.

## Where the offset comes from

| Reader | Source | Accuracy |
|---|---|---|
| The phone page | `GET /p/<token>/tick` reports `currentTime` every ~4 s | exact (the browser clock) |
| A desktop player | the turbo server's playhead byte, mapped through the probed duration | approximate — the reader runs ahead of the picture by the player's buffer |

Because a player buffers tens of seconds of readahead, a socket position saved
verbatim can be ahead of what the user saw. `RESUME_REWIND_SECS` (20 s) is
taken back, so a resume replays a little instead of skipping any. A player
that seeks forward still wins: the playhead follows the seek.

## Rules (`src/utils/resume.ts`)

| Rule | Value | Why |
|---|---|---|
| Same release only | torrent name, case/space-insensitive | resuming a 720p rip at a 1080p encode's byte position is nonsense |
| Minimum | 30 s | under that it is a restart, not a resume |
| Finished | >= 90% watched | the credits are not a viewing position |
| Almost finished | < 60 s left | ends before the player can settle |
| No duration | offer the clock, no percentage | ffprobe may be missing; the offset was still measured |

Everything is pure and unit-tested (`test/resume.test.ts`), so the card and the
teardown path share one answer.

## Wiring

| Step | Where |
|---|---|
| position + duration in every stats snapshot | `engine/stream.ts` (`positionSecs`, `durationSecs`) |
| teardown writes the point | `ui/App.tsx` → `recordProgress()` |
| ctrl+c / SIGINT writes it too | `shutdownWithResume` wraps the hook's shutdown |
| offer shown on the card, `r` starts over | `screens/DetailScreen.tsx` |
| seek flags reach the player | `beginStream(..., startAtSecs)` → `buildPlayerLaunch` |
| phone share starts at the point | `EngineOptions.startAtSecs` floor in `enablePhoneShare` |
| the swarm fetches around the point first | `prioritiseAt()` after the duration probe |

## Deliberately not included

- **No mid-stream checkpointing.** The point is written when playback stops,
  not every few seconds. A hard kill (`SIGKILL`, power loss) loses the offset;
  a crash-free quit, `q`, ctrl+c and a closed player all keep it. Writing
  `state.json` at 4 Hz would churn the file the user is expected to hand-edit.
- **No per-file resume inside a pack.** One series → one last-watched episode,
  as before; the point carries the file name only for diagnostics.
- **No exact desktop clock.** That would need player IPC (`--input-ipc-server`
  for mpv, a remote interface for VLC), and the default player is the OS
  opener, which has none. The 20 s rewind is the honest compromise.
- **No `--json` field for the point yet** — `--json` itself is still queued in
  `updates/2.3.0/ROADMAP.md`.

## Verification

```bash
npm run typecheck
npm test                 # test/resume.test.ts + the extended state tests
npm run build
npx tsx tools/render-smoke.tsx   # the resume line, the two keys
npx tsx tools/app-smoke.tsx      # the mounted app still persists state.json
```

Behavioural checks run in this change: the pure rules (same release, 30 s,
90%, 60 s left, unknown duration, rewind), the state round-trip with a saved
point, normalisation of a corrupt point, and the headless render of the card.
A real stream was not exercised here: the offset depends on a live swarm and a
player that is installed on the machine.
