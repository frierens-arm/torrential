import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyClockSnapshot,
  buildCandidateStats,
  canCycleQualityBeforePlayback,
  DIRECT_PLAYBACK_GRACE_SECS,
  directClockLabel,
  planCandidatePlayback,
  planStreamRetry,
  proxySubtitles,
  torrentFailureLooksDead
} from '../src/utils/direct.js'
import {
  buildPlayerLaunch,
  buildDirectPlayerLaunch,
  redactUrlArgs,
  resolveDirectLaunchChain
} from '../src/utils/players.js'
import { StreamRelay } from '../src/streams/relay.js'
import type { StreamCandidate, StreamResolveInput } from '../src/streams/types.js'
import type { InstalledPlayer } from '../src/utils/players.js'
import type { SearchResult } from '../src/types.js'
import {
  enabledStreamSourceIds,
  groupStreamCandidates,
  sourceAppliesToInput,
  streamCandidateRow,
  streamInputForCard,
  torrentsForAnimeEpisode
} from '../src/ui/results.js'
import {
  cardDigitCursor,
  cardFlatIndex,
  cycleCardStream,
  defaultCardLane,
  fallbackOfferFor,
  jumpCardLane,
  laneMemoryKey,
  moveCardCursor,
  navReducer,
  currentRoute,
  normalizeCardCursor,
  type CardCounts,
  type CardCursor,
  type SourceCardContext
} from '../src/ui/navigation.js'

const mpv: InstalledPlayer = { name: 'mpv', command: '/usr/bin/mpv', how: 'PATH' }
const iina: InstalledPlayer = {
  name: 'iina',
  command: '/Applications/IINA.app/Contents/MacOS/iina-cli',
  how: 'standard-location'
}
const vlc: InstalledPlayer = { name: 'vlc', command: '/usr/bin/vlc', how: 'PATH' }
const custom: InstalledPlayer = { name: 'mpv', command: '/opt/bin/myplayer', how: 'custom' }

const counts: CardCounts = { torrents: 2, streams: 3 }

const candidate = (over: Partial<StreamCandidate> = {}): StreamCandidate => ({
  sourceId: 'vidsrc',
  label: 'vidsrc 1080p',
  url: 'https://cdn.example/master.m3u8?token=secret',
  headers: { referer: 'https://embed.example/' },
  quality: '1080p',
  language: 'en',
  subtitles: [{ url: 'https://subs.example/en.vtt', label: 'English', default: true }],
  ...over
})

const meta = {
  title: 'Oppenheimer',
  mediaTitle: 'Oppenheimer',
  episode: 0,
  audio: 'sub' as const,
  language: 'en'
}

