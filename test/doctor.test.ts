import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_CONFIG, loadConfig } from '../src/config.js'
import {
  STREAM_PROBE_ANIME_INPUT,
  STREAM_PROBE_MOVIE_INPUT,
  runDoctor
} from '../src/doctor.js'
import type { StreamCandidate, StreamResolveInput, StreamSource } from '../src/streams/types.js'

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-doctor-'))
  const file = path.join(dir, 'config.json')
  const loaded = loadConfig(file)
  const config = {
    ...DEFAULT_CONFIG,
    ...loaded.config,
    cache_directory: path.join(dir, 'cache'),
    keep_directory: path.join(dir, 'keep')
  }
  return { dir, config, loaded }
}

describe('runDoctor', () => {
  it('prints a full report and passes offline', async () => {
    const { config, loaded } = tempConfig()
    const lines: string[] = []
    const result = await runDoctor({
      config,
      loaded,
      skipProviders: true,
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.match(report, /torrential \d/)
    for (const section of [
      'runtime',
      'paths',
      'player',
      'stream server',
      'phone sharing',
      'indexers',
      'next steps'
    ]) {
      assert.ok(report.includes(section), `missing section: ${section}`)
    }
    assert.ok(report.includes('skipped (--doctor --offline)'))
    assert.ok(report.includes('cache directory is writable'))

    const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10)
    if (nodeMajor >= 22) {
      assert.deepEqual(result.failures, [])
      assert.equal(result.ok, true)
      // The closing line reports the result, not this machine: a CI runner has
      // no media player installed, so it prints 'usable, with N warnings'
      // where a dev box prints 'all clear'. Assert whichever the result
      // implies, so the test cannot depend on what happens to be installed.
      if (result.warnings.length === 0) {
        assert.ok(report.includes('all clear'), 'clean machine should report all clear')
      } else {
        assert.match(report, /usable, with \d+ warning/)
        assert.ok(!report.includes('all clear'), 'warnings must not be called all clear')
      }
    }
  })

  it('warns about an unknown configured source', async () => {
    const { config, loaded } = tempConfig()
    const lines: string[] = []
    await runDoctor({
      config: { ...config, providers: [...config.providers, 'notasource'] },
      loaded,
      skipProviders: true,
      print: line => lines.push(line ?? '')
    })
    assert.ok(lines.join('\n').includes('notasource'))
  })

  it('flags an unknown default player', async () => {
    const { config, loaded } = tempConfig()
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, default_player: 'definitely-not-installed' },
      loaded,
      skipProviders: true,
      print: line => lines.push(line ?? '')
    })
    assert.ok(result.warnings.some(w => w.includes('definitely-not-installed')))
  })

  it('skips the stream source probes with --offline', async () => {
    const { config, loaded } = tempConfig()
    const lines: string[] = []
    let called = 0
    const fake: StreamSource = {
      id: 'hiyori',
      label: 'hiyori',
      kind: 'api',
      resolve: async () => {
        called++
        return []
      }
    }
    const result = await runDoctor({
      config,
      loaded,
      skipProviders: true,
      streamSources: [fake],
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.ok(report.includes('stream sources'))
    assert.ok(report.includes('skipped (--doctor --offline)'))
    assert.equal(called, 0)
    assert.equal(result.ok, true)
  })
})

function candidate(sourceId: string): StreamCandidate {
  return { sourceId, label: `${sourceId} 1080p`, url: 'https://example.invalid/a.m3u8' }
}

function fakeSource(
  id: string,
  behaviour: (input: StreamResolveInput, timeoutMs: number) => Promise<StreamCandidate[]>
): StreamSource & { calls: Array<{ input: StreamResolveInput; timeoutMs: number }> } {
  const calls: Array<{ input: StreamResolveInput; timeoutMs: number }> = []
  return {
    id,
    label: id,
    kind: 'api',
    calls,
    resolve: async (input, opts) => {
      calls.push({ input, timeoutMs: opts.timeoutMs })
      return behaviour(input, opts.timeoutMs)
    }
  }
}

