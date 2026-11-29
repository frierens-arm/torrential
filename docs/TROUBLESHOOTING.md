# Troubleshooting

Start with `torrential --doctor`. It checks the runtime, config, cache,
players, stream port and every indexer, and prints a report you can paste into
a bug report. Add `--debug` to write a log next to the cache, then include the
last few dozen lines of `<cache dir>/torrential.log`.

## Install

### `ReferenceError: File is not defined` (often after `EBADENGINE` warnings)

You are on Node 18 or 20. `webtorrent@3` and `undici@7` need **Node ≥ 22** —
the stack trace never mentions your runtime:

```
node_modules/undici/lib/web/webidl/index.js:537
webidl.is.File = webidl.util.MakeTypeAssertion(File)
                                               ^
ReferenceError: File is not defined
```

Upgrade with [nvm](https://github.com/nvm-sh/nvm) (`nvm install 22 && nvm use 22`),
[fnm](https://github.com/Schniz/fnm), or `brew install node@22`, then rerun
`npm install && npm run build`. The repo's `.npmrc` sets `engine-strict=true`,
so a too-old Node now fails at install time instead.

### `npm ERR! code EACCES` / `permission denied`

`npm link` or `npm install -g` is writing into a root-owned global prefix
(`/usr/local`, or Homebrew's Node prefix). **Do not use `sudo`** — it leaves
root-owned files behind and makes the next install fail differently. Point npm
at a prefix you own:

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.zshrc   # ~/.bashrc on bash
source ~/.zshrc

cd torrential && npm link
torrential --version
```

Other options: run from the checkout with `node dist/cli.js` (no global
install, no config changes), or fix a previous `sudo` install with
`sudo chown -R "$(id -u):$(id -g)" "$(npm config get prefix)/lib/node_modules" "$(npm config get prefix)/bin"`.

If `./dist/cli.js` itself says permission denied, the executable bit is
missing: `chmod +x dist/cli.js`, or prefix it with `node`.

## Runtime

| Symptom | What it means / what to do |
|---|---|
| `✗ 1337x blocked` chip, dim `⚠ 1337x: … (HTTP 403)` | Cloudflare challenge, common on VPN/datacenter IPs. Other sources are unaffected; retry, toggle the VPN, or `--sources tpb,nyaa`. |
| `--doctor` reports a failing indexer | That source is blocked or broken on your network right now. Use `--sources` to drop it, or a VPN/mirror for 1337x. |
| `no metadata after 45s — swarm looks dead` | Nobody is seeding. Pick a result with more seeders (the SEED column is colour-coded; red = dead). |
| Playback stalls at 0% | Rare swarm hiccup: press `q` and retry, or pick a better-seeded release. Check `⚠ warnings` and `buffer ≈ Ns ahead`. |
| `could not start the local stream server` | Port range occupied — set `port` in config; torrential probes nearby ports automatically. |
| `no player found — open the endpoint above` | Install mpv/VLC, or set `default_player` / `--player`. `--list-players` shows what was detected. |
| `system default` opened my browser | That is the OS URL handler. For a real player: `torrential -df mpv` (or `-df iina`). |
| IINA says it cannot open the file | Install the CLI (IINA menu → Install CLI Tool) and quit IINA when done to trigger teardown. |
| A movie-heavy search opened the series view | The auto router saw more episode-ish rows. Run with `--mode movies` (or `/mode movies`) and search again. |
| A movie never appears in the series list | Expected in `tv` mode — the strict filter drops non-episodic rows. Use `auto` or `movies`. |
| Want the old streaming behavior | `--no-turbo` (or `"turbo": false`) restores webtorrent's built-in server. |

## Phone sharing

| Symptom | What it means / what to do |
|---|---|
| The phone loads nothing (timeout) | The stream screen stays on `○ waiting for your phone` — the connection never arrived. On macOS, allow your terminal in **System Settings → Privacy and Security → Local Network** (incoming LAN connections are dropped silently until then). Then check Windows firewall/private network, then Wi-Fi **client/AP isolation** and guest SSIDs. `torrential --doctor` reports the advertised address, alternates, a LAN bind test and the firewall state. |
| `phone share: this stream server is loopback-only — restart with --phone` | Sharing rebuilds a loopback-only socket on `0.0.0.0` by itself (`prepareLan`); this message means that rebuild failed too. Relaunch with `--phone`, which binds `0.0.0.0` from the start. |
| `phone share: no LAN IPv4 address found` | Detection skipped every interface (VPN-only, link-local, virtual). Pass `--lan-ip <your-computer-ip>` — the URL under the QR can always be typed manually too. |
| The QR shows the wrong address | A VPN or second adapter won the ranking. Press `a` on the stream screen to re-share on the next detected address (the stream keeps running), or relaunch with `torrential --phone --lan-ip 192.168.1.42`. |
| The page says the browser cannot decode the file | The **video codec** is the problem (HEVC, AV1, XviD) — the container is handled: MKV, AVI and MPEG-TS are remuxed to MP4 automatically when `ffmpeg` is installed. Tap **Open in VLC**, or copy the link into Infuse/nPlayer. `torrential --doctor` reports whether remux is active. |
| The phone plays but will not seek | Expected on a remuxed stream: it is a live fragmented-MP4 pipe with no byte ranges. Watch from the start, or hand the original file to VLC, which seeks normally. |
| `MKV/AVI/TS need VLC on the phone` in `--doctor` | ffmpeg was not found on `PATH` or in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`. Install it (`brew install ffmpeg` · `apt install ffmpeg` · `winget install ffmpeg`) and re-share; no restart of the app is needed for a new share. |
| Playback starts, then buffers forever | Compare the two numbers on the share line: `cache ≈ Ns ahead` is what this machine already holds, `N MB/s` is what the phone is actually receiving. A healthy cache with a rate well under the file's bitrate means the phone's Wi-Fi link, not the swarm — move to 5 GHz or closer to the router. A thin cache means the swarm is behind: pause on the phone for a few seconds and let the window catch up. Before blaming either, check that the window follows the phone: `torrential` anchors its read-ahead on the phone's own read position when that is ahead of any quieter connection, and sizes it from playback speed, so the phone is never outside its own prefetch. A phone that stutters from the first second is waiting for a cushion it was never given — the page now asks for six seconds before starting. |
| Switchback resumed at the wrong place | The offset comes from the phone's own clock when it reported one, otherwise from an ffprobe duration mapped onto the byte playhead — a linear estimate on variable-bitrate files. Without `ffprobe` the desktop starts from the beginning. |
| The phone started at 0:00 instead of where I was | Mirroring needs the duration probe (`ffprobe`, ships with ffmpeg) to translate bytes into a timestamp, and a live-remux stream cannot seek at all. MP4/WebM on a machine with ffmpeg seek to the played position. |
| Player line says "closed straight away" | The player exited in under 2.5 s, so it never really played — typically `iina-cli` handing off to an IINA instance that was already running. The stream is still up: press `l` to mirror, or `q` to stop. |
| Custom player ignored the resume position | Offsets are only passed to mpv (`--start`), VLC (`--start-time`) and IINA (`--mpv-start`); a custom binary or the OS opener gets none, and the player line stays silent about resuming. |
| `⚠ no data for 25s` under the QR | The phone stopped pulling bytes — the page is idle, wedged, or the phone left the Wi-Fi. Tap **Reload stream** on the phone, or reload the page; the desktop side needs no action. |
| Firewall dialog the first time | Allow Node/your terminal on **private** networks. macOS and Windows prompt once per install; public networks are refused on purpose. |
| Sharing stopped by itself | `l` toggles it, and teardown (q, ctrl+c, player exit) revokes the token. Pressing `l` to stop sharing also re-opens the desktop player at the same endpoint. |
| `○ waiting` never becomes `● phone connected` | The page is not being fetched. Test the same address with any other port/tool to prove the phone↔computer path, then work through the permission and isolation steps above. |

## Still stuck?

Reproduce with a log and open an issue:

```bash
torrential --doctor
torrential --debug "the show"      # then reproduce
```

The log lives at `<cache dir>/torrential.log` — `~/.cache/torrential` on
Linux/macOS (or `$XDG_CACHE_HOME/torrential`), `%LOCALAPPDATA%\torrential\cache`
on Windows.