describe('source card grouping and ordering', () => {
  it('groups candidates by source, keeps empty sources visible, and sorts down sources last', () => {
    const health: Record<string, 'ok' | 'down' | 'unknown'> = { hiyori: 'ok', vidsrc: 'down' }
    const input: StreamResolveInput = {
      id: { kind: 'movie', imdb: 'tt15398776', title: 'Oppenheimer' }
    }
    const groups = groupStreamCandidates(
      [
        candidate({ sourceId: 'vidsrc', label: 'vidsrc 1080p' }),
        candidate({ sourceId: 'vidsrc', label: 'vidsrc 720p', quality: '720p' }),
        candidate({ sourceId: 'twoembed', label: '2embed 1080p' })
      ],
      {
        sources: ['hiyori', 'vidsrc', 'twoembed'],
        statusOf: id => health[id] ?? 'unknown',
        input
      }
    )
    assert.deepEqual(groups.map(g => g.sourceId), ['hiyori', 'twoembed', 'vidsrc'])
    assert.equal(groups[2]?.down, true)
    assert.equal(groups[2]?.status, 'down')
    assert.equal(groups[0]?.applicable, false)
    assert.equal(groups[1]?.applicable, true)
    // flat stream indices follow display order (down source last)
    assert.deepEqual(
      groups.flatMap(g => g.candidates.map(c => [c.candidate.label, c.index])),
      [
        ['2embed 1080p', 0],
        ['vidsrc 1080p', 1],
        ['vidsrc 720p', 2]
      ]
    )
  })

  it('asks only applicable sources, skips down ones, and stops at the first without fallback', () => {
    const input: StreamResolveInput = {
      id: { kind: 'anime', anilistId: 154587, title: 'Frieren' },
      episode: 1,
      audio: 'sub'
    }
    assert.equal(sourceAppliesToInput('hiyori', input), true)
    assert.equal(sourceAppliesToInput('vidsrc', input), false)
    const all = enabledStreamSourceIds({
      sources: ['vidsrc', 'hiyori', 'anicli'],
      input,
      allowFallback: true,
      isDown: id => id === 'anicli'
    })
    assert.deepEqual(all, ['hiyori'])
    const movie: StreamResolveInput = {
      id: { kind: 'movie', imdb: 'tt15398776', title: 'Oppenheimer' }
    }
    assert.deepEqual(
      enabledStreamSourceIds({
        sources: ['hiyori', 'vidsrc', 'twoembed'],
        input: movie,
        allowFallback: false,
        isDown: () => false
      }),
      ['vidsrc']
    )
    assert.deepEqual(
      enabledStreamSourceIds({ sources: ['vidsrc'], input: null, allowFallback: true, isDown: () => false }),
      []
    )
  })

  it('builds resolve inputs per card kind (movie, episode, anime, pack)', () => {
    const id = { kind: 'movie' as const, imdb: 'tt15398776', title: 'Oppenheimer' }
    const movie: SourceCardContext = { kind: 'movie', resultId: 'm1', title: 'Oppenheimer' }
    assert.deepEqual(streamInputForCard(movie, id), { id })
    assert.equal(streamInputForCard(movie, null), null)
    const episode: SourceCardContext = {
      kind: 'episode',
      seriesKey: 'breakingbad',
      ref: { kind: 'season', season: 2 },
      episode: 5,
      title: 'Breaking Bad'
    }
    assert.deepEqual(streamInputForCard(episode, { ...id, kind: 'series' }), {
      id: { ...id, kind: 'series' },
      season: 2,
      episode: 5
    })
    const anime: SourceCardContext = {
      kind: 'anime',
      anilistId: 154587,
      malId: 52991,
      title: 'Frieren',
      episode: 3,
      audio: 'dub'
    }
    assert.deepEqual(streamInputForCard(anime, null), {
      id: { kind: 'anime', anilistId: 154587, malId: 52991, title: 'Frieren' },
      episode: 3,
      audio: 'dub'
    })
    const pack: SourceCardContext = {
      kind: 'pack',
      seriesKey: 'breakingbad',
      ref: { kind: 'complete' },
      title: 'Breaking Bad'
    }
    assert.equal(streamInputForCard(pack, id), null)
  })

  it('finds torrent rows for an anime episode from the same search results', () => {
    const row = (over: Partial<SearchResult>): SearchResult => ({
      id: 't',
      provider: 'nyaa',
      title: 'Frieren S01E01 1080p',
      seeders: 10,
      leechers: 0,
      sizeBytes: 1,
      quality: {},
      ...over
    })
    const results: SearchResult[] = [
      row({ id: 'a', show: 'Frieren', scope: { kind: 'episode', season: 1, episode: 1 }, seeders: 5 }),
      row({ id: 'b', show: 'Frieren: Beyond Journey’s End', scope: { kind: 'episode', season: 1, episode: 1 }, seeders: 40 }),
      row({ id: 'c', show: 'Frieren', scope: { kind: 'episode', season: 1, episode: 2 }, seeders: 90 }),
      row({ id: 'd', show: 'Other Show', scope: { kind: 'episode', season: 1, episode: 1 }, seeders: 90 }),
      row({ id: 'e', anime: true, show: 'Frieren', seeders: 999 })
    ]
    const found = torrentsForAnimeEpisode(results, { title: 'Frieren', episode: 1 })
    assert.deepEqual(found.map(r => r.id), ['b', 'a'])
  })
})

