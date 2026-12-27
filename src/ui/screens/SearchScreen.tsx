import { useState } from 'react'
import { Box, Text } from 'ink'
import { useInput } from 'ink'
import { Logo, Tagline } from '../components/Logo.js'
import { TextInput } from '../components/TextInput.js'
import { ThemeList } from '../components/ThemeList.js'
import { THEME } from '../../constants.js'
import { parseSlashCommand } from '../../utils/commands.js'
import { themeList, themeId } from '../../themes.js'
import { useTerminalSize } from '../hooks/useTerminal.js'
import { Breadcrumb } from '../components/Chrome.js'

export interface SearchScreenProps {
  crumbs?: string[]
  initialQuery: string
  onSubmit: (text: string) => void
  warnings: string[]
  /** Recent queries, newest first. ↑/↓ recalls them like a shell. */
  history?: string[]
  /** "saved → …" line shown after a --keep teardown. */
  keepNote?: string | null
  /** Feedback from a slash command (/theme, /mode, or unknown). */
  themeNote?: { kind: 'ok' | 'err' | 'info'; text: string } | null
  /** /theme with no argument → show the skin picker under the prompt. */
  showThemeList?: boolean
  /** v1.3.1: highlighted row in the skin picker (index into themeList()). */
  themeCursor?: number
  /** v1.3.1: cursor moved while the picker is open. */
  onThemeCursor?: (index: number) => void
  /** v1.3.1: ⏎ in the picker — apply + save the highlighted skin. */
  onThemePick?: (id: string) => void
  /** v1.3.1: esc/q while the picker is open — close it. */
  onThemeClose?: () => void
}

/**
 * The dive-in screen: wordmark, tagline, one prompt.
 * Accepts a plain query, a pasted magnet, a bare info-hash, or a
 * slash command (/theme · /theme <name> · /skin list · /mode <auto|tv|movies>).
 *
 * v1.3.1: while the skin picker is open it owns the keyboard — ↑/↓ or j/k
 * move the highlight, ⏎ applies + saves, esc/q dismisses.
 */
