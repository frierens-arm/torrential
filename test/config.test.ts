import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_CONFIG,
  PREFER_IDS,
  loadConfig,
  normalizeModeName,
  normalizePreferName,
  saveConfig
} from '../src/config.js'

function tempConfigFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrential-config-'))
  return path.join(dir, 'config.json')
}

function writeConfig(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

describe('loadConfig', () => {
  it('materializes defaults on first run', () => {
    const file = tempConfigFile()
    const result = loadConfig(file)
    assert.equal(result.created, true)
    assert.ok(fs.existsSync(file))
    assert.equal(result.config.port, DEFAULT_CONFIG.port)
    assert.equal(result.config.turbo, true)
    assert.deepEqual(result.warnings, [])
  })

  it('survives malformed JSON with defaults and a warning', () => {
    const file = tempConfigFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ not json', 'utf8')
    const result = loadConfig(file)
    assert.equal(result.config.turbo, DEFAULT_CONFIG.turbo)
    assert.ok(result.warnings.some(w => w.includes('not valid JSON')))
  })

  it('rejects out-of-range numbers instead of poisoning the session', () => {
    const file = tempConfigFile()
    writeConfig(file, { port: 70_000, max_conns: 1, ram_cache_mb: -5, search_timeout: 500 })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.port, DEFAULT_CONFIG.port)
    assert.equal(config.max_conns, DEFAULT_CONFIG.max_conns)
    assert.equal(config.ram_cache_mb, DEFAULT_CONFIG.ram_cache_mb)
    assert.equal(config.search_timeout, DEFAULT_CONFIG.search_timeout)
    assert.equal(warnings.filter(w => w.startsWith('config:')).length, 4)
  })

  it('accepts valid values inside the documented range', () => {
    const file = tempConfigFile()
    writeConfig(file, { port: 9123, max_conns: 500, window_secs: 45, turbo: false, keep_cache: true })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.port, 9123)
    assert.equal(config.max_conns, 500)
    assert.equal(config.window_secs, 45)
    assert.equal(config.turbo, false)
    assert.equal(config.keep_cache, true)
    assert.deepEqual(warnings, [])
  })

  it('drops unknown provider ids and suggests the near miss', () => {
    const file = tempConfigFile()
    writeConfig(file, { providers: ['1337'] })
    const { config, warnings } = loadConfig(file)
    assert.deepEqual(config.providers, DEFAULT_CONFIG.providers)
    assert.ok(warnings.some(w => w.includes('did you mean "1337x"')))
  })

  it('dedupes provider ids and drops unknown ones from a mixed list', () => {
    const file = tempConfigFile()
    writeConfig(file, { providers: ['nyaa', 'nyaa', 'piratebay', 'nope'] })
    const { config } = loadConfig(file)
    assert.deepEqual(config.providers, ['nyaa', 'piratebay'])
  })

  it('falls back to auto mode with a warning', () => {
    const file = tempConfigFile()
    writeConfig(file, { mode: 'series' })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.mode, 'auto')
    assert.ok(warnings.some(w => w.includes('"mode"')))
  })

  it('reports unknown keys instead of silently ignoring them', () => {
    const file = tempConfigFile()
    writeConfig(file, { transmission_port: 51413 })
    const { warnings } = loadConfig(file)
    assert.ok(warnings.some(w => w.includes('unknown key "transmission_port"')))
  })

  it('warns on a non-boolean flag', () => {
    const file = tempConfigFile()
    writeConfig(file, { turbo: 'yes' })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.turbo, DEFAULT_CONFIG.turbo)
    assert.ok(warnings.some(w => w.includes('"turbo"')))
  })

  it('round-trips through saveConfig', () => {
    const file = tempConfigFile()
    const base = loadConfig(file).config
    saveConfig({ ...base, default_player: 'mpv', theme: 'matrix', mode: 'tv' }, file)
    const reread = loadConfig(file).config
    assert.equal(reread.default_player, 'mpv')
    assert.equal(reread.theme, 'matrix')
    assert.equal(reread.mode, 'tv')
  })
})

describe('normalizeModeName', () => {
  it('accepts the closed set case-insensitively', () => {
    assert.equal(normalizeModeName('AUTO'), 'auto')
    assert.equal(normalizeModeName(' tv '), 'tv')
    assert.equal(normalizeModeName('movies'), 'movies')
  })

  it('rejects anything else', () => {
    assert.equal(normalizeModeName('series'), null)
    assert.equal(normalizeModeName(''), null)
  })
})

describe('normalizePreferName', () => {
  it('accepts auto, torrent and stream case-insensitively', () => {
    assert.deepEqual([...PREFER_IDS], ['auto', 'torrent', 'stream'])
    assert.equal(normalizePreferName('AUTO'), 'auto')
    assert.equal(normalizePreferName(' Torrent '), 'torrent')
    assert.equal(normalizePreferName('stream'), 'stream')
  })

  it('rejects anything else', () => {
    assert.equal(normalizePreferName('anime'), null)
    assert.equal(normalizePreferName(''), null)
  })
})

