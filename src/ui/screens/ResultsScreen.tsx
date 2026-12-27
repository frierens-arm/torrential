import { Box, Text } from 'ink'
import { useInput } from 'ink'
import type { ProviderStatus, SearchMode } from '../../types.js'
import { THEME } from '../../constants.js'
import { formatBytes, oneLine, padEnd, padStart, qualityBadge, seedColor, truncate } from '../../utils/format.js'
import { seasonsLabel } from '../../utils/tv.js'
import type { ResultRow } from '../results.js'
import { Breadcrumb } from '../components/Chrome.js'
import { DivePhrase, ProviderChips } from '../components/ProviderChips.js'
import { WaveLine } from '../components/WaveLine.js'
import { useTerminalSize } from '../hooks/useTerminal.js'

export interface ResultsScreenProps {
  query: string
  mode: SearchMode
  /** Anime shows, torrent series and movies — one list, clear type tags. */
  rows: ResultRow[]
  statuses: ProviderStatus[]
  selected: number
  onSelected: (index: number) => void
  onPick: (row: ResultRow) => void
  onBack: () => void
  crumbs: string[]
  keepNote?: string | null
}

const TYPE_LABEL: Record<ResultRow['kind'], string> = {
  anime: '[anime]',
  series: '[show]',
  movie: '[movie]'
}

const TYPE_COLOR: Record<ResultRow['kind'], string> = {
  anime: '#f472b6',
  series: THEME.violet,
  movie: THEME.cyan
}

function rowTitle(row: ResultRow): string {
  if (row.kind === 'series') return row.summary.show
  return row.result.title
}

function rowMeta(row: ResultRow): string {
  if (row.kind === 'anime') {
    const r = row.result
    const parts: string[] = []
    if (r.animeFormat) parts.push(r.animeFormat)
    if (r.animeYear !== undefined) parts.push(String(r.animeYear))
    if (r.episodeCount !== undefined) parts.push(`${r.episodeCount} eps`)
    return parts.length > 0 ? parts.join(' · ') : 'direct stream'
  }
  if (row.kind === 'series') {
    const s = row.summary
    const parts: string[] = []
    if (s.seasons.length > 0) parts.push(`S${seasonsLabel(s.seasons)}`)
    parts.push(`${s.episodeCount} ep${s.episodeCount === 1 ? '' : 's'}`)
    parts.push(`${s.torrentCount} torrent${s.torrentCount === 1 ? '' : 's'}`)
    return parts.join(' · ')
  }
  const m = row.result
  const badge = qualityBadge(m.quality)
  const year = /\b(19\d{2}|20\d{2})\b/.exec(m.title)?.[1]
  return [year, badge].filter(Boolean).join(' · ') || 'movie'
}

function rowSeed(row: ResultRow): string {
  if (row.kind === 'anime') return 'stream'
  if (row.kind === 'series') return String(row.summary.bestSeeders)
  return String(row.result.seeders)
}

function rowSize(row: ResultRow): string {
  if (row.kind === 'anime') return 'direct'
  if (row.kind === 'series') return '—'
  return formatBytes(row.result.sizeBytes)
}

/**
 * One unified results list. Anime shows, torrent series and movies are
 * tagged; picking a row opens the right next screen. There is no silent
 * auto-route: the user sees this screen and chooses.
 */
