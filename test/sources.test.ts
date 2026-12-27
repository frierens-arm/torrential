import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  STREAM_SOURCE_HINT,
  STREAM_SOURCE_IDS,
  normalizeStreamSourceId,
  parseSourcesFlag,
  parseStreamSourcesFlag
} from '../src/utils/sources.js'

describe('parseSourcesFlag', () => {
  it('accepts every documented alias', () => {
    assert.deepEqual(parseSourcesFlag('tpb').providers, ['piratebay'])
    assert.deepEqual(parseSourcesFlag('apibay').providers, ['piratebay'])
    assert.deepEqual(parseSourcesFlag('1337').providers, ['1337x'])
    assert.deepEqual(parseSourcesFlag('x1337').providers, ['1337x'])
    assert.deepEqual(parseSourcesFlag('nyaa.si').providers, ['nyaa'])
    assert.deepEqual(parseSourcesFlag('anime').providers, ['anime'])
    assert.deepEqual(parseSourcesFlag('hiyori').providers, ['anime'])
  })

  it('keeps display order and drops duplicates', () => {
    assert.deepEqual(parseSourcesFlag('nyaa,tpb,nyaa').providers, ['piratebay', 'nyaa'])
  })

  it('tolerates spacing and casing', () => {
    assert.deepEqual(parseSourcesFlag(' TPB , NYAA ').providers, ['piratebay', 'nyaa'])
  })

  it('rejects unknown sources loudly instead of silently dropping them', () => {
    const result = parseSourcesFlag('tpb,kickass')
    assert.equal(result.providers, null)
    assert.match(result.error ?? '', /unknown source "kickass"/)
  })

  it('rejects an empty list', () => {
    const result = parseSourcesFlag(' , ')
    assert.equal(result.providers, null)
    assert.match(result.error ?? '', /at least one source/)
  })
})

describe('stream source ids', () => {
  it('lists the canonical stream source ids', () => {
    assert.deepEqual([...STREAM_SOURCE_IDS], ['hiyori', 'anicli', 'vidsrc', 'twoembed', 'autoembed'])
  })

  it('normalizes aliases, casing and spacing', () => {
    assert.equal(normalizeStreamSourceId('hiyori'), 'hiyori')
    assert.equal(normalizeStreamSourceId(' ANI-CLI '), 'anicli')
    assert.equal(normalizeStreamSourceId('anicli'), 'anicli')
    assert.equal(normalizeStreamSourceId('vidsrc'), 'vidsrc')
    assert.equal(normalizeStreamSourceId('vidsrc.buzz'), 'vidsrc')
    assert.equal(normalizeStreamSourceId('2embed'), 'twoembed')
    assert.equal(normalizeStreamSourceId('2EMBED.CC'), 'twoembed')
    assert.equal(normalizeStreamSourceId('twoembed'), 'twoembed')
    assert.equal(normalizeStreamSourceId('autoembed'), 'autoembed')
    assert.equal(normalizeStreamSourceId('auto-embed'), 'autoembed')
  })

  it('rejects unknown ids, torrent provider names and non-strings', () => {
    assert.equal(normalizeStreamSourceId('tpb'), null)
    assert.equal(normalizeStreamSourceId('1337x'), null)
    assert.equal(normalizeStreamSourceId('nope'), null)
    assert.equal(normalizeStreamSourceId(''), null)
    assert.equal(normalizeStreamSourceId(undefined as unknown as string), null)
  })
})

describe('parseStreamSourcesFlag', () => {
  it('accepts every documented alias', () => {
    assert.deepEqual(parseStreamSourcesFlag('hiyori').sources, ['hiyori'])
    assert.deepEqual(parseStreamSourcesFlag('ani-cli').sources, ['anicli'])
    assert.deepEqual(parseStreamSourcesFlag('vidsrc').sources, ['vidsrc'])
    assert.deepEqual(parseStreamSourcesFlag('2embed').sources, ['twoembed'])
    assert.deepEqual(parseStreamSourcesFlag('autoembed').sources, ['autoembed'])
  })

  it('keeps the user order (fallback priority) and drops duplicates', () => {
    assert.deepEqual(parseStreamSourcesFlag('vidsrc, hiyori, Vidsrc, 2embed').sources, [
      'vidsrc',
      'hiyori',
      'twoembed'
    ])
  })

  it('rejects unknown stream sources loudly', () => {
    const result = parseStreamSourcesFlag('hiyori,kickass')
    assert.equal(result.sources, null)
    assert.match(result.error ?? '', /unknown stream source \"kickass\"/)
    assert.ok((result.error ?? '').includes(STREAM_SOURCE_HINT))
  })

  it('rejects torrent provider names in --stream-sources', () => {
    const result = parseStreamSourcesFlag('tpb')
    assert.equal(result.sources, null)
    assert.match(result.error ?? '', /unknown stream source \"tpb\"/)
  })

  it('rejects an empty list', () => {
    const result = parseStreamSourcesFlag(' , ')
    assert.equal(result.sources, null)
    assert.match(result.error ?? '', /at least one source/)
  })
})