describe('source card cursor and keys', () => {
  it('moves up/down across both sections and clamps at the edges', () => {
    let cursor: CardCursor = { lane: 'torrent', torrentIndex: 0, streamIndex: 2 }
    cursor = moveCardCursor(cursor, -1, counts)
    assert.deepEqual(cursor, { lane: 'torrent', torrentIndex: 0, streamIndex: 2 })
    cursor = moveCardCursor(cursor, 1, counts)
    assert.deepEqual(cursor, { lane: 'torrent', torrentIndex: 1, streamIndex: 2 })
    cursor = moveCardCursor(cursor, 1, counts)
    assert.deepEqual(cursor, { lane: 'stream', torrentIndex: 1, streamIndex: 0 })
    cursor = moveCardCursor(cursor, 1, counts)
    assert.equal(cardFlatIndex(cursor, counts), 3)
    cursor = moveCardCursor(cursor, 9, counts)
    assert.deepEqual(cursor, { lane: 'stream', torrentIndex: 1, streamIndex: 2 })
  })

  it('t and s jump to the lane (first row when empty), digits pick a stream', () => {
    const start: CardCursor = { lane: 'torrent', torrentIndex: 1, streamIndex: 2 }
    // t / s switch lane and land on the remembered row of that lane
    assert.deepEqual(jumpCardLane(start, 'stream', counts), {
      lane: 'stream',
      torrentIndex: 1,
      streamIndex: 2
    })
    assert.deepEqual(
      jumpCardLane({ lane: 'torrent', torrentIndex: 1, streamIndex: 0 }, 'stream', counts),
      { lane: 'stream', torrentIndex: 1, streamIndex: 0 }
    )
    assert.deepEqual(
      jumpCardLane({ lane: 'torrent', torrentIndex: 0, streamIndex: 0 }, 'stream', {
        torrents: 2,
        streams: 0
      }),
      { lane: 'torrent', torrentIndex: 0, streamIndex: 0 }
    )
    assert.deepEqual(cardDigitCursor(start, 2, counts), {
      lane: 'stream',
      torrentIndex: 1,
      streamIndex: 1
    })
    assert.equal(cardDigitCursor(start, 4, counts), null)
    // no streams: digits do nothing, lane falls back to torrents
    const torrentOnly = normalizeCardCursor({ lane: 'stream', torrentIndex: 0, streamIndex: 0 }, { torrents: 2, streams: 0 })
    assert.deepEqual(torrentOnly, { lane: 'torrent', torrentIndex: 0, streamIndex: 0 })
    assert.equal(cardDigitCursor(torrentOnly, 1, { torrents: 2, streams: 0 }), null)
  })

  it('q cycles stream candidates and wraps', () => {
    const c: CardCursor = { lane: 'stream', torrentIndex: 0, streamIndex: 2 }
    assert.equal(cycleCardStream(c, counts).streamIndex, 0)
    assert.equal(cycleCardStream({ ...c, streamIndex: 0 }, counts).streamIndex, 1)
  })

  it('prefer decides the default lane, then session memory, then torrents', () => {
    assert.equal(defaultCardLane({ prefer: 'stream', hasTorrents: true, streamsAvailable: true }), 'stream')
    assert.equal(defaultCardLane({ prefer: 'torrent', hasTorrents: true, streamsAvailable: true }), 'torrent')
    assert.equal(defaultCardLane({ prefer: 'torrent', hasTorrents: false, streamsAvailable: true }), 'stream')
    assert.equal(defaultCardLane({ prefer: 'stream', hasTorrents: true, streamsAvailable: false }), 'torrent')
    assert.equal(defaultCardLane({ prefer: 'auto', hasTorrents: true, streamsAvailable: true }), 'torrent')
    assert.equal(
      defaultCardLane({ prefer: 'auto', remembered: 'stream', hasTorrents: true, streamsAvailable: true }),
      'stream'
    )
    assert.equal(
      defaultCardLane({ prefer: 'auto', remembered: 'stream', hasTorrents: true, streamsAvailable: false }),
      'torrent'
    )
    assert.equal(defaultCardLane({ prefer: 'auto', hasTorrents: false, streamsAvailable: true }), 'stream')
    const movie: SourceCardContext = { kind: 'movie', resultId: 'm1', title: 'Oppenheimer' }
    const ep1: SourceCardContext = {
      kind: 'episode',
      seriesKey: 'breakingbad',
      ref: { kind: 'season', season: 1 },
      episode: 1,
      title: 'Breaking Bad'
    }
    const ep2: SourceCardContext = { ...ep1, episode: 2 } as SourceCardContext
    assert.equal(laneMemoryKey(movie), 'movie:m1')
    assert.equal(laneMemoryKey(ep1), 'series:breakingbad')
    assert.equal(laneMemoryKey(ep2), laneMemoryKey(ep1))
  })

  it('offers the other lane in place with the right hint and key', () => {
    const ep: SourceCardContext = {
      kind: 'episode',
      seriesKey: 'breakingbad',
      ref: { kind: 'season', season: 1 },
      episode: 1,
      title: 'Breaking Bad'
    }
    const movie: SourceCardContext = { kind: 'movie', resultId: 'm1', title: 'Oppenheimer' }
    const pack: SourceCardContext = {
      kind: 'pack',
      seriesKey: 'breakingbad',
      ref: { kind: 'complete' },
      title: 'Breaking Bad'
    }
    const deadTorrent = fallbackOfferFor({ failed: 'torrent', card: ep, otherAvailable: true })
    assert.deepEqual(deadTorrent, {
      failed: 'torrent',
      lane: 'stream',
      key: 's',
      hint: 'press s to try a stream for this episode'
    })
    const deadStream = fallbackOfferFor({ failed: 'stream', card: movie, otherAvailable: true })
    assert.deepEqual(deadStream, {
      failed: 'stream',
      lane: 'torrent',
      key: 't',
      hint: 'press t to try a torrent for this movie'
    })
    assert.equal(fallbackOfferFor({ failed: 'torrent', card: ep, otherAvailable: false }), null)
    assert.equal(fallbackOfferFor({ failed: 'torrent', card: pack, otherAvailable: true }), null)
    assert.equal(fallbackOfferFor({ failed: 'torrent', card: undefined, otherAvailable: true }), null)
  })

  it('keeps the source card cursor in the nav reducer and clears autoPlay on user input', () => {
    let nav = navReducer(
      { stack: [{ kind: 'search' }], audio: 'sub' },
      {
        type: 'push',
        route: {
          kind: 'sourcecard',
          ctx: { kind: 'movie', resultId: 'm1', title: 'Oppenheimer' },
          lane: 'stream',
          torrentIndex: 0,
          streamIndex: 0,
          autoPlay: 'stream'
        }
      }
    )
    nav = navReducer(nav, {
      type: 'cardCursor',
      cursor: { lane: 'stream', torrentIndex: 0, streamIndex: 1 }
    })
    const top = currentRoute(nav)
    assert.equal(top.kind, 'sourcecard')
    assert.equal(top.kind === 'sourcecard' ? top.streamIndex : -1, 1)
    assert.equal(top.kind === 'sourcecard' ? (top.autoPlay ?? null) : 'x', null)
    nav = navReducer(nav, { type: 'cardNote', text: 'resolving magnets' })
    const noted = currentRoute(nav)
    assert.equal(noted.kind === 'sourcecard' ? noted.note : null, 'resolving magnets')
  })
})

