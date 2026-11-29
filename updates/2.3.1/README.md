# torrential 2.3.1 — watch on phone, actually

This folder tracks the release that follows 2.3.0. The brief was "make watch on
your phone work", so the first job was proving where it actually broke.

## The diagnosis

The plumbing was **not** the problem, and that had to be established before
changing anything. Measured on the real network stack (a fake torrent served
through `TurboServer`, requested over the machine's own LAN address so the
request arrives as a non-loopback peer):

| Check | Result |
|---|---|
| Share page over LAN | `200 text/html`, token gate opened |
| Full media read | `200`, byte-identical to the source file |
| Safari-style `Range: bytes=0-1` probe | `206`, `Content-Range: bytes 0-1/N` |
| Mid-file seek `Range: bytes=50000-60000` | `206`, byte-identical slice |
| `remoteSeen` latch | flipped, so the TUI would stop saying "waiting" |
| QR matrix | 31 columns × 16 rows, scannable in an 80-column terminal |

So the socket, the token gate, `Range` handling and the QR were all fine. What
failed was **everything around them**, in the order a user meets it:

1. **`l` was ignored until the stream was already playing.** The key handler was
   gated on `phase === 'streaming' | 'ready' | 'done'` with zero feedback, so a
   press during metadata or priming (the first 5–45 s) looked like a dead key.
2. **Most torrents are MKV**, and the page correctly refuses to play them — but
   the TUI never said so before the user scanned, so "no video on my phone"
   reads as "the feature is broken". Worse, the hidden `<video>` still
   downloaded the file, pulling pieces away from the desktop player.
3. **A share that could not start was a dead end.** A loopback-only socket
   (IPv6-less setups) told the user to restart with `--phone`, and a wrong
   address (VPN, second NIC) to restart with `--lan-ip`. Neither is possible
   mid-stream.
4. **Revoking a share stranded playback.** The desktop player is closed at
   hand-off, so pressing `l` again kept streaming into nothing.
5. **A phone that loaded the page but never played was indistinguishable from a
   working one.** `phones > 0` was the only signal, so "buffers forever" had no
   reading in the TUI.

## What shipped

| # | Item | Where |
|---|---|---|
| 1 | `l` queues a share before `ready` and shows the queued state | `hooks/useStreamSession.ts`, `screens/StreamScreen.tsx` |
| 2 | Revoking re-opens the desktop player at the current endpoint | `hooks/useStreamSession.ts` |
| 3 | `TurboServer.prepareLan()` rebuilds a loopback-only socket on `0.0.0.0` | `engine/turbo-server.ts`, `engine/stream.ts` |
| 4 | `a` re-shares on the next ranked LAN address, live | `hooks/useStreamSession.ts`, `screens/StreamScreen.tsx` |
| 5 | Phone read position/idle time in the snapshot and the TUI | `engine/turbo-server.ts`, `engine/stream.ts`, `types.ts` |
| 6 | Page reports starting/buffering/playing + **Reload stream** | `engine/turbo-server.ts` |
| 7 | MKV warning before scanning; no media fetch until the user asks | `utils/media.ts`, `screens/StreamScreen.tsx` |
| 8 | Pure rules extracted and tested | `utils/phone.ts`, `test/phone.test.ts` |
| 9 | Live remux to fMP4 for MKV/AVI/TS (ffmpeg) | `utils/remux.ts`, `engine/turbo-server.ts` |
| 10 | `.mov` treated as inline-playable | `utils/media.ts` |
| 11 | `--doctor` reports the remux mode | `doctor.ts` |
| 12 | Phone playback clock → `/p/<token>/tick` beacon | `engine/turbo-server.ts` |
| 13 | Switchback relaunches the desktop player at that clock | `utils/players.ts`, `hooks/useStreamSession.ts` |
| 14 | Mirroring starts at the desktop playhead (ffprobe duration) | `utils/remux.ts`, `utils/phone.ts`, `engine/stream.ts` |
| 15 | Paused phone reads as paused | `utils/phone.ts` |
| 16 | Player exits under 2.5 s no longer tear the stream down | `hooks/useStreamSession.ts` |
| 17 | Players listed once (PATH symlink vs app bundle) | `utils/players.ts` |

## Notes on the two judgement calls

