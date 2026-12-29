# Changelog

Notable changes to **torrential**. The CLI flags and `config.json` keys are the
public surface; anything marked *internal* can change without notice.

## 2.5.0 — unreleased

Two lanes, one card: the torrent lane as before, plus a stream lane (direct
HLS/MP4 from free, keyless community APIs). One search, one results list, one
source card per movie or episode. Everything stays local, keyless and free.

### Added
- **Source card.** Picking a movie, an episode or an anime episode opens one
  card with `TORRENTS` (ranked by seeders) and `STREAMS` (candidates from
  `resolveStreamLane()`, grouped by source with a health dot; down sources dim
  and sort last). Keys: `↑`/`↓` move, `t` torrent lane, `s` stream lane,
  `⏎` play selected, `1`–`9` pick a quality or source, `q` cycles stream
  quality before playback, `b`/`Esc` back. Torrents show at once; streams
  resolve in the background and never block the card.
- **Stream lane.** `resolveStreamLane()` sources: `hiyori`, `anicli` (anime)
  and `vidsrc`, `twoembed`, `autoembed` (movies/TV). Anime works in both lanes
  in the same TUI, with no ani-cli window and no mode switch.
- **Lane preference and memory.** `prefer` (`auto` | `torrent` | `stream`)
  picks the default lane and cursor. With `auto`, the lane you last played is
  remembered per show for the session. `--prefer` overrides it.
- **Lane fallback in place.** A dead torrent (metadata timeout / dead swarm)
  or a failed stream offers the other lane on the same screen: `press s to try
  a stream for this episode` / `press t to try a torrent for this episode`.
  No new search. `stream_fallback: true` retries the next stream candidate
  once before showing the error.
- **Loopback relay for header-gated streams.** With `stream_relay: true` the
  player and the phone share receive a loopback relay URL and the upstream
  headers (Referer, User-Agent, Cookie) stay on the relay session; subtitles
  are proxied too. With `stream_relay: false` the candidate URL is passed
  through directly with its Referer. Referer, subtitles and skip times work in
  both modes.
- **Playback clock (mpv / IINA).** With `mpv_ipc: true` the player gets
  `--input-ipc-server` (mpv) or `--mpv-input-ipc-server` (IINA) and `time-pos`
  / `duration` feed `StreamStats.positionSecs` / `durationSecs`. Direct anime
  episodes resume through the existing `state.json` rules. Without a clock the
  stream screen shows elapsed time only — never a faked percentage.
- **StreamScreen direct block.** Source label, quality (with candidate
  `n/total`), audio, subtitle tracks, relay or pass-through mode, position and
  duration (or elapsed only), and the fallback hint line. Torrent rows stay
  hidden for direct streams. `--no-player` prints the stream URL on screen.
- **Stream source health.** Three consecutive failures mark a source down for
  30 minutes; it dims, sorts last and is skipped until its cooldown passes.
  `--doctor` prints `ok` or `broken` per stream source.
- **CLI flags.** `--prefer torrent|stream|auto`, `--stream-sources <ids>`,
  `--no-stream-relay`, `--no-stream-fallback`, `--no-mpv-ipc`.
- **Self-update with `torrential -U` (or `--update`), like `ani-cli -U`.**
  A git checkout is fast-forwarded from its upstream branch and rebuilt for
  you (`npm install` only when the lockfile changed, then `npm run build`).
  Installs without `.git` compare versions with GitHub `main`, build the
  download in a temp directory and swap the published files in. Local changes
  and diverged branches stop with a clear message instead of being overwritten.
- **Config keys.** `prefer`, `stream_sources`, `stream_relay`,
  `stream_timeout`, `stream_fallback`, `mpv_ipc`.

### Changed
- **Movies, episodes and anime episodes open the source card** instead of the
  old torrent-only pre-flight card. The `detail` route stays for compatibility.
- **Resolved stream URLs are never cached or logged.** They live on the
  in-memory candidate/stat objects only, never in `state.json`,
  `torrential.log` (player argv logs redact every http(s) URL) or test
  snapshots. Metadata and ID mappings are still cached.
- **`--no-tui` / `--no-player`, `--doctor`, phone share, skins and the
  existing keybindings are unchanged** for the torrent lane.

### Tests
- `test/card.test.ts`: source grouping and down-last ordering, card cursor
  keys, digit and lane jumps, `prefer`/memory/default lane, fallback offers,
  relay wiring (real `StreamRelay` session), subtitle proxying, clock wiring
  (`applyClockSnapshot`, `directClockLabel`, IPC argv for mpv/IINA/VLC/custom,
  `redactUrlArgs`), one-shot stream retry and dead-torrent detection.
