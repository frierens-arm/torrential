import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import type { Lane, SearchResult, StreamCandidate, StreamResolveInput, TitleId } from '../../types.js'
import { THEME } from '../../constants.js'
import { resolveStreamLane } from '../../streams/registry.js'
import { registerEveryStreamSource } from '../../utils/anime-sources.js'
import {
  formatBytes,
  oneLine,
  padEnd,
  padStart,
  qualityBadge,
  seedColor,
  truncate
} from '../../utils/format.js'
import { formatClock } from '../../utils/phone.js'
import type { ResumeOffer } from '../../utils/resume.js'
import { sourceHealth } from '../../utils/health.js'
import { log } from '../../utils/log.js'
import {
  applicableStreamSourceIds,
  enabledStreamSourceIds,
  groupStreamCandidates,
  rankCardTorrents
} from '../results.js'
import {
  cardDigitCursor,
  cardFlatIndex,
  cycleCardStream,
  moveCardCursor,
  normalizeCardCursor,
  type CardCounts,
  type CardCursor,
  type SourceCardContext
} from '../navigation.js'
import { Breadcrumb } from '../components/Chrome.js'
import { Spinner } from '../components/Spinner.js'
import { useTerminalSize } from '../hooks/useTerminal.js'

export interface SourceCardScreenProps {
  crumbs: string[]
  ctx: SourceCardContext
  /** "movie · 2023" / "Breaking Bad · S02E05" / "Frieren · E01" */
  contextLabel: string
  /** Torrent rows for this title or episode (ranked by seeders here). */
  torrents: SearchResult[]
  /** Canonical identity, null while identifying or when nothing matched. */
  titleId: TitleId | null
  identifying: boolean
  /** Why no identity was found (shown under STREAMS), when known. */
  identityError?: string | null
  /** What to resolve on the stream lane; null for a season pack. */
  streamInput: StreamResolveInput | null
  /** Enabled stream sources in config order (config `stream_sources`). */
  streamSourceIds: readonly string[]
  streamTimeoutMs: number
  /** config `stream_fallback`: false asks only the first source. */
  streamFallback: boolean
  lane: Lane
  torrentIndex: number
  streamIndex: number
  note?: string | null
  hunting?: string | null
  /** Play this lane as soon as the card has rows (fallback / lane key). */
  autoPlay?: Lane | null
  resumeForTorrent?: (result: SearchResult) => ResumeOffer | null
  onCursor: (cursor: CardCursor) => void
  onNote: (text: string | null) => void
  onPlayTorrent: (result: SearchResult, magnet: string, startAtSecs: number | null) => void
  onPlayStream: (candidate: StreamCandidate, queue: readonly StreamCandidate[]) => void
  onBack: () => void
}

function streamInputKey(input: StreamResolveInput | null): string {
  if (!input) return ''
  const id = input.id
  return [
    id.kind,
    id.imdb ?? '',
    id.anilistId ?? '',
    input.season ?? '',
    input.episode ?? '',
    input.audio ?? ''
  ].join(':')
}

function candidateSummary(candidate: StreamCandidate): string {
  return [candidate.label, candidate.language && !candidate.label.includes(candidate.language) ? candidate.language : '']
    .filter(Boolean)
    .join(' · ')
}

function identityLabel(id: TitleId): string {
  if (id.imdb) return id.imdb
  if (id.anilistId) return `anilist ${id.anilistId}`
  return id.kind
}

/**
 * The source card: one card per title or episode with two sections.
 *
 *   TORRENTS  today's torrent rows ranked by seeders (`t` plays the highlighted one)
 *   STREAMS   candidates from resolveStreamLane() grouped by source (`s` plays
 *             the highlighted one, `1`..`9` pick a quality/source directly)
 *
 * Torrents are on screen immediately; the stream lane resolves in the
 * background and never blocks the card. Each source carries a health dot,
 * down sources are dim and sort last. The cursor model (lane + per-lane
 * index) lives in navigation.ts so the keys are pure and unit-tested.
 */
