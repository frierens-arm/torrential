# 2.4 roadmap — what 2.3.0 deliberately left out

The 2.3.0 review surfaced four feature candidates and two maintainability
items. They were not shipped with the hardening release because each one adds
user-facing surface and needs its own testing pass (and, for subtitles, a
decision about sidecars vs. an external service).

## Features

### Sidecar subtitles (`S01E02.mkv` → `S01E02.srt`)
Detect subtitle files inside a torrent that is already being streamed, select
their pieces (they are tiny), serve them from the turbo server, and hand them
to the player (`--sub-file=` for mpv, `:sub-file` for VLC, `<track>` on the
phone page).

Why it needs its own release: the engine currently selects exactly one video
file, so this is the first change to the "one active file" assumption in
`engine/stream.ts`, and the phone page needs a second range-served resource.

### Resume position per episode — **shipped in 2.4.0**
2.3.1 added the position bridge (the phone reports its clock, the engine maps
the playhead's bytes onto a timestamp). 2.4.0 closed it: the offset is written
to `state.json` at teardown (and on ctrl+c), the pre-flight card offers
`resume at 12:34`, `r` starts over, and the same-release / 30 s / ≥90% /
< 60 s-left rules live in `src/utils/resume.ts`. Details in
`updates/2.4.0/README.md`.

### Phone playhead in the TUI — **shipped in 2.3.1**
The turbo snapshot now carries `remotePlayheadByte` / `remoteLastReadAt`, and
`StreamStats` carries `phoneProgress` / `phoneIdleSecs`, so the share line reads
`phone connected — 42% of the file · reading now · cache ≈ 0:38 ahead` and
`⚠ no data for 25s` when the phone stops pulling bytes.

### Non-interactive output (`--json`, `--no-tui`)
Make the hunt scriptable: emit merged results as JSON and skip Ink.

Why it needs its own release: it is a second output surface, so it needs its
own tests and a stability promise for the schema.

## Maintainability

### Lint / format gate
No ESLint or formatter config exists (there is already an
`eslint-disable-next-line` in `src/ui/App.tsx`). A dependency-light linter
(Biome or oxlint) plus one CI step would catch unused imports and drift that
plain `tsc` misses. Deferred because adopting one reformats the whole tree in
one commit and would bury this release's diff.

### `noUncheckedIndexedAccess`
The UI indexes `rows[selected]` in every screen. Turning the flag on module by
module (start with `utils/`) would convert a class of windowed-list crashes
into compile errors. Deferred because it is only worth doing alongside the
linter adoption so the mechanical fixes happen once.
