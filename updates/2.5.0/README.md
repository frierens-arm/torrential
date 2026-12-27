# torrential 2.5.0 — two lanes, one source card

torrential now has two playback lanes: the existing **torrent lane**
(WebTorrent + turbo server) and a **stream lane** (direct HLS/MP4 from free,
keyless community APIs). One search, one results list, one source card per
movie or episode. You switch lanes with one key, and a dead torrent or a broken
stream offers the other lane in place.

Anime works in both lanes inside the same TUI — no ani-cli window, no separate
script and no mode switch. Everything stays local, keyless and free for
personal use.

## What shipped

| Piece | What it does |
|---|---|
| Source card | One card per movie, episode or anime episode: `TORRENTS` ranked by seeders and `STREAMS` grouped by source with a health dot. Down sources dim and sort last. Torrents show at once; streams resolve in the background and never block the card. |
| Card keys | `↑`/`↓`/`j`/`k` move, `t` plays the highlighted torrent, `s` plays the highlighted stream, `⏎` plays the selection, `1`–`9` pick a quality or source, `q` cycles stream quality before playback, `n`/`p` cycle torrents, `r` restarts a resumable torrent, `b`/`Esc` back. |
| Lane preference | `prefer` = `auto` \| `torrent` \| `stream` picks the default lane and cursor. With `auto`, the lane you last played is remembered per show for the session (in-memory; `state.json` keeps its existing format). |
| Fallback in place | A dead torrent (metadata timeout / dead swarm) or a failed stream shows `press s to try a stream for this episode` / `press t to try a torrent for this episode` (or `movie`). One key returns to the card and plays the other lane — no new search. |
| Stream fallback | `stream_fallback: true` asks every applicable source and retries the next candidate once before showing the error. `false` asks only the first applicable source. |
| Relay | `stream_relay: true` (default) plays header-gated candidates through a `127.0.0.1` loopback relay: the player gets the relay URL, upstream headers (Referer, User-Agent, Cookie) stay on the relay session, and subtitle tracks are proxied too. `false` keeps direct pass-through with the Referer on the player argv. Referer, subtitles and skip times work in both modes. |
| Clock and resume | With `mpv_ipc: true` and mpv or IINA, the player gets `--input-ipc-server` / `--mpv-input-ipc-server` and `time-pos` / `duration` feed `StreamStats.positionSecs` / `durationSecs`. Direct anime episodes resume through the existing `state.json` rules. Without a clock the screen shows elapsed time only — never a faked percentage. |
| StreamScreen | Direct block shows source label, quality + candidate `n/total`, audio, subtitle tracks, relay or pass-through mode, position/duration (or elapsed only) and the fallback hint line. Torrent rows stay hidden for direct streams. `--no-player` prints the stream URL on screen. |
| Health | Three consecutive failures mark a stream source down for 30 minutes: it dims, sorts last and is skipped until cooldown. `--doctor` prints `ok` or `broken` per stream source. |
| Privacy | Resolved stream URLs live on in-memory objects only. They never reach `state.json`, `torrential.log` (argv logs use `redactUrlArgs`) or test snapshots. Metadata and ID mappings are cached as before. |

## New CLI flags

| Flag | Effect |
|---|---|
| `--prefer torrent\|stream\|auto` | Default source-card lane for this session |
| `--stream-sources <ids>` | Stream sources in priority order: `hiyori`, `anicli` (`ani-cli`), `vidsrc`, `twoembed` (`2embed`), `autoembed` |
| `--no-stream-relay` | Direct pass-through — candidate URL and Referer go to the player |
| `--no-stream-fallback` | Ask only the first applicable source; no one-shot retry |
| `--no-mpv-ipc` | No playback clock; elapsed time only, no direct resume position |

## New config keys

`prefer`, `stream_sources`, `stream_relay`, `stream_timeout`,
`stream_fallback`, `mpv_ipc` — defaults are `auto`, `["hiyori", "vidsrc"]`,
`true`, `12`, `true`, `true`. See [docs/CONFIG.md](../../docs/CONFIG.md).

## Files

- `src/ui/App.tsx` — source-card route, identity lookup, lane memory, fallback
  hand-off, direct teardown/resume.
- `src/ui/screens/SourceCardScreen.tsx` — new: the two-section card.
- `src/ui/screens/StreamScreen.tsx` — direct block (source, quality, audio,
  subtitles, clock/elapsed, relay, fallback hint) and fallback key.
- `src/ui/navigation.ts` — `sourcecard` route and pure card-cursor/lane/fallback
  rules.
- `src/ui/results.ts` — stream grouping, applicable/enabled sources, card rows,
  `streamCandidateRow`, `torrentsForAnimeEpisode`.
- `src/ui/hooks/usePlayer.ts` — direct launch chain, early-exit detection,
  mpv/IINA clock connection.
- `src/ui/hooks/useStreamSession.ts` — direct lane runtime: relay session per
  stream, clock → stats, one retry, quality cycling, teardown report.
- `src/utils/direct.ts` — playback plan, subtitle proxy, candidate stats,
  clock helpers, retry and dead-torrent helpers.
- `src/utils/players.ts` — optional trailing IPC socket on the launch chain,
  `redactUrlArgs` for the debug log.
- `src/cli.tsx` — the five flags and help text.
- Docs: `README.md`, `docs/ARCHITECTURE.md`, `docs/CONFIG.md`, `CHANGELOG.md`,
  `updates/2.5.0/README.md`.
- Tests: new `test/card.test.ts`.

## Verification

```bash
npm run typecheck
npm test
npm run build
npm run smoke
```

`test/card.test.ts` covers navigation and card keys, lane fallback offers, relay
wiring against a real loopback `StreamRelay` session, subtitle proxying, clock
wiring (`applyClockSnapshot`, `directClockLabel`, IPC argv for mpv/IINA/VLC/
custom, `redactUrlArgs`), one-shot stream retry and dead-torrent detection.

## Not verified here

- A real mpv/IINA process feeding a live IPC clock (unit tests cover argv,
  snapshot and label logic; the socket plumbing is tested in
  `test/mpv-ipc.test.ts`).
- Real playback through the relay against a live stream source, and the live
  vidsrc/hiyori endpoints (network access, rotating CDN tokens).
- `--doctor` against the real stream sources.
- Phone share for direct streams — not implemented yet (TODO below).

## TODO

- **Phone share for direct streams.** The stretch goal. The existing share is
  served by the torrent engine's turbo server and the stream relay binds
  `127.0.0.1` only. Shipping this needs (1) an HLS-capable phone page and
  (2) a LAN-facing, token-gated proxy for the relay session in
  `src/engine/turbo-server.ts` (outside this part's file list). The existing
  LAN/token gate is unchanged and still passes its tests.
