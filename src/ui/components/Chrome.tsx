import { Box, Text } from 'ink'
import { THEME } from '../../constants.js'
import { oneLine } from '../../utils/format.js'

/** Where you are: one breadcrumb line shared by every screen. */
export function Breadcrumb({ parts }: { parts?: string[] }): React.ReactElement {
  const safe = parts && parts.length > 0 ? parts : ['search']
  return (
    <Box paddingLeft={1}>
      <Text wrap="truncate-end">
        <Text color={THEME.violet} bold>
          ❯{' '}
        </Text>
        {safe.map((part, i) => (
          <Text key={`${i}-${part}`}>
            {i > 0 ? <Text color={THEME.subtle}> › </Text> : null}
            <Text bold={i === safe.length - 1} color={i === safe.length - 1 ? THEME.cyan : undefined}>
              {part}
            </Text>
          </Text>
        ))}
      </Text>
    </Box>
  )
}

/** One readable error line — never a stack. */
export function ErrorLine({ text }: { text: string }): React.ReactElement {
  return (
    <Text color={THEME.red} wrap="truncate-end">
      ✗ {oneLine(text)}
    </Text>
  )
}