describe('runDoctor stream sources', () => {
  it('probes each enabled source once with the matching fixed title', async () => {
    const { config, loaded } = tempConfig()
    const hiyori = fakeSource('hiyori', async () => [candidate('hiyori'), candidate('hiyori')])
    const vidsrc = fakeSource('vidsrc', async () => [candidate('vidsrc')])
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: ['hiyori', 'vidsrc'] },
      loaded,
      streamProbeTimeoutMs: 1234,
      streamSources: [hiyori, vidsrc],
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.equal(hiyori.calls.length, 1)
    assert.equal(vidsrc.calls.length, 1)
    assert.deepEqual(hiyori.calls[0].input, STREAM_PROBE_ANIME_INPUT)
    assert.deepEqual(vidsrc.calls[0].input, STREAM_PROBE_MOVIE_INPUT)
    assert.equal(STREAM_PROBE_ANIME_INPUT.id.anilistId, 154587)
    assert.equal(STREAM_PROBE_MOVIE_INPUT.id.imdb, 'tt0816692')
    assert.equal(hiyori.calls[0].timeoutMs, 1234)
    assert.match(report, /hiyori ok/)
    assert.match(report, /vidsrc ok/)
    assert.deepEqual(result.failures, [])
    assert.equal(result.ok, true)
  })

  it('reports a broken source as a warning without failing the report', async () => {
    const { config, loaded } = tempConfig()
    const hiyori = fakeSource('hiyori', async () => [candidate('hiyori')])
    const vidsrc = fakeSource('vidsrc', async () => [])
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: ['hiyori', 'vidsrc'] },
      loaded,
      streamSources: [hiyori, vidsrc],
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.match(report, /hiyori ok/)
    assert.match(report, /vidsrc broken/)
    assert.equal(result.ok, true)
    assert.deepEqual(result.failures, [])
    assert.ok(result.warnings.some(w => w === 'vidsrc broken'))
  })

  it('treats a throwing source as broken and keeps the other result', async () => {
    const { config, loaded } = tempConfig()
    const hiyori = fakeSource('hiyori', async () => {
      throw new Error('socket hang up')
    })
    const vidsrc = fakeSource('vidsrc', async () => [candidate('vidsrc')])
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: ['hiyori', 'vidsrc'] },
      loaded,
      streamSources: [hiyori, vidsrc],
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.match(report, /hiyori broken/)
    assert.ok(report.includes('socket hang up'))
    assert.match(report, /vidsrc ok/)
    assert.equal(result.ok, true)
  })

  it('fails the report only when every enabled source is broken', async () => {
    const { config, loaded } = tempConfig()
    const hiyori = fakeSource('hiyori', async () => [])
    const vidsrc = fakeSource('vidsrc', async () => [])
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: ['hiyori', 'vidsrc'] },
      loaded,
      streamSources: [hiyori, vidsrc],
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.match(report, /hiyori broken/)
    assert.match(report, /vidsrc broken/)
    assert.equal(result.ok, false)
    assert.ok(result.failures.some(f => f.includes('no stream source is reachable')))
  })

  it('enforces a short hard timeout around a hanging source', async () => {
    const { config, loaded } = tempConfig()
    const hanging = fakeSource('hiyori', () => new Promise<StreamCandidate[]>(() => {}))
    const lines: string[] = []
    const startedAt = Date.now()
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: ['hiyori'] },
      loaded,
      streamProbeTimeoutMs: 25,
      streamSources: [hanging],
      print: line => lines.push(line ?? '')
    })
    assert.ok(Date.now() - startedAt < 500)
    assert.match(lines.join('\n'), /hiyori broken/)
    assert.match(lines.join('\n'), /timed out/)
    assert.equal(result.ok, false)
  })

  it('warns about an unknown stream source and does not probe it', async () => {
    const { config, loaded } = tempConfig()
    const hiyori = fakeSource('hiyori', async () => [candidate('hiyori')])
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: ['hiyori', 'bogus'] },
      loaded,
      streamSources: [hiyori],
      print: line => lines.push(line ?? '')
    })
    const report = lines.join('\n')
    assert.match(report, /unknown stream source "bogus"/)
    assert.match(report, /hiyori ok/)
    assert.ok(result.warnings.some(w => w.includes('unknown stream source "bogus"')))
    assert.equal(result.ok, true)
  })

  it('reports an empty stream_sources list without probing', async () => {
    const { config, loaded } = tempConfig()
    const hiyori = fakeSource('hiyori', async () => [candidate('hiyori')])
    const lines: string[] = []
    const result = await runDoctor({
      config: { ...config, providers: [], stream_sources: [] },
      loaded,
      streamSources: [hiyori],
      print: line => lines.push(line ?? '')
    })
    assert.ok(lines.join('\n').includes('no stream sources enabled'))
    assert.equal(hiyori.calls.length, 0)
    assert.equal(result.ok, true)
  })
})