describe('stream candidate rows', () => {
  it('builds an anime row with identity, episode, audio and skip times', () => {
    const ctx: SourceCardContext = {
      kind: 'anime',
      anilistId: 154587,
      malId: 52991,
      title: 'Frieren',
      episode: 4,
      audio: 'sub',
      episodeTitle: 'The Mage Killer',
      episodeDurationSecs: 1440,
      animeProvider: 'hiyori'
    }
    const row = streamCandidateRow(
      ctx,
      candidate({ sourceId: 'hiyori', url: 'https://cdn.example/hls/4.m3u8', intro: { start: 0, end: 85 } })
    )
    assert.equal(row.anime, true)
    assert.equal(row.anilistId, 154587)
    assert.equal(row.malId, 52991)
    assert.equal(row.episodeNumber, 4)
    assert.equal(row.audio, 'sub')
    assert.equal(row.animeProvider, 'hiyori')
    assert.equal(row.episodeTitle, 'The Mage Killer')
    assert.equal(row.episodeDurationSecs, 1440)
    assert.equal(row.referer, 'https://embed.example/')
    assert.deepEqual(row.intro, { start: 0, end: 85 })
    assert.equal(row.subtitles?.length, 1)
    // The resolved URL lives on the in-memory row only; it is never a state key.
    assert.equal(row.streamUrl, 'https://cdn.example/hls/4.m3u8')
  })

  it('builds a movie row and an episode row', () => {
    const movie = streamCandidateRow(
      { kind: 'movie', resultId: 'm1', title: 'Oppenheimer' },
      candidate()
    )
    assert.equal(movie.media?.kind, 'movie')
    assert.equal(movie.episodeNumber, undefined)
    const ep = streamCandidateRow(
      {
        kind: 'episode',
        seriesKey: 'breakingbad',
        ref: { kind: 'season', season: 2 },
        episode: 5,
        title: 'Breaking Bad'
      },
      candidate()
    )
    assert.equal(ep.show, 'Breaking Bad')
    assert.equal(ep.episodeNumber, 5)
    assert.equal(ep.scope?.kind, 'episode')
    assert.equal(ep.scope?.season, 2)
    assert.equal(ep.scopeLabel, 'S02E05')
  })
})