export function SearchScreen({
  crumbs,
  initialQuery,
  onSubmit,
  warnings,
  history = [],
  keepNote,
  themeNote,
  showThemeList,
  themeCursor = 0,
  onThemeCursor,
  onThemePick,
  onThemeClose
}: SearchScreenProps): React.ReactElement {
  const { width, height } = useTerminalSize()
  const [value, setValue] = useState(initialQuery)
  /** index into `history` while recalling; null = editing fresh text. */
  const [historyCursor, setHistoryCursor] = useState<number | null>(null)
  const rows = themeList()
  const last = rows.length - 1

  // Shell-style recall: ↑ walks back through recent searches, ↓ walks
  // forward and finally clears. The theme picker owns the keyboard when it
  // is open, so this handler stays out of its way.
  useInput((_input, key) => {
    if (showThemeList || history.length === 0) return
    if (key.upArrow) {
      const next = historyCursor === null ? 0 : Math.min(history.length - 1, historyCursor + 1)
      setHistoryCursor(next)
      setValue(history[next] ?? value)
      return
    }
    if (key.downArrow) {
      if (historyCursor === null) return
      const next = historyCursor - 1
      if (next < 0) {
        setHistoryCursor(null)
        setValue('')
      } else {
        setHistoryCursor(next)
        setValue(history[next] ?? '')
      }
    }
  })

  useInput((input, key) => {
    if (!showThemeList) return
    const move = (next: number): void => {
      const clamped = Math.max(0, Math.min(last, next))
      if (clamped !== themeCursor) onThemeCursor?.(clamped)
    }
    if (key.upArrow || input === 'k') {
      move(themeCursor - 1)
      return
    }
    if (key.downArrow || input === 'j') {
      move(themeCursor + 1)
      return
    }
    if (input === 'g') {
      move(0)
      return
    }
    if (input === 'G') {
      move(last)
      return
    }
    if (key.return) {
      const entry = rows[Math.max(0, Math.min(last, themeCursor))]
      if (entry) onThemePick?.(entry.id)
      return
    }
    if (key.escape || input === 'q') {
      onThemeClose?.()
      return
    }
  })

  const handleSubmit = (text: string): void => {
    setHistoryCursor(null)
    const trimmed = text.trim()
    // A handled slash command (/theme, /mode — with or without arg) resets
    // the bar so the picker or the confirmation note starts from a clean
    // slate; unknown commands keep the text so the typo stays editable.
    const cmd = trimmed.length > 0 ? parseSlashCommand(trimmed) : null
    if (cmd?.kind === 'theme' || cmd?.kind === 'mode') setValue('')
    onSubmit(text)
  }

  const verticalPad = Math.max(1, Math.floor((height - 18) / 3))

  return (
    <Box flexDirection="column" alignItems="center" width={width} paddingTop={verticalPad}>
      <Box width={width}>
        <Breadcrumb parts={crumbs ?? ['search']} />
      </Box>
      <Logo width={width} />
      <Box marginTop={1}>
        <Tagline />
      </Box>

      <Box marginTop={2}>
        <TextInput
          value={value}
          onChange={next => {
            setHistoryCursor(null)
            setValue(next)
          }}
          onSubmit={handleSubmit}
          placeholder="what show are we watching?"
          prompt="❯ "
          inputEnabled={!showThemeList}
        />
      </Box>

      {/* recall hint — only while the bar is empty, so typing is never noisy */}
      {value.length === 0 && history.length > 0 && !showThemeList && (
        <Box marginTop={1}>
          <Text dimColor>
            <Text color={THEME.violet}>↑</Text> {history[0]!.length > 56 ? history[0]!.slice(0, 55) + '…' : history[0]}
            {history.length > 1 ? `  · ${history.length} recent` : ''}
          </Text>
        </Box>
      )}

      <Box marginTop={2} flexDirection="row">
        <Text dimColor>type a </Text>
        <Text color={THEME.violet}>show, movie or anime</Text>
        <Text dimColor> · paste a </Text>
        <Text color={THEME.violet}>magnet</Text>
        <Text dimColor> · </Text>
        <Text color={THEME.violet}>/theme</Text>
        <Text dimColor> · </Text>
        <Text color={THEME.violet}>/mode</Text>
        <Text dimColor> · type / for options · ⏎ search · ctrl+c quit</Text>
      </Box>

      {!showThemeList && value.startsWith('/') && (
        <Box marginTop={1} flexDirection="column" width={Math.min(width - 4, 76)}>
          <Text dimColor wrap="wrap">
            <Text color={THEME.violet}>/theme</Text> pick a skin ·{' '}
            <Text color={THEME.violet}>/theme &lt;name&gt;</Text> apply + save ·{' '}
            <Text color={THEME.violet}>/mode</Text> show mode ·{' '}
            <Text color={THEME.violet}>/mode &lt;auto|tv|movies&gt;</Text> set for next search
          </Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text dimColor color={THEME.subtle}>
          one list: anime direct streams + torrent shows and movies · sources: apibay.org · 1337x.to · nyaa.si · api.hiyori.tv
        </Text>
      </Box>

      {themeNote && (
        <Box marginTop={2}>
          <Text
            color={themeNote.kind === 'ok' ? THEME.green : themeNote.kind === 'err' ? THEME.red : THEME.cyan}
          >
            {themeNote.kind === 'err' ? '✗' : '✓'} {themeNote.text}
          </Text>
        </Box>
      )}

      {showThemeList && (
        <Box width={Math.min(width - 2, 88)} justifyContent="center">
          <ThemeList cursor={themeCursor} />
        </Box>
      )}

      {warnings.length > 0 && (
        <Box marginTop={2} flexDirection="column" width={Math.min(width - 4, 64)}>
          {warnings.slice(0, 3).map((warning, i) => (
            <Text key={i} color={THEME.yellow}>
              ⚠ {warning}
            </Text>
          ))}
        </Box>
      )}

      {keepNote && (
        <Box marginTop={2}>
          <Text color={THEME.green}>✓ {keepNote}</Text>
        </Box>
      )}
    </Box>
  )
}