export function ResultsScreen({
  query,
  mode,
  rows,
  statuses,
  selected,
  onSelected,
  onPick,
  onBack,
  crumbs,
  keepNote
}: ResultsScreenProps): React.ReactElement {
  const { width, height } = useTerminalSize()

  useInput((input, key) => {
    if (key.return) {
      if (rows.length > 0) onPick(rows[Math.min(selected, rows.length - 1)])
      return
    }
    if (input === 'q' || input === 'b' || key.escape) {
      onBack()
      return
    }
    if (key.upArrow || input === 'k') {
      onSelected(Math.max(0, selected - 1))
      return
    }
    if (key.downArrow || input === 'j') {
      onSelected(Math.max(0, Math.min(rows.length - 1, selected + 1)))
      return
    }
    if (input === 'g') {
      onSelected(0)
      return
    }
    if (input === 'G') {
      onSelected(Math.max(0, rows.length - 1))
      return
    }
    if (key.pageUp) {
      onSelected(Math.max(0, selected - 10))
      return
    }
    if (key.pageDown) {
      onSelected(Math.max(0, Math.min(rows.length - 1, selected + 10)))
    }
  })

  const settling = statuses.some(s => s.state === 'running' || s.state === 'pending')
  const allFailed = statuses.length > 0 && statuses.every(s => s.state === 'error')
  const failedSources = statuses.filter(s => s.state === 'error')
  const partialFailure = !allFailed && failedSources.length > 0

  const typeWidth = 7
  const showMeta = width >= 88
  const metaWidth = showMeta ? 26 : 0
  const fixed = 4 + typeWidth + 1 + 7 + 9 + (showMeta ? metaWidth + 1 : 0)
  const titleWidth = Math.max(18, width - 2 - fixed)

  const reserved = 8
  const visibleRows = Math.max(3, height - reserved)
  const first =
    rows.length <= visibleRows
      ? 0
      : Math.min(Math.max(0, selected - Math.floor(visibleRows / 2)), rows.length - visibleRows)
  const windowed = rows.slice(first, first + visibleRows)

  const counts = {
    anime: rows.filter(r => r.kind === 'anime').length,
    series: rows.filter(r => r.kind === 'series').length,
    movie: rows.filter(r => r.kind === 'movie').length
  }
  const countText = [
    counts.anime > 0 ? `${counts.anime} anime` : '',
    counts.series > 0 ? `${counts.series} shows` : '',
    counts.movie > 0 ? `${counts.movie} movies` : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <Box flexDirection="column" width={width} paddingTop={1}>
      <Breadcrumb parts={crumbs} />

      <Box paddingLeft={1} marginTop={1}>
        <Text>
          <Text bold>{`"${query}"`}</Text>
          {rows.length > 0 && <Text dimColor>{`  ·  ${countText}`}</Text>}
          <Text dimColor>{`  ·  mode: ${mode}`}</Text>
        </Text>
      </Box>

      <Box paddingLeft={1} marginTop={1}>
        {allFailed && !settling ? (
          <Text color={THEME.red}>every source failed — torrent search stays usable; see errors below</Text>
        ) : (
          <ProviderChips statuses={statuses} />
        )}
      </Box>

      <Box flexDirection="column" marginTop={1} paddingLeft={1}>
        <Text dimColor bold>
          {'  # '}
          {padEnd('TYPE', typeWidth + 1)}
          {padEnd('TITLE', titleWidth + 1)}
          {showMeta ? padEnd('META', metaWidth + 1) : ''}
          {padStart('SEED', 7)}
          {padStart('SIZE', 9)}
        </Text>
        {windowed.map((row, i) => {
          const index = first + i
          const isSelected = index === selected
          const rowBg = isSelected ? THEME.selBg : undefined
          const meta = rowMeta(row)
          return (
            <Text key={row.key} wrap="truncate-end">
              <Text backgroundColor={rowBg} color={isSelected ? THEME.cyan : 'gray'}>
                {isSelected ? '  ▸ ' : '    '}
              </Text>
              <Text backgroundColor={rowBg} color={TYPE_COLOR[row.kind]} bold={isSelected}>
                {padEnd(TYPE_LABEL[row.kind], typeWidth + 1)}
              </Text>
              <Text backgroundColor={rowBg} color={isSelected ? '#ffffff' : undefined} bold={isSelected}>
                {padEnd(truncate(rowTitle(row), titleWidth), titleWidth + 1)}
              </Text>
              {showMeta && (
                <Text backgroundColor={rowBg} color={THEME.subtle}>
                  {padEnd(truncate(meta, metaWidth), metaWidth + 1)}
                </Text>
              )}
              <Text
                backgroundColor={rowBg}
                color={
                  row.kind === 'anime'
                    ? THEME.pink
                    : seedColor(typeof rowSeed(row) === 'number' ? Number(rowSeed(row)) : 0)
                }
              >
                {padStart(rowSeed(row), 7)}
              </Text>
              <Text backgroundColor={rowBg} dimColor>
                {padStart(rowSize(row), 9)}
              </Text>
            </Text>
          )
        })}

        {rows.length === 0 && settling && (
          <Box flexDirection="column" paddingLeft={1} marginTop={2}>
            <WaveLine width={Math.min(width - 4, 44)} />
            <Box marginTop={1}>
              <DivePhrase />
            </Box>
          </Box>
        )}

        {rows.length === 0 && !settling && !allFailed && (
          <Box flexDirection="column" paddingLeft={1} marginTop={2}>
            <Text color={THEME.cyan}>calm waters — nothing matched "{query}".</Text>
            <Text dimColor>try fewer words, another spelling, or an episode tag (S01E01) · b/q to search again</Text>
          </Box>
        )}
      </Box>

      {partialFailure && !settling && (
        <Box flexDirection="column" paddingLeft={1} marginTop={1}>
          {failedSources.map(s => (
            <Text key={s.id} color={THEME.subtle} wrap="truncate-end">
              ⚠ {s.label}: {oneLine(s.error ?? 'failed')}
            </Text>
          ))}
          <Text dimColor color={THEME.subtle}>
            showing the sources that answered · fix with a VPN or --sources
          </Text>
        </Box>
      )}

      {allFailed && !settling && (
        <Box flexDirection="column" paddingLeft={1} marginTop={1}>
          {statuses.map(s => (
            <Text key={s.id} color={THEME.red} wrap="truncate-end">
              ✗ {s.label}: {oneLine(s.error ?? 'failed')}
            </Text>
          ))}
        </Box>
      )}

      {keepNote && (
        <Box paddingLeft={1} marginTop={1}>
          <Text color={THEME.green}>✓ {keepNote}</Text>
        </Box>
      )}

      <Box marginTop={1} paddingLeft={1}>
        <Text dimColor>
          <Text color={THEME.violet}>j/k ↑↓</Text> navigate · <Text color={THEME.violet}>⏎</Text> open ·{' '}
          <Text color={THEME.violet}>g/G</Text> top/bottom · <Text color={THEME.violet}>PgUp/PgDn</Text> page ·{' '}
          <Text color={THEME.violet}>b/q</Text> back to search · <Text color={THEME.violet}>ctrl+c</Text> quit
        </Text>
      </Box>
    </Box>
  )
}