describe('relay wiring', () => {
  it('routes the player URL and subtitle tracks through the relay and keeps headers on the session', async () => {
    const relay = new StreamRelay()
    const port = await relay.listen(0)
    try {
      const cand = candidate({
        subtitles: [
          { url: 'https://subs.example/en.vtt', label: 'English', default: true },
          { url: 'https://subs.example/fr.vtt', label: 'French' }
        ]
      })
      const session = relay.createSession({ url: cand.url, headers: cand.headers })
      assert.ok(session)
      const plan = planCandidatePlayback(cand, meta, session)
      assert.equal(plan.relayed, true)
      assert.ok(plan.spec.url.startsWith(`http://127.0.0.1:${port}/`))
      assert.notEqual(plan.spec.url, cand.url)
      assert.equal(plan.spec.referer, undefined)
      assert.equal(plan.subtitles.length, 2)
      for (const sub of plan.subtitles) {
        assert.ok(sub.url.startsWith(`http://127.0.0.1:${port}/`))
      }
      assert.equal(plan.defaultSubtitle?.label, 'English')
      assert.equal(plan.spec.subtitleUrl, plan.defaultSubtitle?.url)
      assert.equal(plan.spec.url, session.url)
    } finally {
      await relay.close()
    }
  })

  it('passes the candidate URL straight through with its referer when the relay is off', () => {
    const cand = candidate()
    const plan = planCandidatePlayback(cand, meta, null)
    assert.equal(plan.relayed, false)
    assert.equal(plan.spec.url, cand.url)
    assert.equal(plan.spec.referer, 'https://embed.example/')
    assert.equal(plan.spec.subtitleUrl, 'https://subs.example/en.vtt')
    assert.equal(plan.defaultSubtitle?.url, 'https://subs.example/en.vtt')
  })

  it('drops subtitle URLs the relay refuses and never mutates the input', () => {
    const subs = [
      { url: 'https://subs.example/a.vtt', label: 'A' },
      { url: 'https://subs.example/b.vtt', label: 'B', default: true }
    ]
    const proxied = proxySubtitles(subs, url => (url.endsWith('b.vtt') ? null : `http://127.0.0.1:9/${url.length}`))
    assert.deepEqual(proxied.map(s => s.label), ['A'])
    assert.equal(subs[0]?.url, 'https://subs.example/a.vtt')
  })

  it('builds candidate stats with the candidate subtitle tracks and metadata duration', () => {
    const cand = candidate({ language: 'sub' })
    const stats = buildCandidateStats(cand, {
      ...meta,
      title: 'Frieren',
      mediaTitle: 'Frieren S01E04',
      episode: 4,
      audio: 'dub',
      episodeTitle: 'The Mage Killer',
      anilistId: 154587,
      durationSecs: 1440
    })
    assert.equal(stats.backend, 'api')
    assert.equal(stats.phase, 'streaming')
    assert.equal(stats.durationSecs, 1440)
    assert.equal(stats.positionSecs, null)
    assert.equal(stats.progress, 0)
    assert.equal(stats.peers, 0)
    assert.equal(stats.direct?.provider, 'vidsrc')
    assert.equal(stats.direct?.title, 'Frieren')
    assert.equal(stats.direct?.episode, 4)
    assert.equal(stats.direct?.audio, 'dub')
    assert.equal(stats.direct?.episodeTitle, 'The Mage Killer')
    assert.equal(stats.direct?.referer, 'https://embed.example/')
    assert.equal(stats.direct?.subtitles.length, 1)
  })

  it('keeps the player argv free of resolved URLs in the debug log', () => {
    const args = [
      '--force-media-title=Oppenheimer',
      'https://cdn.example/master.m3u8?token=abc',
      '--sub-file=http://127.0.0.1:7777/s/xyz/en.vtt'
    ]
    const safe = redactUrlArgs(args)
    assert.deepEqual(safe, [
      '--force-media-title=Oppenheimer',
      '<url>',
      '--sub-file=<url>'
    ])
    assert.ok(safe.every(arg => !arg.includes('cdn.example') && !arg.includes('127.0.0.1')))
    // the raw argv is not mutated
    assert.equal(args[1], 'https://cdn.example/master.m3u8?token=abc')
  })
})