describe('stream lane config keys', () => {
  it('ships the documented defaults', () => {
    assert.equal(DEFAULT_CONFIG.prefer, 'auto')
    assert.deepEqual(DEFAULT_CONFIG.stream_sources, ['hiyori', 'vidsrc'])
    assert.equal(DEFAULT_CONFIG.stream_relay, true)
    assert.equal(DEFAULT_CONFIG.stream_timeout, 12)
    assert.equal(DEFAULT_CONFIG.stream_fallback, true)
    assert.equal(DEFAULT_CONFIG.mpv_ipc, true)
  })

  it('materializes the new keys on first run', () => {
    const file = tempConfigFile()
    loadConfig(file)
    const written = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.equal(written.prefer, 'auto')
    assert.deepEqual(written.stream_sources, ['hiyori', 'vidsrc'])
    assert.equal(written.stream_relay, true)
    assert.equal(written.stream_timeout, 12)
    assert.equal(written.stream_fallback, true)
    assert.equal(written.mpv_ipc, true)
  })

  it('accepts valid stream lane values and normalizes stream source aliases', () => {
    const file = tempConfigFile()
    writeConfig(file, {
      prefer: 'Stream',
      stream_sources: ['vidsrc', '2embed', 'hiyori', 'vidsrc', 'ani-cli'],
      stream_relay: false,
      stream_timeout: 20,
      stream_fallback: false,
      mpv_ipc: false
    })
    const { config, warnings } = loadConfig(file)
    assert.deepEqual(warnings, [])
    assert.equal(config.prefer, 'stream')
    // User order is kept (fallback priority), duplicates/aliases collapse.
    assert.deepEqual(config.stream_sources, ['vidsrc', 'twoembed', 'hiyori', 'anicli'])
    assert.equal(config.stream_relay, false)
    assert.equal(config.stream_timeout, 20)
    assert.equal(config.stream_fallback, false)
    assert.equal(config.mpv_ipc, false)
  })

  it('falls back to auto and warns on an unknown prefer value', () => {
    const file = tempConfigFile()
    writeConfig(file, { prefer: 'direct' })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.prefer, 'auto')
    assert.ok(warnings.some(w => w.includes('\"prefer\"') && w.includes('auto, torrent, stream')))
  })

  it('drops unknown stream source ids and warns, keeping the valid ones', () => {
    const file = tempConfigFile()
    writeConfig(file, { stream_sources: ['hiyori', 'notasource', 'vidsrc'] })
    const { config, warnings } = loadConfig(file)
    assert.deepEqual(config.stream_sources, ['hiyori', 'vidsrc'])
    assert.ok(warnings.some(w => w.includes('unknown stream source \"notasource\"')))
    assert.ok(warnings.some(w => w.includes('valid: hiyori, anicli, vidsrc, twoembed, autoembed')))
  })

  it('keeps the defaults and warns when no stream source id is valid', () => {
    const file = tempConfigFile()
    writeConfig(file, { stream_sources: ['nope', 'nada'] })
    const { config, warnings } = loadConfig(file)
    assert.deepEqual(config.stream_sources, DEFAULT_CONFIG.stream_sources)
    assert.ok(warnings.some(w => w.includes('\"stream_sources\" has no valid sources')))
  })

  it('warns on a non-array stream_sources and leaves defaults', () => {
    const file = tempConfigFile()
    writeConfig(file, { stream_sources: 'vidsrc' })
    const { config, warnings } = loadConfig(file)
    assert.deepEqual(config.stream_sources, DEFAULT_CONFIG.stream_sources)
    assert.ok(warnings.some(w => w.includes('\"stream_sources\" must be an array of strings')))
  })

  it('rejects an out-of-range stream_timeout', () => {
    const file = tempConfigFile()
    writeConfig(file, { stream_timeout: 1 })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.stream_timeout, DEFAULT_CONFIG.stream_timeout)
    assert.ok(warnings.some(w => w.includes('\"stream_timeout\"') && w.includes('between 3 and 120')))
    writeConfig(file, { stream_timeout: 500 })
    assert.equal(loadConfig(file).config.stream_timeout, DEFAULT_CONFIG.stream_timeout)
  })

  it('warns on non-boolean stream flags instead of coercing', () => {
    const file = tempConfigFile()
    writeConfig(file, { stream_relay: 'no', stream_fallback: 1, mpv_ipc: 'yes' })
    const { config, warnings } = loadConfig(file)
    assert.equal(config.stream_relay, true)
    assert.equal(config.stream_fallback, true)
    assert.equal(config.mpv_ipc, true)
    for (const key of ['stream_relay', 'stream_fallback', 'mpv_ipc']) {
      assert.ok(warnings.some(w => w.includes(`\"${key}\" must be true or false`)), `missing warning for ${key}`)
    }
  })

  it('round-trips the stream lane keys through saveConfig', () => {
    const file = tempConfigFile()
    const base = loadConfig(file).config
    saveConfig(
      {
        ...base,
        prefer: 'stream',
        stream_sources: ['vidsrc', 'twoembed'],
        stream_relay: false,
        stream_timeout: 30,
        stream_fallback: false,
        mpv_ipc: false
      },
      file
    )
    const reread = loadConfig(file)
    assert.deepEqual(reread.warnings, [])
    assert.equal(reread.config.prefer, 'stream')
    assert.deepEqual(reread.config.stream_sources, ['vidsrc', 'twoembed'])
    assert.equal(reread.config.stream_relay, false)
    assert.equal(reread.config.stream_timeout, 30)
    assert.equal(reread.config.stream_fallback, false)
    assert.equal(reread.config.mpv_ipc, false)
  })
})