export function SourceCardScreen({
  crumbs,
  ctx,
  contextLabel,
  torrents,
  titleId,
  identifying,
  identityError,
  streamInput,
  streamSourceIds,
  streamTimeoutMs,
  streamFallback,
  lane,
  torrentIndex,
  streamIndex,
  note,
  hunting,
  autoPlay,
  resumeForTorrent,
  onCursor,
  onNote,
  onPlayTorrent,
  onPlayStream,
  onBack
}: SourceCardScreenProps): React.ReactElement {
  const { width, height } = useTerminalSize()
  const [candidates, setCandidates] = useState<StreamCandidate[]>([])
  const [resolving, setResolving] = useState(false)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [magnetFor, setMagnetFor] = useState<string | null>(null)
  const [healthTick, setHealthTick] = useState(0)
  const autoPlayedRef = useRef(false)

  const noun = ctx.kind === 'movie' ? 'movie' : 'episode'
  const rankedTorrents = useMemo(() => rankCardTorrents(torrents), [torrents])
  const inputKey = streamInputKey(streamInput)
  const sourceKey = streamSourceIds.join(',')
  const idKey = titleId ? `${titleId.kind}:${titleId.imdb ?? ''}:${titleId.anilistId ?? ''}` : ''

  /** Every configured source id (unknown/empty dropped), in config order. */
  const configuredSources = useMemo(() => {
    const ids: string[] = []
    for (const raw of streamSourceIds) {
      const id = typeof raw === 'string' ? raw.trim() : ''
      if (id.length > 0 && !ids.includes(id)) ids.push(id)
    }
    return ids
  }, [sourceKey])
  /** Sources that can serve this card's input kind (anime vs movie/TV). */
  const applicableSources = useMemo(
    () => applicableStreamSourceIds(streamSourceIds, streamInput),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceKey, inputKey]
  )

  /* Streams resolve in the background while the torrent rows are already usable. */
  useEffect(() => {
    if (!streamInput) {
      setCandidates([])
      setResolving(false)
      setStreamError(null)
      return
    }
    if (!titleId) {
      setCandidates([])
      setResolving(false)
      setStreamError(
        identifying ? null : (identityError ?? 'no metadata match — streams need an IMDb id')
      )
      return
    }
    let cancelled = false
    const controller = new AbortController()
    setCandidates([])
    setResolving(true)
    setStreamError(null)
    registerEveryStreamSource()
    const ids = enabledStreamSourceIds({
      sources: streamSourceIds,
      input: streamInput,
      allowFallback: streamFallback,
      isDown: id => sourceHealth.isDown(id)
    })
    if (ids.length === 0) {
      setResolving(false)
      setHealthTick(t => t + 1)
      return
    }
    resolveStreamLane(streamInput, {
      sources: ids,
      timeoutMs: streamTimeoutMs,
      signal: controller.signal
    })
      .then(list => {
        if (cancelled) return
        for (const id of ids) {
          if (list.some(candidate => candidate.sourceId === id)) sourceHealth.success(id)
          else sourceHealth.failure(id, 'no stream candidates')
        }
        setCandidates(list)
        setResolving(false)
        setHealthTick(t => t + 1)
        log('card:streams', { sources: ids.length, candidates: list.length })
      })
      .catch(() => {
        if (cancelled) return
        setCandidates([])
        setResolving(false)
        setHealthTick(t => t + 1)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputKey, idKey, sourceKey, streamTimeoutMs, streamFallback, identifying, identityError])

  const groups = useMemo(() => {
    void healthTick
    if (configuredSources.length === 0) return []
    return groupStreamCandidates(candidates, {
      sources: configuredSources,
      statusOf: id => sourceHealth.status(id),
      input: streamInput
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates, configuredSources, inputKey, healthTick])

  /**
   * Candidates in display order (groups, down sources last). Cursor indices,
   * digits and q all address this list, not the raw resolve order.
   */
  const orderedCandidates = useMemo(
    () => groups.flatMap(group => group.candidates.map(entry => entry.candidate)),
    [groups]
  )

  const counts: CardCounts = { torrents: rankedTorrents.length, streams: orderedCandidates.length }
  const cursor = normalizeCardCursor({ lane, torrentIndex, streamIndex }, counts)
  const selectedFlat = cardFlatIndex(cursor, counts)
  const selectedTorrent = cursor.lane === 'torrent' ? rankedTorrents[cursor.torrentIndex] : undefined
  const resume = selectedTorrent && resumeForTorrent ? resumeForTorrent(selectedTorrent) : null

  const playStreamAt = useCallback(
    (index: number): void => {
      const candidate = orderedCandidates[index]
      if (!candidate) {
        onNote(
          identifying || resolving
            ? `streams are still resolving for this ${noun}…`
            : `no streams found for this ${noun} — press t for a torrent`
        )
        return
      }
      onPlayStream(candidate, orderedCandidates)
    },
    [orderedCandidates, identifying, noun, onNote, onPlayStream, resolving]
  )

  const playTorrentAt = useCallback(
    (index: number, forceStartAtSecs?: number | null): void => {
      const result = rankedTorrents[Math.max(0, Math.min(index, rankedTorrents.length - 1))]
      if (!result) {
        onNote(`no torrents for this ${noun} — press s to try a stream`)
        return
      }
      const offer = resumeForTorrent?.(result) ?? null
      const startAtSecs = forceStartAtSecs !== undefined ? forceStartAtSecs : (offer?.positionSecs ?? null)
      const launch = (magnet: string): void => {
        setMagnetFor(null)
        onPlayTorrent(result, magnet, startAtSecs)
      }
      if (result.magnet) {
        launch(result.magnet)
        return
      }
      if (result.infoHash) {
        launch(result.infoHash)
        return
      }
      if (result.fetchMagnet) {
        setMagnetFor(result.id)
        onNote(`resolving magnet from ${result.provider}…`)
        void result
          .fetchMagnet()
          .then(launch)
          .catch((err: unknown) => {
            setMagnetFor(null)
            onNote(`magnet failed: ${oneLine(err instanceof Error ? err.message : String(err))}`)
          })
        return
      }
      onNote('no magnet available for this result')
    },
    [rankedTorrents, resumeForTorrent, noun, onNote, onPlayTorrent]
  )

  /* Fallback lane switch: play the offered lane as soon as it has rows. */
  useEffect(() => {
    if (!autoPlay) {
      autoPlayedRef.current = false
      return
    }
    if (autoPlayedRef.current) return
    if (autoPlay === 'stream') {
      if (!streamInput) {
        autoPlayedRef.current = true
        onNote('streams are per episode — pick an episode to see stream sources')
        return
      }
      if (identifying || resolving) return
      if (streamError || orderedCandidates.length === 0) {
        autoPlayedRef.current = true
        onNote(`no streams found for this ${noun} — press t for a torrent`)
        return
      }
      autoPlayedRef.current = true
      // Clear autoPlay on the card before handing off, so coming back with
      // `b`/`q` never replays the fallback by itself.
      onCursor(cursor)
      playStreamAt(Math.min(cursor.streamIndex, orderedCandidates.length - 1))
      return
    }
    if (rankedTorrents.length === 0) {
      autoPlayedRef.current = true
      onNote(`no torrents for this ${noun} — press b to go back`)
      return
    }
    autoPlayedRef.current = true
    onCursor(cursor)
    playTorrentAt(cursor.lane === 'torrent' ? cursor.torrentIndex : 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPlay, identifying, resolving, streamError, orderedCandidates, rankedTorrents, streamInput])

  useInput((input, key) => {
    if (key.escape || input === 'b') {
      onBack()
      return
    }
    if (key.upArrow || input === 'k') {
      onCursor(moveCardCursor(cursor, -1, counts))
      return
    }
    if (key.downArrow || input === 'j') {
      onCursor(moveCardCursor(cursor, 1, counts))
      return
    }
    if (input === 'g') {
      onCursor(moveCardCursor(cursor, -999, counts))
      return
    }
    if (input === 'G') {
      onCursor(moveCardCursor(cursor, 999, counts))
      return
    }
    if (key.pageUp) {
      onCursor(moveCardCursor(cursor, -10, counts))
      return
    }
    if (key.pageDown) {
      onCursor(moveCardCursor(cursor, 10, counts))
      return
    }
    if (input === 't') {
      if (rankedTorrents.length === 0) {
        onNote(`no torrents for this ${noun} — press s to try a stream`)
        return
      }
      const idx = Math.max(0, Math.min(cursor.torrentIndex, rankedTorrents.length - 1))
      onCursor({ lane: 'torrent', torrentIndex: idx, streamIndex: cursor.streamIndex })
      playTorrentAt(idx)
      return
    }
    if (input === 's') {
      if (!streamInput) {
        onNote('streams are per episode — pick an episode to see stream sources')
        return
      }
      if (identifying || resolving) {
        onNote('streams are still resolving — try again in a moment')
        return
      }
      if (orderedCandidates.length === 0) {
        onNote(`no streams found for this ${noun} — press t for a torrent`)
        return
      }
      const idx = Math.max(0, Math.min(cursor.streamIndex, orderedCandidates.length - 1))
      onCursor({ lane: 'stream', torrentIndex: cursor.torrentIndex, streamIndex: idx })
      playStreamAt(idx)
      return
    }
    if (key.return) {
      if (cursor.lane === 'torrent') playTorrentAt(cursor.torrentIndex)
      else playStreamAt(cursor.streamIndex)
      return
    }
    if (/^[1-9]$/.test(input)) {
      const digit = Number(input)
      const next = cardDigitCursor(cursor, digit, counts)
      if (!next) {
        if (counts.streams === 0) {
          onNote(
            identifying || resolving
              ? 'streams are still resolving — try again in a moment'
              : `no stream candidates — press t for a torrent`
          )
        } else {
          onNote(`only ${counts.streams} stream candidate${counts.streams === 1 ? '' : 's'} (1-${Math.min(9, counts.streams)})`)
        }
        return
      }
      onCursor(next)
      playStreamAt(next.streamIndex)
      return
    }
    if (input === 'q') {
      if (cursor.lane !== 'stream' || orderedCandidates.length < 2) return
      const next = cycleCardStream(cursor, counts)
      onCursor(next)
      const picked = orderedCandidates[next.streamIndex]
      if (picked) onNote(`quality: ${candidateSummary(picked)} — ⏎ to play`)
      return
    }
    if (input === 'r' && cursor.lane === 'torrent') {
      const result = rankedTorrents[cursor.torrentIndex]
      if (result && (resumeForTorrent?.(result) ?? null)) playTorrentAt(cursor.torrentIndex, null)
      return
    }
    if ((input === 'n' || input === 'p') && counts.torrents > 1) {
      const step = input === 'n' ? 1 : -1
      const nextTorrent = (cursor.torrentIndex + step + counts.torrents) % counts.torrents
      onCursor({ lane: 'torrent', torrentIndex: nextTorrent, streamIndex: cursor.streamIndex })
    }
  })

  const boxWidth = Math.max(40, width - 4)
  const titleWidth = Math.max(16, boxWidth - 34)
  const torrentWindow = Math.max(3, Math.min(8, height - 18))
  const firstTorrent =
    rankedTorrents.length <= torrentWindow
      ? 0
      : Math.min(
          Math.max(0, cursor.torrentIndex - Math.floor(torrentWindow / 2)),
          rankedTorrents.length - torrentWindow
        )
  const windowedTorrents = rankedTorrents.slice(firstTorrent, firstTorrent + torrentWindow)
  const torrentResume = resume

  const identityLine = ((): React.ReactElement => {
    if (ctx.kind === 'anime') {
      return (
        <Text dimColor>
          anime · anilist {ctx.anilistId}
          {ctx.audio ? ` · ${ctx.audio}` : ''}
        </Text>
      )
    }
    if (ctx.kind === 'pack') return <Text dimColor>season pack · streams are per episode</Text>
    if (identifying) {
      return (
        <Text>
          <Spinner color={THEME.cyan} />
          <Text dimColor> identifying title…</Text>
        </Text>
      )
    }
    if (titleId) {
      return (
        <Text>
          <Text color={THEME.green}>id ✓ </Text>
          <Text color={THEME.cyan}>{identityLabel(titleId)}</Text>
        </Text>
      )
    }
    return <Text color={THEME.yellow}>metadata: no match — streams unavailable</Text>
  })()

  return (
    <Box flexDirection="column" paddingTop={1} paddingLeft={2} width={width}>
      <Breadcrumb parts={crumbs} />

      {/* header: title context + canonical identity */}
      <Box marginTop={1}>
        <Text bold color={THEME.cyan}>
          {contextLabel}
        </Text>
        <Text dimColor> · </Text>
        {identityLine}
      </Box>

      {/* ── TORRENTS ── */}
      <Box marginTop={1}>
        <Text bold color={THEME.violet}>
          TORRENTS
        </Text>
        <Text dimColor> ({rankedTorrents.length})</Text>
        {rankedTorrents.length > 0 && (
          <Text dimColor> · ranked by seeders · t plays the highlighted row</Text>
        )}
      </Box>
      {rankedTorrents.length === 0 ? (
        <Text dimColor>  no torrent rows for this {noun} — press s for a stream</Text>
      ) : (
        <Box flexDirection="column" marginTop={0}>
          {windowedTorrents.map((row, i) => {
            const index = firstTorrent + i
            const item: CardCursor = { lane: 'torrent', torrentIndex: index, streamIndex: cursor.streamIndex }
            const isSelected = selectedFlat >= 0 && cardFlatIndex(item, counts) === selectedFlat && cursor.lane === 'torrent'
            const rowBg = isSelected ? THEME.selBg : undefined
            const badge = qualityBadge(row.quality)
            return (
              <Text key={row.id} wrap="truncate-end">
                <Text backgroundColor={rowBg} color={isSelected ? THEME.cyan : 'gray'}>
                  {isSelected ? '  ▸ ' : '    '}
                </Text>
                <Text
                  backgroundColor={rowBg}
                  color={isSelected ? '#ffffff' : undefined}
                  bold={isSelected}
                >
                  {padEnd(truncate(row.title, titleWidth), titleWidth + 1)}
                </Text>
                <Text backgroundColor={rowBg} color={seedColor(row.seeders)}>
                  {padStart(String(row.seeders), 6)}
                </Text>
                <Text backgroundColor={rowBg} dimColor>
                  {padStart(formatBytes(row.sizeBytes), 9)}
                </Text>
                <Text backgroundColor={rowBg} color={THEME.indigo}>
                  {padStart(truncate(badge || '—', 9), 9)}
                </Text>
              </Text>
            )
          })}
        </Box>
      )}

      {/* selected torrent detail line */}
      {selectedTorrent && (
        <Box flexDirection="column" marginTop={0}>
          <Box>
            <Text dimColor color={THEME.subtle}>
              {'  '}selected · {selectedTorrent.provider} ·{' '}
              {magnetFor === selectedTorrent.id
                ? 'resolving magnet…'
                : selectedTorrent.magnet || selectedTorrent.infoHash || selectedTorrent.fetchMagnet
                  ? 'magnet ✓ ready'
                  : 'no magnet'}
              {selectedTorrent.seeders <= 0 ? ' · ⚠ dead swarm (0 seeders)' : ''}
            </Text>
          </Box>
          {torrentResume && (
            <Text color={THEME.green}>
              {'  '}resume at {formatClock(torrentResume.positionSecs)}
              {torrentResume.progress !== null
                ? ` · ${Math.round(torrentResume.progress * 100)}% watched`
                : ''}{' '}
              — ⏎ continues · r starts over
            </Text>
          )}
        </Box>
      )}

      {/* ── STREAMS ── */}
      <Box marginTop={1}>
        <Text bold color={THEME.violet}>
          STREAMS
        </Text>
        <Text dimColor> ({orderedCandidates.length})</Text>
        {streamInput && (
          <Text dimColor>
            {' '}
            · s plays the highlighted one · 1-9 pick quality · q cycles quality
          </Text>
        )}
      </Box>

      {!streamInput ? (
        <Text dimColor>  streams are per episode — pick an episode to see stream sources</Text>
      ) : identifying ? (
        <Box>
          <Text>{'  '}</Text>
          <Spinner color={THEME.cyan} />
          <Text dimColor> identifying the title for the stream lane… (torrents are already usable)</Text>
        </Box>
      ) : (
        <>
          {resolving && (
            <Box>
              <Text>{'  '}</Text>
              <Spinner color={THEME.cyan} />
              <Text dimColor>
                {' '}
                resolving {applicableSources.join(', ') || 'stream sources'}… (never blocks the torrents)
              </Text>
            </Box>
          )}
          {!resolving && streamError && (
            <Text color={THEME.yellow}>  ⚠ {oneLine(streamError, 120)}</Text>
          )}
          {!resolving && !streamError && applicableSources.length === 0 && (
            <Text dimColor>
              {'  '}no {ctx.kind === 'anime' ? 'anime' : 'movie/TV'} stream source enabled — check
              stream_sources or --stream-sources
            </Text>
          )}
          {groups.map(group => {
            const dot =
              group.status === 'ok' ? '●' : group.status === 'down' ? '●' : '○'
            const dotColor =
              group.status === 'ok' ? THEME.green : group.status === 'down' ? THEME.red : THEME.subtle
            const dim = group.down
            return (
              <Box key={group.sourceId} flexDirection="column">
                <Text dimColor={dim} color={dim ? THEME.subtle : undefined}>
                  <Text color={dotColor}>{dot}</Text> <Text bold={!dim}>{group.label}</Text>
                  <Text dimColor>
                    {' '}
                    {group.status === 'down'
                      ? 'down (cooldown — skipped)'
                      : group.status === 'ok'
                        ? 'ok'
                        : resolving
                          ? 'resolving'
                          : 'unknown'}
                    {group.candidates.length > 0 ? ` · ${group.candidates.length}` : ''}
                  </Text>
                </Text>
                {!group.applicable ? (
                  <Text dimColor color={THEME.subtle}>
                    {'    '}not used for {ctx.kind === 'anime' ? 'movies/TV' : 'anime'} — skipped
                  </Text>
                ) : group.candidates.length === 0 ? (
                  <Text dimColor color={THEME.subtle}>
                    {'    '}
                    {group.down
                      ? 'marked down after 3 failures — sorted last'
                      : resolving
                        ? '…'
                        : group.status === 'ok'
                          ? 'no candidates for this pick'
                          : 'no streams'}
                  </Text>
                ) : (
                  group.candidates.map(entry => {
                    const isSelected =
                      cursor.lane === 'stream' && cursor.streamIndex === entry.index
                    const rowBg = isSelected ? THEME.selBg : undefined
                    const digit = entry.index < 9 ? String(entry.index + 1) : '·'
                    const subs = entry.candidate.subtitles?.length ?? 0
                    return (
                      <Text key={`${group.sourceId}:${entry.index}`} wrap="truncate-end" dimColor={dim}>
                        <Text backgroundColor={rowBg} color={isSelected ? THEME.cyan : 'gray'}>
                          {isSelected ? '  ▸ ' : '    '}
                        </Text>
                        <Text backgroundColor={rowBg} color={isSelected ? THEME.yellow : THEME.subtle}>
                          [{digit}]{' '}
                        </Text>
                        <Text
                          backgroundColor={rowBg}
                          color={isSelected ? '#ffffff' : undefined}
                          bold={isSelected}
                        >
                          {truncate(candidateSummary(entry.candidate), Math.max(24, titleWidth - 4))}
                        </Text>
                        <Text backgroundColor={rowBg} color={THEME.subtle}>
                          {subs > 0 ? ` · ${subs} sub${subs === 1 ? '' : 's'}` : ''}
                          {resolving ? '' : ''}
                        </Text>
                      </Text>
                    )
                  })
                )}
              </Box>
            )
          })}
        </>
      )}

      {note && (
        <Box marginTop={1}>
          <Text color={THEME.yellow}>→ {oneLine(note, 180)}</Text>
        </Box>
      )}
      {hunting && (
        <Box>
          <Text color={THEME.cyan}>⟳ {hunting}…</Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text dimColor>
          <Text color={THEME.violet}>↑↓/j/k</Text> move · <Text color={THEME.violet}>⏎</Text> play ·{' '}
          <Text color={THEME.violet}>t</Text> torrent · <Text color={THEME.violet}>s</Text> stream ·{' '}
          <Text color={THEME.violet}>1-9</Text> pick quality · <Text color={THEME.violet}>q</Text>{' '}
          next quality · {rankedTorrents.length > 1 ? <><Text color={THEME.violet}>n/p</Text> torrents · </> : null}
          <Text color={THEME.violet}>b/esc</Text> back · <Text color={THEME.violet}>ctrl+c</Text> quit
        </Text>
      </Box>
    </Box>
  )
}
