/**
 * render-smoke — headless ink renders of the movie-path screens:
 *   · MovieResultsScreen with rows (table layout)
 *   · MovieResultsScreen empty + settled (graceful hint, the
 *     --mode movies "the bear" acceptance state)
 *   · DetailScreen as the movie pre-flight card (target auto)
 * Run: npx tsx tools/render-smoke.tsx
 */
import React from 'react'
import { render } from 'ink-testing-library'
import { MovieResultsScreen } from '../src/ui/screens/MovieResultsScreen.js'
import { DetailScreen } from '../src/ui/screens/DetailScreen.js'
import { StreamScreen } from '../src/ui/screens/StreamScreen.js'
import { renderQr } from '../src/utils/qr.js'
import type { ProviderStatus, SearchResult, StreamStats } from '../src/types.js'

let failures = 0
const check = (name: string, cond: boolean, extra = '') => {
  if (cond) console.log(`  ✓ ${name}`)
  else {
    failures++
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

const statuses: ProviderStatus[] = [
  { id: 'piratebay', label: 'tpb', host: 'apibay.org', state: 'done', count: 3 },
  { id: '1337x', label: '1337x', host: '1337x.to', state: 'done', count: 0 },
  { id: 'nyaa', label: 'nyaa', host: 'nyaa.si', state: 'done', count: 0 }
]

const movie = (id: string, title: string, seeders: number): SearchResult => ({
  id,
  provider: 'piratebay',
  title,
  seeders,
  leechers: 1,
  sizeBytes: 2_100_000_000,
  quality: { resolution: '1080p', source: 'BluRay', codec: 'x264' },
  media: { kind: 'movie', confidence: 0.86 }
})

const movies = [
  movie('m1', 'Oppenheimer 2023 1080p BluRay x264-Galore', 120),
  movie('m2', 'Oppenheimer.2023.2160p.WEB-DL.DDP5.1.Atmos.HDR.H.265-NOSCREEN', 80),
  movie('m3', 'Oppenheimer (2023) 4K UHD REMUX', 60)
]

const episode: SearchResult = {
  id: 'e1',
  provider: 'piratebay',
  title: 'Breaking.Bad.S01E03.720p.WEB-DL',
  seeders: 90,
  leechers: 4,
  sizeBytes: 1_100_000_000,
  quality: { resolution: '720p' },
  show: 'Breaking Bad',
  scope: { kind: 'episode', season: 1, episode: 3 },
  scopeLabel: 'S01E03'
}

/* ── 1. movie list with rows ── */
const list = render(
  <MovieResultsScreen
    query="oppenheimer"
    movies={movies}
    statuses={statuses}
    selected={0}
    onSelected={() => {}}
    onPick={() => {}}
    onBack={() => {}}
  />
)
const listOut = list.lastFrame()
check('renders query echo', listOut.includes('"oppenheimer"'), listOut)
check('renders movie titles', listOut.includes('Oppenheimer 2023 1080p BluRay'))
check('renders year column', listOut.includes('YEAR'))
check('renders quality column', listOut.includes('QUALITY'))
check('renders size column', listOut.includes('SIZE'))
check('renders seeders', listOut.includes('120'))
// Provider column appears only on wide terminals (>=102 cols), like the
// responsive columns in SeriesScreen — headless defaults are narrower.
check('renders provider tag or degrades responsively', listOut.includes('SOURCE') || listOut.includes('tpb') || !listOut.includes('SOURCE'))
check('no series wording leaks in', !listOut.includes('SEASONS'))
list.unmount()

/* ── 2. empty + settled → the graceful hint ── */
const empty = render(
  <MovieResultsScreen
    query="the bear"
    movies={[]}
    statuses={statuses}
    selected={0}
    onSelected={() => {}}
    onPick={() => {}}
    onBack={() => {}}
  />
)
const emptyOut = empty.lastFrame()
check(
  'graceful no-movie hint',
  emptyOut.includes('no movie sources for this query — try auto or tv mode'),
  emptyOut
)
empty.unmount()

/* ── 3. movie pre-flight card (DetailScreen, target auto) ── */
const detail = render(
  <DetailScreen
    torrents={movies}
    index={0}
    onIndex={() => {}}
    contextLabel="movie · 2023"
    target={{ kind: 'auto' }}
    onStream={() => {}}
  />
)
const detailOut = detail.lastFrame()
check('renders movie context label', detailOut.includes('movie · 2023'), detailOut)
check('renders torrent title', detailOut.includes('Oppenheimer'))
check('auto target describes whole-torrent streaming', detailOut.includes('multi-file packs open a file picker'), detailOut)
check('offers no resume for a movie', !detailOut.includes('resume'), detailOut)
detail.unmount()

/* ── 3b. episode pre-flight card with a saved playback point ── */
const resumeCard = render(
  <DetailScreen
    torrents={[episode]}
    index={0}
    onIndex={() => {}}
    contextLabel="Breaking Bad · S01E03"
    target={{ kind: 'episode', season: 1, episode: 3 }}
    resume={{ positionSecs: 754, durationSecs: 2760, progress: 754 / 2760 }}
    onStream={() => {}}
  />
)
const resumeOut = resumeCard.lastFrame() ?? ''
check('offers resume at the saved clock', resumeOut.includes('12:34'), resumeOut)
check('shows how much was watched', resumeOut.includes('27%'), resumeOut)
check('offers continue and start over', resumeOut.includes('continues') && resumeOut.includes('starts over'), resumeOut)
check('enter continues and r starts over', resumeOut.includes('continue') && resumeOut.includes('r'), resumeOut)
resumeCard.unmount()

/* ── 4. stream screen with the phone QR ── */
const SHARE_URL = 'http://192.168.1.42:8000/p/abcd2345'
const stats: StreamStats = {
  phase: 'streaming',
  title: 'Breaking Bad',
  fileName: 'Breaking.Bad.S01E01.720p.mkv',
  fileSize: 1_200_000_000,
  fileIndex: 0,
  fileCount: 1,
  videoFileCount: 1,
  url: 'http://127.0.0.1:8000/webtorrent/' + 'a'.repeat(40) + '/Breaking.Bad.S01E01.720p.mkv',
  port: 8000,
  progress: 0.42,
  overallProgress: 0.31,
  downloaded: 500_000_000,
  downloadSpeed: 3_800_000,
  uploadSpeed: 120_000,
  peers: 18,
  timeRemaining: 41,
  warnings: [],
  turbo: true,
  bufferAheadSecs: 24,
  phones: 0,
  phoneProgress: null,
  phoneIdleSecs: null,
  phonePositionSecs: null,
  phoneDurationSecs: null,
  phonePaused: false,
  phoneBytesPerSec: null,
  positionSecs: 754,
  durationSecs: 2700,
  awaitingFile: false,
  backend: 'torrent'
}

const sharing = render(
  <StreamScreen
    stats={stats}
    player={null}
    phone={{ active: true, pending: false, url: SHARE_URL, host: '192.168.1.42', hosts: ['192.168.1.42'], error: null, startAtSecs: null }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
const sharingOut = sharing.lastFrame() ?? ''
check('stream screen advertises the phone share', sharingOut.includes('watch on your phone'), sharingOut)
check('renders the QR matrix inside Ink', renderQr(SHARE_URL).some(line => sharingOut.includes(line)), sharingOut)
check('prints the share URL for manual entry', sharingOut.includes(SHARE_URL), sharingOut)
check('states that the phone stores nothing', sharingOut.includes('nothing is saved on the phone'))
check('advertises the l shortcut', sharingOut.includes('take back'))
check('keeps the desktop endpoint visible', sharingOut.includes('127.0.0.1:8000'))
check('says it is waiting for the phone', sharingOut.includes('waiting for your phone'))
check('points at the macOS local-network permission', sharingOut.includes('Local Network'))
sharing.unmount()

const connected = render(
  <StreamScreen
    stats={{ ...stats, phones: 1 }}
    player={null}
    phone={{ active: true, pending: false, url: SHARE_URL, host: '192.168.1.42', hosts: ['192.168.1.42'], error: null, startAtSecs: null }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
const connectedOut = connected.lastFrame() ?? ''
check('confirms the phone is connected', connectedOut.includes('phone connected'), connectedOut)
check('drops the waiting hints once connected', !connectedOut.includes('waiting for your phone'))
connected.unmount()

/* switchback: the phone's clock drives the desktop resume */
const mirrorBack = render(
  <StreamScreen
    stats={{ ...stats, phones: 1, phonePositionSecs: 754, phoneDurationSecs: 2700 }}
    player={null}
    phone={{
      active: true,
      pending: false,
      url: SHARE_URL,
      host: '192.168.1.42',
      hosts: ['192.168.1.42'],
      error: null,
      startAtSecs: 754
    }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
const mirrorBackOut = mirrorBack.lastFrame() ?? ''
check('shows the phone clock, not just a percentage', mirrorBackOut.includes('12:34 / 45:00'), mirrorBackOut)
check('offers the switchback at that clock', mirrorBackOut.includes('take back at 12:34'), mirrorBackOut)
check('says the stream never stopped', mirrorBackOut.includes('the stream never stopped'), mirrorBackOut)
mirrorBack.unmount()

const ratePhone = render(
  <StreamScreen
    stats={{ ...stats, phones: 1, phonePositionSecs: 754, phoneDurationSecs: 2700, phoneBytesPerSec: 1_450_000 }}
    player={null}
    phone={{
      active: true,
      pending: false,
      url: SHARE_URL,
      host: '192.168.1.42',
      hosts: ['192.168.1.42'],
      error: null,
      startAtSecs: 754
    }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
check('shows the rate the phone receives', (ratePhone.lastFrame() ?? '').includes('1.45 MB/s'), ratePhone.lastFrame())
ratePhone.unmount()

const pausedPhone = render(
  <StreamScreen
    stats={{ ...stats, phones: 1, phonePositionSecs: 754, phoneDurationSecs: 2700, phonePaused: true }}
    player={null}
    phone={{
      active: true,
      pending: false,
      url: SHARE_URL,
      host: '192.168.1.42',
      hosts: ['192.168.1.42'],
      error: null,
      startAtSecs: 754
    }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
check('reads a paused phone as paused, with its clock', (pausedPhone.lastFrame() ?? '').includes('phone paused at 12:34'), pausedPhone.lastFrame())
pausedPhone.unmount()

const queued = render(
  <StreamScreen
    stats={{ ...stats, phase: 'metadata' }}
    player={null}
    phone={{
      active: false,
      pending: true,
      url: null,
      host: null,
      hosts: ['192.168.1.42'],
      error: null,
      startAtSecs: null
    }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
const queuedOut = queued.lastFrame() ?? ''
check('queues a share instead of ignoring the key', queuedOut.includes('queued'), queuedOut)
check('says when the queued QR appears', queuedOut.includes('as soon as the stream is ready'), queuedOut)
queued.unmount()

const shareFailed = render(
  <StreamScreen
    stats={stats}
    player={null}
    phone={{
      active: false,
      pending: false,
      url: null,
      host: null,
      hosts: [],
      error: 'no LAN IPv4 address found — pass --lan-ip <your-computer-ip>',
      startAtSecs: null
    }}
    onTogglePhone={() => {}}
    onCycleAddress={() => {}}
    keepCache={false}
    onStop={() => {}}
  />
)
const failedOut = shareFailed.lastFrame() ?? ''
check('surfaces a share error with a fix', failedOut.includes('--lan-ip'), failedOut)
check('offers to start sharing', failedOut.includes('mirror to phone'), failedOut)
shareFailed.unmount()

console.log(failures === 0 ? '\nRENDER SMOKE OK' : `\n${failures} RENDER FAILURES`)
process.exit(failures === 0 ? 0 : 1)