- `test/update.test.ts` covers version comparison, the git fast-forward /
  rebuild / refusal paths and the non-git archive update with a fake runner
  and fetch.
- `test/relay.test.ts`, `test/streams.test.ts`, `test/health.test.ts`,
  `test/direct.test.ts`, `test/players.test.ts` and `test/navigation.test.ts`
  keep covering the foundation and earlier parts.

### Phone web player: liquid glass

Liquid glass for the phone web player, ported from
[rust-glass](https://github.com/MasterKPG/rust-glass).

#### Added
- **The phone page now wears real liquid glass.** When WebGL is available, one
  canvas draws every pane with the rust-glass optical model: continuous
  squircle corners, a curved bevel that refracts the film behind the glass,
  spectral dispersion with 8-tap supersampling near the rim, blur, saturation
  and range compression, rim light, inner glow and shade, a dark edge, tinted
  drop shadow and press glow. The presets map onto the player: `regular`
  capsules for the title bar, `clear` for the controls and play button, and
  `thick` for the options sheet and toast.
- **Adaptive glass.** The title bar and controls sample the captured backdrop
  and cross-fade between dark and light glass, switching their text and icons
  to dark ink over a bright film.
- **An ambient backdrop** — a blurred, 64px-wide copy of the film fills the
  letterbox bars and the handoff screen, so the glass always has colour behind
  it to bend.
- **The CSS/SVG glass stays as the fallback** when WebGL is unavailable, a
  context is lost, or the phone asks for `prefers-reduced-transparency`.

#### Changed
- **The glass is clearer and punches harder.** Blur dropped from 4.2 / 0.5 / 11
  to 1.2 / 0 / 3, the tint lets far more of the film show through, and stronger
  refraction, chromatic dispersion, inner glow, rim light and dark edge make
  the pane edges pop without a heavy dark slab over the video.

#### Fixed
- **The inline options sheet was squeezed to a sliver.** `.sheet` is absolutely
  positioned again, so the sheet overlays the player instead of competing with
  the video in the flex stage.
- **Chrome stacked above the glass canvas.** The title bar, dock, play button,
  sheet and toast now sit above the WebGL layer; the idle slide also repaints
  the canvas so no pane stays frozen after the controls leave.

#### Tests
- `test/share.test.ts` checks the rust-glass presets and shader markers, parses
  the inline script with `vm.Script`, and raises the self-contained page budget
  to 64 KB (currently about 59 KB).

## 2.4.1 — 2026-12-10

A resume accuracy fix. Nothing new to learn: the point that is saved is now
where the picture was, not where the player's reader had got to.

### Fixed
- **A resume could land up to a minute past where playback stopped.** The
desktop point came from the reader's HTTP position, and mpv is launched with
`--cache-secs=90`, so the reader sat a minute or more ahead of the picture.
`watchedPosition()` now saves the lower of two bounds: the read position minus
`RESUME_REWIND_SECS` (20 s), and wall clock since the player's first read — the
picture cannot be further along than the time playback has had. Erring low on a
pause or a stall is deliberate: replaying a few seconds beats skipping past
the scene you stopped in.
- **The priority band made for the resume point was never released.** It is a
head-sized selection at priority 3 that does not move with the playhead, so
after a minute it pulled bytes already behind the picture and competed with the
rolling window. It is now deselected as soon as the reader passes its end
(`releaseResumeWindow`); the band also uses a removable stream selection when
the engine supports it, so the whole-file selection is never clipped.
- **The dependency audit went red.** Two advisories landed in the runtime
tree: `ws` (high, memory exhaustion via automatic pong responses) and
`cross-spawn` (critical, command injection on Windows). `npm audit fix` moved
them to `ws` 8.23.2 and `cross-spawn` 7.1.2 inside the ranges already used, so
`npm audit --omit=dev --audit-level=high` passes again. Four moderate
`css-what` advisories under `cheerio` remain and are below the gate; the only
fix is a breaking `cheerio` downgrade, so they are left alone.
- **The save path had no test.** `test/resume-save.test.ts` drives the whole
chain: read position and clock → `watchedPosition()` → `recordProgress()` →
`saveState()` → `loadState()` → `resumeOffer()`, including the 90 s readahead
case, a resumed stream's start offset, and a different encode of the same
episode.

## 2.4.0 — 2026-12-10

Resume playback. Stop an episode halfway, close the player, come back — the
pre-flight card offers `resume at 12:34` instead of starting at 0:00.

### Added
- **Resume at the second you stopped.** `state.json` now keeps a playback
  point next to the last-watched episode: the offset, the file length, the
  release name and the file that played. Teardown writes it (player closed,
  `q`, or `ctrl+c`), so quitting half-way is the normal path, not a lost
  session.
- **The pre-flight card offers it.** `⏎` continues from the saved point, `r`
  starts over, and the line reads `resume at 12:34 · 28% watched`. Cycling
  with `n`/`p` shows it only on the release that was actually watched: a
  different encode of the same episode starts from the top.
- **Explicit start-over rules, not a guess.** A point under 30 s was barely
  started; 90% watched or under a minute left ends before the player can
  settle — both start over. Without a saved duration the card still offers the
  clock, just not the percentage.
- **The phone starts where the episode was left.** A share opened before the
  desktop player reads a byte uses the saved point, and a resumed stream marks
  that window as critical as soon as the duration probe answers, so the swarm
  fetches around 12:34 instead of the first 4 MB.
- **The stream screen shows the playback clock** (`at 12:34 / 45:00`) next to
  the cache bar, so the point being saved is visible while it happens.
- `src/utils/resume.ts` holds the pure rules: same-release matching, the
  min/finished/remaining thresholds and the readahead rewind.

### Changed
- `state.json` entries can carry a `resume` object. Older files load
  unchanged; a broken resume object is dropped on its own, keeping the
  episode history.
- Re-opening the SAME episode no longer clears its saved point before the new
  attempt starts — a stream that fails to launch keeps the old offset.
- The phone share block reads `starts at 12:34` instead of `mirrored at`,
  because a resume share is not a mirror.

### Known limits
- Resume needs `ffprobe` (ships with ffmpeg). Without it bytes cannot become
  seconds, so no point is saved and the card stays as it was.
- The desktop point comes from the reader's HTTP position, which runs ahead of
  the picture by the player's buffer. `RESUME_REWIND_SECS` (20 s) is taken back
  so a resume replays a little instead of skipping any. The phone's clock is
  exact.

## 2.3.1 — 2026-11-28

A phone-hand-off release. Nothing here changes how a torrent is searched or
streamed to this machine; it makes "watch on my phone" work when it is asked
for, and readable when it is not.

### Fixed
- **`l` pressed before the stream was ready did nothing.** Sharing was gated on
  `phase === 'streaming'` and gave no feedback during metadata or priming, so a
  request in the first seconds looked exactly like a broken key. The intent is
  now queued, honoured on `ready`, and shown as
  `○ queued — the QR appears as soon as the stream is ready`.
- **Revoking a share left playback with nowhere to go.** The desktop player is
  closed at hand-off, so pressing `l` again kept streaming into an empty room.
  It now relaunches the local player at the current endpoint.
- **A loopback-only stream server refused to share and asked for a restart.**
  `TurboServer.prepareLan()` rebuilds the listener on the wildcard address and
  rebinds the same port (falling back to a neighbour), so sharing no longer
  requires leaving the app mid-stream.
- **The QR address can be changed live with `a`.** Detection can pick a VPN or
  a second NIC on a multi-homed machine; the old recovery was a restart with
  `--lan-ip <addr>`, which threw away the stream.
- **A refused LAN request answered with an empty body.** A phone browser
  renders that as "can't connect, did you type the URL right?" — byte for byte
  what an unreachable computer looks like, so a revoked link and a blocked
  network could not be told apart from the handset. Any path outside the live
  token now returns a small page that says the request reached this computer.
- **The phone's read-ahead followed the wrong reader.** The piece window was
  anchored at the minimum read position of every connection, so a paused range
  request left open at an earlier byte held it there while the phone was
  elsewhere. Measured here with two LAN readers: the phone read at 103 MB
  while the priority window covered 0–9 MB, leaving the pieces it was about to
  need to spare bandwidth — which appears as playback starting and stopping
  every few seconds while the desktop plays fine. The window now follows a
  recent remote read whenever it is ahead, and is sized from measured playback
  as well as swarm speed, so the reader is always inside its own read-ahead.
- **The phone started on the first frame it received.** It now waits for six
  seconds of film (never more than twelve) before it starts, turning a handful
  of start/stop stutters into one short "buffering".
- **An undecodable container was still transferred to the phone.** A hidden
  `<video>` keeps loading, so the MKV page pulled pieces that could never be
  shown and dragged the turbo window with them. The media source is now
  attached only when the user asks the browser to try.

### Added
- **Mirror ⇄ switchback, on the same second.** `l` mirrors the stream to the
  phone and `l` again takes it back. The page reports its playback clock to
  `/p/<token>/tick`; the TUI shows `phone connected — 12:34 / 45:00` and offers
  `l take back at 12:34`; the desktop player is relaunched with `--start` /
  `--start-time` / `--mpv-start` at that timestamp. The torrent, the cached
  pieces and the turbo window are never touched, so switching costs one player
  launch and nothing else — no re-search, no re-fetch, no lost position.
- **Mirroring starts where you are, not at 0:00.** The file duration is probed
  once at stream start (ffprobe), which lets the engine turn the desktop
  playhead — known only in bytes at the socket — into a timestamp. The phone
  opens near that point and seeks precisely itself.
- **A paused phone reads as paused** (`phone paused at 12:34`), so taking
  playback back is a decision rather than a guess.
- **A player that closes instantly no longer kills the stream.** `iina-cli`
  hands the URL to an already-running IINA and returns immediately; that exit
  was indistinguishable from "the user finished watching" and tore the session
  down — worst of all right after a switchback. A player now has to survive
  2.5 s before its exit means the end, and a failed hand-off says so instead of
  ending the stream. Verified against the installed IINA: `--mpv-start=3`
  produces `[lavf] queuing seek to 3.000000`.
- **Mirroring an errored stream no longer queues silently.** Pressing `l` after
a dead swarm used to record a share that could never start, because 'error'
  has no 'ready' to wait for. It now says so instead.
- **`--doctor` lists each player once** — `/usr/local/bin/iina` is a symlink to
  the app bundle, so the same player used to appear twice.
- **Live remux for containers a phone cannot demux.** With `ffmpeg` installed,
  `/p/<token>/live.mp4` pipes `ffmpeg -c:v copy -c:a aac … -movflags
  frag_keyframe+empty_moov` into the phone as fragmented MP4 and MKV, AVI and
  MPEG-TS play in the browser. The video stream is never re-encoded, nothing is
  written to disk, and ffmpeg reads the same local endpoint the desktop player
  would have opened. Audio is normalised to AAC stereo, which is what makes
  AC3/DTS releases watchable at all. VLC stays one tap away for HEVC/XviD
  video, the page says the live stream cannot be seeked, and without ffmpeg
  nothing changes except that `--doctor` now says so.
- **`.mov` counts as inline-playable** — it is ISO-BMFF like MP4 and both
  Safari and Chrome decode H.264/AAC inside it, so a MOV release no longer
  takes the hand-off path.
- **Live phone telemetry.** The share block reports
  `● phone connected — 42% of the file · reading now · cache ≈ 0:38 ahead`, and
  `⚠ no data for 25s` when the phone stops pulling bytes, so a wedged hand-off
  is a number instead of an endless green dot. `TurboSnapshot` gained
  `remotePlayheadByte` / `remoteLastReadAt`; `StreamStats` gained
  `phoneProgress` / `phoneIdleSecs`.
- **The phone's throughput, on screen.**
  `● phone connected — 12:34 / 45:00 · reading now · 1.4 MB/s · cache ≈ 0:28
  ahead`. Sampled from the bytes actually written to other devices, because a
  phone that buffers every few seconds with a healthy cache here used to look
  identical to one playing smoothly: every other field describes position, not
  rate. `TurboSnapshot` gained `remoteBytesPerSec`, `StreamStats` gained
  `phoneBytesPerSec`.
- **A phone page built like a cinema app, not a debug form.** Full-bleed video
  with one glass title bar and one control pill: play/pause, a scrubber with
  the buffered tail drawn behind the playhead, a clock, fullscreen, and IINA's
  habit of fading everything out 2.6 s into the film. The glass actually
  refracts: an inline `feDisplacementMap` bends the backdrop and only then
  blurs it, under a corner window reflection, a diagonal sheen, a grain tile
  and a chromatic rim. The order is the whole effect — warping after the blur
  moves an image that is already smooth, which reads as a flat translucent
  block, and that is what the first attempt shipped. It covers only those two
  bars, and only while they are visible: a full-screen backdrop filter would
  re-sample every decoded frame on the phone's GPU. Still one document, no
  fonts, no images, no script beyond the file itself.
- **The details that make it feel like a player.** Double-tap either side of
  the film to skip ten seconds, with a small pane saying which way; a reload
  after a stall resumes where it stopped instead of rewinding; the screen wake
  lock is taken again after a notification sends the tab to the background;
  the controls come back on their own when the film ends; the buffered line
  turns amber under four seconds; and there is no double-tap zoom or stray
  text selection to fight. The resume position lives in memory only — the page
  still stores nothing on the phone.
- **A container warning before the QR is scanned.** Sharing an MKV/AVI says the
  page will hand the file to VLC, so an unplayable phone is not mistaken for a
  broken QR code.
- **The phone page says what it is doing** — starting, buffering, or
  `playing 12:34 / 45:00 · 30s buffered ahead` — with a **Reload stream** button
  for a wedged hand-off, and a clearer "no VLC? copy the link" line.
- `src/utils/phone.ts` (share phases, clock, status line),
  `src/utils/media.ts` (the container rule the TUI and the page now share) and
  `src/utils/remux.ts` (ffmpeg lookup + the remux argv).
- Tests for the share phases, the clock, every status tone, the container rule,
  the remux argv, the no-source-before-consent page, the live-pipe route and the
  LAN rebind; `tools/render-smoke.tsx` covers the queued share state.
- `updates/2.3.1/` records the diagnosis and what was deliberately left out.

## 2.3.0 — 2026-11-16

A hardening release: everything here makes an existing feature honest or
cheaper, not louder.

### Fixed
- **`max_results` actually caps the table.** The key was documented and
  validated since 2.1.1 but nothing read it, so a session kept every row the
  sources returned. The merged list is now trimmed to the healthiest swarms
  (by seeders) once it exceeds the configured cap.
- **`@types/node` matches the runtime.** Types move to 22 next to the `engines`
  requirement, so Node 22-only APIs no longer type as absent.

### Changed
- **A superseded search stops scraping.** The session `AbortSignal` now flows
  from `useSearch` through `runSearch` into every provider request
  (`fetchText`/`fetchJson`). A new query, a `/mode` switch or an app exit drops
  the in-flight indexer requests instead of letting each run to its timeout.
- **One bounded retry per provider call.** A genuinely transient failure
  (reset socket, 5xx, DNS hiccup) is retried once after 250 ms. Blocks,
  timeouts and cancellations never are — they will not improve by asking again.
- **`src/ui/hooks.ts` folded into `src/ui/hooks/`** as `useTerminal.ts`. The
  repo no longer has two modules called "hooks" (*internal*).

### Added
- Tests for the pure modules that had none: player argv and launch-chain
  fallbacks (`buildPlayerLaunch`, `findOnPath`, `resolveLaunchChain`),
  `--sources` alias parsing, the slash-command parser, 1337x mirror URL
  construction, and a version-drift guard that keeps `version.ts`,
  `package.json` and this file in agreement.
- CI gained a `dependency audit` job (`npm audit --omit=dev --audit-level=high`)
  and weekly Dependabot updates for npm (monthly for Actions), so the pinned
  `webtorrent` / native-dependency set is reviewed on a schedule.
- `updates/2.3.0/` records what shipped here and what is deliberately queued
  for the next release.

### Removed
- `tools/test-fixes-130.tsx` and `tools/test-fixes-131.tsx` — one-off
  verification harnesses from the 1.3.x cycle that no npm script or CI job ran.
  Their still-relevant assertions (slash commands, mirror URLs) now live in
  `npm test`.

## 2.2.0 — 2026-10-24

### Added
- **Watch on your phone.** `l` on the stream screen (or `--phone` at launch)
  prints a QR code for the file you are already streaming. Scanning it opens a
  dependency-free mobile web player on the same Wi-Fi and playback moves to the
  phone: the desktop player closes, the engine keeps downloading and seeding,
  and the turbo playhead follows the phone's reads instead. Nothing is saved on
  the handset.
- **LAN-only, token-scoped sharing.** While sharing is off, every non-loopback
  request is refused on every route. While it is on, only `/p/<random-token>`
  and its media route are reachable — `/webtorrent/<hash>/…` never leaves the
  machine. `l` again revokes the token immediately.
- **Native player hand-off** from the phone page — Android `intent://`, iOS
  `vlc-x-callback://` — for containers a browser refuses (MKV, HEVC, AC3), plus
  a copy-link button and a best-effort screen wake lock.
- **`--lan-ip <addr>`** pins the address advertised on the QR for multi-NIC or
  VPN machines; detection otherwise prefers 192.168 → 172.16 → 10 and ranks
  virtual adapters last.
- **Live connection feedback.** Remote HTTP readers are counted separately from
  the local machine, so the stream screen shows `○ waiting for your phone…`
  until the phone actually starts reading, then
  `● phone connected — playback moved to your phone`. A share that never arrives
  is now visibly a network/permission problem instead of a silent failure.
- **`--doctor` phone-sharing section** — ranked LAN addresses (plus alternates
  to pin with `--lan-ip`), a LAN bind test, the macOS firewall state and the
  Local Network permission reminder.
- Tests for LAN address selection/ranking, loopback classification, share-token
  gating, the phone page, Range responses on the share route, remote
  connection counting and QR rendering. `tools/render-smoke.tsx` now asserts
  the QR, the waiting state and the connected state render inside Ink.

### Changed
- **Finishing an episode returns to the episode grid**, cursor on the next
  episode, instead of the torrent pre-flight card for the episode just watched.
  Stopping early still returns to the card. The decision lives in
  `utils/playback.ts` so it is unit-tested.
- `qrcode-terminal` (Apache-2.0, no runtime dependencies) renders the QR as
  Unicode half blocks — no ANSI escapes, so Ink measures and wraps it normally.

### Fixed
- Player-exit → teardown wiring is suppressed during a phone hand-off, so
  closing the desktop player no longer kills the stream the phone just started
  using.

## 2.1.1 — 2026-10-24

### Added
- **`--doctor`** — runtime, config warnings, cache writability, disk space,
  player detection, port availability and a live probe of every indexer in one
  plain-text report. Exits non-zero on a hard failure. `--offline` skips the
  network probes, so it works on a plane and in CI.
- **`--debug[=<path>]`** — opt-in diagnostic log (`TORRENTIAL_DEBUG=1` and
  `TORRENTIAL_LOG` also work). Search timings, metadata cache hits, turbo bind
  results, the selected file, player argv and teardown all land in
  `<cache>/torrential.log`; nothing is written to the TUI frame.
- **Continuity** — recent searches (recalled with `↑`/`↓`), the last episode
  streamed from a season preselected and marked `▶`, and a finished episode
  advancing the pre-flight card to the next one.
- **Unit tests + CI** — `npm test` runs a `node:test` suite over the parser,
  classifier, Range handling, playhead selection, config validation, state
  ledger, cache pruning and doctor report. CI covers Linux/macOS/Windows ×
  Node 22/24. Tag pushes publish to npm with provenance.

### Changed
- Metadata cache (`<cache>/meta`) is pruned at boot: entries untouched for 30
  days are dropped and the directory is capped at 300 files.
- Playhead tracking only follows connections that served bytes in the last
  10 s, so a paused second player or an EOF index probe can no longer drag the
  piece window away from the active reader.
- `App.tsx` split into `src/ui/hooks/*` (*internal*).
- Repo URLs corrected from the `example/torrential` placeholder.

## 2.1.0

The dual-mode edition.

- **Auto-mode movie router** — every row carries a classifier verdict
  (`movie` / `episode` / `season-pack` plus confidence). The first results
  batch is voted once: a movie majority lands on the flat list, an
  episode/pack majority or an unsure vote keeps the series tiers. A
  classifier miss looks exactly like 2.0.
- **`movies` mode** — `--mode movies` (or `/mode movies`) lands on the flat
  movie list. `tv` stays a strict firewall that drops non-episodic rows.
- **Movie pre-flight** — `⏎` on a movie opens the same card as an episode
  (seed warnings, `n`/`p` cycling); `b`/`q` returns to the list.
- **Year guards** — `Oppenheimer - 2023 [1080p]` is no longer read as E2023,
  `Blade Runner 2049` is no longer S20E49, and year-shaped `1xx` tokens are
  skipped.
- Offline coverage for the new paths: `tools/classify-smoke.mjs`,
  `tools/render-smoke.tsx`, `tools/tv-smoke.mjs`.

## 2.0.0

The episodic TV edition.

- Series grouping, season browser, episode grid, pinned season packs.
- Smart supplemental hunts: thin views re-query with `SxxExx` and `1xx`
  nomenclature and merge the results in place.
- Interactive file picker for season packs, with the target episode
  pre-highlighted.
- 1337x TV-category route, `n`/`p` pre-flight cycling, backend slots
  (`kind: 'torrent' | 'api'`) for future streaming providers.
- Cleaner teardown: after playback you land back on the pre-flight card.