**Upgrading the socket instead of asking for a restart.** `prepareLan()` closes
the listener, rebuilds it on `0.0.0.0`, and rebinds the same port (falling back
to a neighbour). Stream state — torrent, file, window, playhead, token — is
untouched, and only the rare loopback-only machine pays for it. The alternative
(the old "restart with `--phone`" message) can never be acted on while a stream
is running.

**Not pretending MKV plays — until there is a real path.** The first pass only
said "use VLC", because a *transcode* would contradict the tool's "no external
tools, pure Node" promise. A **remux** does not: `-c:v copy` reuses the bytes
already in the cache, so the only cost is one ffmpeg process and an AAC encode
of the audio. That is cheap enough to run for every share, so it does — and
when ffmpeg is absent nothing changes, the hand-off simply stays as it was.

## File types on the phone

| Source | Phone gets | Verified |
|---|---|---|
| MP4 · M4V · MOV · WebM · OGV | inline, seekable | range/seek checks above |
| MKV (H.264 + AAC) | live fMP4, no seek | page + route tests |
| AVI (H.264 + MP3) | live fMP4: h264 copied, MP3 → AAC | `ffprobe`: `h264` + `aac`, 4.07 s, `video/mp4` |
| MKV (H.264 + AC3) | live fMP4: h264 copied, AC3 → AAC | `ffprobe`: `h264` + `aac` |
| HEVC / AV1 / XviD video | copied as-is; VLC still needed | by design — no transcode |
| No ffmpeg | VLC hand-off, page still works | 503 on `/live.mp4` when no plan |

Every remux run above was checked twice: the bytes ffprobe saw were a valid
fragmented MP4, and no `ffmpeg` process survived the client hanging up.

## Mirror ⇄ switchback

`l` mirrors, `l` again returns, and the position travels with it.

| Step | Mechanism |
|---|---|
| phone → computer | the page posts `GET /p/<token>/tick?p=<secs>&d=<secs>&s=<0\|1>` every ~4 s, plus on pause and page hide |
| TUI | `● phone connected — 12:34 / 45:00`, footer `l take back at 12:34`, `⚠` when the clock stops moving |
| computer → phone | the engine maps the desktop playhead's bytes through the probed duration, and the page seeks on `loadedmetadata` |
| switchback | the desktop player is relaunched at the phone's clock (`--start`, `--start-time`, `--mpv-start`) with the stream untouched |

A custom player binary and the OS opener get no offset flag, and the player line
then says nothing rather than claiming a resume.

Offset flags, checked against the players themselves:

| Player | Flag | Evidence |
|---|---|---|
| mpv | `--start=<secs>` | argv resolved against the installed `/opt/homebrew/bin/mpv` |
| IINA | `--mpv-start=<secs>` | live run of the installed IINA: `[lavf] queuing seek to 3.000000` |
| VLC | `--start-time=<secs>` | documented by VideoLAN (`--start-time <seconds>`, sub-second since 1.0.0); not installed here, so argv only |

## Verification

```bash
npm run typecheck
npm test
npm run build
npm run smoke
npx tsx tools/render-smoke.tsx
```

`npm test` covers the share phases, the clock, every status tone, the container
rule, the remux argv, the no-source-before-consent page, the live-pipe route,
the LAN rebind and the snapshot's new fields. `render-smoke` covers the
queued-share state inside Ink.

Mirror hand-off, measured here: the beacon answers `204` and lands in the
snapshot (`remotePositionSecs` 4.5, `remoteDurationSecs` 6, `remotePaused`
true); the duration probe returns `6` for an MP4 and `4.006` for an MKV through
the real canonical `/webtorrent/…` route; the rendered page carries
`var START = 2.5` and seeks on `loadedmetadata`.

End-to-end, outside the suite: an AVI and an AC3 MKV were served through
`TurboServer` with `remuxPlanFor()`, fetched over the LAN as `/live.mp4`, and
inspected with `ffprobe` — both arrived as `video/mp4` with an `h264` video
stream and an `aac` audio stream, and the original container stayed on the
`/media.<ext>` route for VLC (`206`).

## Still queued

`updates/2.3.0/ROADMAP.md` keeps the remaining candidates. **Phone playhead in
the TUI** and the container limit are handled here; sidecar subtitles, resume
position and `--json` are untouched.

A **full transcode** (`--transcode`, libx264/HEVC → H.264 720p) is the only way
to cover XviD/AV1/HEVC video on the phone. It is left out on purpose: it is a
real-time CPU cost per viewer, it needs a quality/bitrate decision, and it
would be the first feature that can actually drop frames on a laptop.