describe('playback clock wiring', () => {
  it('feeds time-pos and duration into StreamStats without touching other fields', () => {
    const base = buildCandidateStats(candidate(), meta)
    const withPos = applyClockSnapshot(base, { positionSecs: 125.5, durationSecs: null })
    assert.equal(withPos.positionSecs, 125.5)
    assert.equal(withPos.durationSecs, null)
    const withBoth = applyClockSnapshot(withPos, { positionSecs: null, durationSecs: 7200 })
    assert.equal(withBoth.positionSecs, 125.5)
    assert.equal(withBoth.durationSecs, 7200)
    assert.equal(withBoth.progress, 0)
    assert.equal(applyClockSnapshot(withBoth, { positionSecs: 125.5, durationSecs: 7200 }), withBoth)
    assert.equal(applyClockSnapshot(withBoth, { positionSecs: -3, durationSecs: 0 }), withBoth)
    assert.equal(applyClockSnapshot(withBoth, { positionSecs: Number.NaN, durationSecs: -1 }), withBoth)
  })

  it('shows position/duration with a clock and elapsed only without one — never a percentage', () => {
    assert.equal(
      directClockLabel({ positionSecs: 65, durationSecs: 1440, elapsedSecs: 70 }),
      'at 1:05 / 24:00'
    )
    assert.equal(directClockLabel({ positionSecs: 65, durationSecs: null, elapsedSecs: 70 }), 'at 1:05')
    const elapsedOnly = directClockLabel({ positionSecs: null, durationSecs: 1440, elapsedSecs: 12 })
    assert.equal(elapsedOnly, 'elapsed 0:12')
    assert.ok(!elapsedOnly?.includes('%'))
    assert.equal(directClockLabel({ positionSecs: null, durationSecs: null, elapsedSecs: null }), null)
  })

  it('allows q quality cycling only before playback starts', () => {
    const ok = {
      candidateCount: 3,
      phase: 'streaming' as const,
      positionSecs: null,
      elapsedSecs: 1
    }
    assert.equal(canCycleQualityBeforePlayback(ok), true)
    assert.equal(canCycleQualityBeforePlayback({ ...ok, candidateCount: 1 }), false)
    assert.equal(canCycleQualityBeforePlayback({ ...ok, positionSecs: 0.5 }), false)
    assert.equal(canCycleQualityBeforePlayback({ ...ok, elapsedSecs: DIRECT_PLAYBACK_GRACE_SECS }), false)
    assert.equal(canCycleQualityBeforePlayback({ ...ok, phase: 'error' }), false)
    assert.equal(canCycleQualityBeforePlayback({ ...ok, elapsedSecs: null }), true)
  })

  it('adds the mpv/IINA IPC socket option only for mpv and IINA', () => {
    const socket = '/tmp/torrential-mpv-1.sock'
    const spec = { url: 'http://127.0.0.1:7000/s/abc/master.m3u8', title: 'Oppenheimer' }
    const mpvDirect = buildDirectPlayerLaunch(mpv, spec, [], 90, socket)
    assert.ok(mpvDirect.args.includes(`--input-ipc-server=${socket}`))
    assert.ok(mpvDirect.args.includes('--start=90'))
    assert.equal(mpvDirect.ipcSocketPath, socket)
    const iinaDirect = buildDirectPlayerLaunch(iina, spec, [], null, socket)
    assert.ok(iinaDirect.args.includes(`--mpv-input-ipc-server=${socket}`))
    assert.equal(iinaDirect.ipcSocketPath, socket)
    assert.equal(buildDirectPlayerLaunch(vlc, spec, [], null, socket).ipcSocketPath, null)
    assert.equal(buildDirectPlayerLaunch(custom, spec, [], null, socket).ipcSocketPath, null)
    // torrent launches accept the same trailing parameter without IPC unless given
    assert.equal(buildPlayerLaunch(mpv, 'http://127.0.0.1:8000/x.mkv', []).ipcSocketPath, null)
    assert.ok(
      buildPlayerLaunch(mpv, 'http://127.0.0.1:8000/x.mkv', [], null, socket).args.includes(
        `--input-ipc-server=${socket}`
      )
    )
    // no socket requested (mpv_ipc off) → no IPC flag at all
    const off = buildDirectPlayerLaunch(mpv, spec, [], null, null)
    assert.ok(!off.args.some(arg => arg.includes('input-ipc-server')))
  })

  it('resolveDirectLaunchChain threads the IPC socket through the chain', () => {
    const socket = '/tmp/torrential-mpv-2.sock'
    const { chain } = resolveDirectLaunchChain(
      '/usr/bin/mpv',
      [],
      { url: 'http://127.0.0.1:7000/s/a/master.m3u8', title: 'Oppenheimer', referer: 'https://embed.example/' },
      [],
      null,
      socket
    )
    // Configured path may not exist in CI; when it does, the option is present.
    if (chain.length > 0) {
      assert.ok(chain[0]?.args.includes(`--input-ipc-server=${socket}`))
      assert.equal(chain[0]?.ipcSocketPath, socket)
      assert.ok(chain[0]?.args.includes('--referrer=https://embed.example/'))
    }
  })
})

