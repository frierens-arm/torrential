import { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import { useInput } from 'ink'
import type { AudioTrack } from '../../types.js'
import { THEME } from '../../constants.js'
import { getAnimeEpisodes, buildAnimeEpisodeList, type HiyoriEpisodesResponse, type AnimeEpisodeEntry } from '../../utils/hiyori.js'
import { oneLine, padEnd, padStart, truncate } from '../../utils/format.js'
import { formatClock } from '../../utils/phone.js'
import { Breadcrumb, ErrorLine } from '../components/Chrome.js'
import { Spinner } from '../components/Spinner.js'
import { useTerminalSize } from '../hooks/useTerminal.js'

export interface AnimeScreenProps {
  anilistId: number
  title: string
  audio: AudioTrack
  /** Episode number to highlight (next-up / resume). */
  focusEpisode?: number
  /** Provider the session last played this show from. */
  preferredProvider?: string
  note?: string | null
  busy?: boolean
  crumbs: string[]
  /** Resume clock for an episode, if a saved point exists. */
  resumeForEpisode?: (episode: number) => number | null
  onToggleAudio: () => void
  onPick: (entry: AnimeEpisodeEntry, provider: string, startAtSecs: number | null) => void
  onBack: () => void
}

/**
 * Anime episode list: lists episodes from the hiyori API for the chosen audio
 * track, toggles sub/dub (`s`), and starts the direct stream when an episode
 * is picked. The sub/dub choice sticks for the session (owned by navigation).
 */
export function AnimeScreen({
  anilistId,
  title,
  audio,
  focusEpisode,
  preferredProvider,
  note,
  busy = false,
  crumbs,
  resumeForEpisode,
  onToggleAudio,
  onPick,
  onBack
}: AnimeScreenProps): React.ReactElement {
  const { width, height } = useTerminalSize()
  const [data, setData] = useState<HiyoriEpisodesResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState(0)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    getAnimeEpisodes(anilistId, { timeoutMs: 12_000, signal: controller.signal })
      .then(result => {
        if (cancelled) return
        setData(result)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? oneLine(err.message) : oneLine(String(err)))
        setLoading(false)
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [anilistId])

  const entries = useMemo(() => buildAnimeEpisodeList(data, audio), [data, audio])
  const providerNames = useMemo(() => {
    const names = new Set<string>()
    for (const entry of entries) for (const p of entry.providers) names.add(p.provider)
    return [...names]
  }, [entries])

  const lastFocusRef = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (entries.length === 0) {
      setSelected(0)
      return
    }
    if (focusEpisode !== undefined && lastFocusRef.current !== focusEpisode) {
      const index = entries.findIndex(e => e.number === focusEpisode)
      if (index >= 0) {
        lastFocusRef.current = focusEpisode
        setSelected(index)
        return
      }
    }
    setSelected(current => Math.min(current, entries.length - 1))
  }, [entries, focusEpisode])

  // Focus may arrive before the (async) episode list renders; resolve it
  // synchronously so an immediate Enter plays the focused episode, not E01.
  const pendingFocusIndex =
    focusEpisode !== undefined && lastFocusRef.current !== focusEpisode
      ? entries.findIndex(e => e.number === focusEpisode)
      : -1
  const effectiveSelected =
    entries.length === 0
      ? 0
      : pendingFocusIndex >= 0
        ? pendingFocusIndex
        : Math.min(selected, entries.length - 1)

  const pick = (entry: AnimeEpisodeEntry | undefined): void => {
    if (!entry || busy) return
    const preferred = preferredProvider
      ? entry.providers.find(p => p.provider === preferredProvider)
      : undefined
    const source = preferred ?? entry.providers[0]
    if (!source) return
    onPick(entry, source.provider, resumeForEpisode?.(entry.number) ?? null)
  }

  useInput((input, key) => {
    if (key.return) {
      pick(entries[effectiveSelected])
      return
    }
    if (input === 's' || input === 'd') {
      if (!busy) onToggleAudio()
      return
    }
    if (input === 'q' || input === 'b' || key.escape) {
      if (!busy) onBack()
      return
    }
    if (key.upArrow || input === 'k') {
      setSelected(Math.max(0, effectiveSelected - 1))
      return
    }
    if (key.downArrow || input === 'j') {
      setSelected(Math.max(0, Math.min(entries.length - 1, effectiveSelected + 1)))
      return
    }
    if (input === 'g') {
      setSelected(0)
      return
    }
    if (input === 'G') {
      setSelected(Math.max(0, entries.length - 1))
      return
    }
    if (key.pageUp) {
      setSelected(current => Math.max(0, current - 10))
      return
    }
    if (key.pageDown) {
      setSelected(current => Math.max(0, Math.min(entries.length - 1, current + 10)))
    }
  })

  const nameWidth = Math.max(18, width - 48)
  const reserved = 9
  const visibleRows = Math.max(3, height - reserved)
  const first =
    entries.length <= visibleRows
      ? 0
      : Math.min(
          Math.max(0, effectiveSelected - Math.floor(visibleRows / 2)),
          entries.length - visibleRows
        )
  const windowed = entries.slice(first, first + visibleRows)
  const currentEntry = entries[effectiveSelected]
  const resumeAt = currentEntry ? (resumeForEpisode?.(currentEntry.number) ?? null) : null

  return (
    <Box flexDirection="column" width={width} paddingTop={1}>
      <Breadcrumb parts={crumbs} />

      <Box paddingLeft={1} marginTop={1}>
        <Text>
          <Text bold>{title}</Text>
          <Text dimColor>  ·  </Text>
          <Text color={THEME.cyan}>audio: {audio}</Text>
          <Text dimColor> · </Text>
          <Text color={THEME.violet}>s</Text>
          <Text dimColor> switch to {audio === 'sub' ? 'dub' : 'sub'}</Text>
          {providerNames.length > 0 && (
            <Text dimColor>{`  ·  sources: ${providerNames.join(', ')}`}</Text>
          )}
        </Text>
      </Box>

      {note && (
        <Box paddingLeft={1} marginTop={1}>
          {note.startsWith('error:') ? (
            <ErrorLine text={note.slice('error:'.length).trim()} />
          ) : (
            <Text color={THEME.green}>→ {oneLine(note)}</Text>
          )}
        </Box>
      )}

      {busy && (
        <Box paddingLeft={1} marginTop={1}>
          <Spinner color={THEME.cyan} />
          <Text color={THEME.cyan}> loading stream…</Text>
        </Box>
      )}

      {loading && (
        <Box paddingLeft={1} marginTop={2}>
          <Spinner color={THEME.cyan} />
          <Text dimColor> asking api.hiyori.tv for episodes…</Text>
        </Box>
      )}

      {!loading && error && (
        <Box flexDirection="column" paddingLeft={1} marginTop={2}>
          <ErrorLine text={error} />
          <Text dimColor>press b to go back and try another show</Text>
        </Box>
      )}

      {!loading && !error && (
        <Box flexDirection="column" marginTop={1} paddingLeft={1}>
          <Text dimColor bold>
            {'  # '}
            {padEnd('EP', 6)}
            {padEnd('TITLE', nameWidth + 1)}
            {padStart('SOURCES', 14)}
            {'  AUDIO'}
          </Text>
          {windowed.map((entry, i) => {
            const index = first + i
            const isSelected = index === effectiveSelected
            const rowBg = isSelected ? THEME.selBg : undefined
            const isResume = focusEpisode !== undefined && entry.number === focusEpisode
            const providers = entry.providers.map(p => p.provider).join(', ')
            return (
              <Text key={entry.number} wrap="truncate-end">
                <Text backgroundColor={rowBg} color={isSelected ? THEME.cyan : 'gray'}>
                  {isSelected ? '  ▸ ' : '    '}
                </Text>
                <Text backgroundColor={rowBg} color={isSelected ? '#ffffff' : THEME.cyan} bold={isSelected}>
                  {padEnd(`${isResume ? '▶' : ' '}E${String(entry.number).padStart(2, '0')}`, 6)}
                </Text>
                <Text backgroundColor={rowBg} color={isSelected ? '#ffffff' : undefined} bold={isSelected}>
                  {padEnd(truncate(entry.title || 'untitled episode', nameWidth), nameWidth + 1)}
                </Text>
                <Text backgroundColor={rowBg} color={THEME.subtle}>
                  {padStart(truncate(providers, 14), 14)}
                </Text>
                <Text backgroundColor={rowBg} color={audio === 'dub' ? THEME.yellow : THEME.pink}>
                  {'  '}
                  {audio}
                </Text>
              </Text>
            )
          })}

          {entries.length === 0 && (
            <Box flexDirection="column" paddingLeft={1} marginTop={2}>
              <Text color={THEME.yellow}>no {audio} episodes listed for this show.</Text>
              <Text dimColor>
                press s to try {audio === 'sub' ? 'dub' : 'sub'}, or b to go back
              </Text>
            </Box>
          )}

          {resumeAt !== null && resumeAt > 0 && currentEntry && (
            <Box paddingLeft={1} marginTop={1}>
              <Text color={THEME.green}>
                resume: E{String(currentEntry.number).padStart(2, '0')} at {formatClock(resumeAt)} — ⏎ continues
              </Text>
            </Box>
          )}
        </Box>
      )}

      <Box marginTop={1} paddingLeft={1}>
        <Text dimColor>
          <Text color={THEME.violet}>j/k ↑↓</Text> navigate · <Text color={THEME.violet}>⏎</Text> play ·{' '}
          <Text color={THEME.violet}>s</Text> sub/dub · <Text color={THEME.violet}>g/G</Text> top/bottom ·{' '}
          <Text color={THEME.violet}>PgUp/PgDn</Text> page · <Text color={THEME.violet}>b/q</Text> back to results ·{' '}
          <Text color={THEME.violet}>ctrl+c</Text> quit
        </Text>
      </Box>
    </Box>
  )
}