describe('stream fallback retry and dead-torrent detection', () => {
  it('retries the next candidate once only when stream_fallback is on', () => {
    assert.equal(planStreamRetry({ fallbackEnabled: true, retriesUsed: 0, index: 0, total: 3 }), 1)
    assert.equal(planStreamRetry({ fallbackEnabled: true, retriesUsed: 1, index: 1, total: 3 }), null)
    assert.equal(planStreamRetry({ fallbackEnabled: false, retriesUsed: 0, index: 0, total: 3 }), null)
    assert.equal(planStreamRetry({ fallbackEnabled: true, retriesUsed: 0, index: 2, total: 3 }), null)
    assert.equal(planStreamRetry({ fallbackEnabled: true, retriesUsed: 0, index: -1, total: 3 }), null)
  })

  it('detects a dead torrent from metadata timeout and swarm errors', () => {
    const base = { phase: 'error' as const, error: '', peers: 0 }
    assert.equal(torrentFailureLooksDead({ ...base, error: 'no metadata after 45s — swarm looks dead' }), true)
    assert.equal(torrentFailureLooksDead({ ...base, error: 'timed out waiting for metadata', peers: 3 }), true)
    assert.equal(torrentFailureLooksDead({ ...base, error: 'something went wrong', peers: 0 }), true)
    assert.equal(torrentFailureLooksDead({ ...base, error: 'something went wrong', peers: 4 }), false)
    assert.equal(torrentFailureLooksDead({ ...base, phase: 'streaming', error: 'x' }), false)
    assert.equal(torrentFailureLooksDead(null), false)
  })
})
