import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import { useInput } from 'ink'
import type { SearchResult, StreamTarget } from '../types.js'
import type { TorrentialConfig } from '../config.js'
import type { EngineHost } from '../engine/host.js'
import { parseSlashCommand } from '../utils/commands.js'
import { looksLikeTorrentId } from '../utils/magnet.js'
import {
  buildSeriesIndex,
  buildSeasonRows,
  buildEpisodeRows,
  packsForSeason,
  torrentsForEpisode,
  episodeQueries,
  seasonQueries,
  bySeeders,
  pad2,
  type EpisodeRow,
  type SeasonRef,
  type SeriesData
} from '../utils/tv.js'
import {
  lastWatchedFor,
  loadState,
  pushHistory,
  recordProgress,
  recordWatched,
  saveState,
  type SessionState
} from '../utils/state.js'
import { resumeOffer } from '../utils/resume.js'
import { planPlaybackReturn } from '../utils/playback.js'
import {
  cachedAnimeEpisodes,
  nextAnimeEpisodeNumber,
  resolveAnimeStream,
  type AnimeEpisodeEntry
} from '../utils/hiyori.js'
import { oneLine } from '../utils/format.js'
import { SearchScreen } from './screens/SearchScreen.js'
import { ResultsScreen } from './screens/ResultsScreen.js'
import { SeasonScreen } from './screens/SeasonScreen.js'
import { EpisodeScreen } from './screens/EpisodeScreen.js'
import { DetailScreen } from './screens/DetailScreen.js'
import { AnimeScreen } from './screens/AnimeScreen.js'
import { FilePickerScreen } from './screens/FilePickerScreen.js'
import { StreamScreen } from './screens/StreamScreen.js'
import { useSearch } from './hooks/useSearch.js'
import {
  useStreamSession,
  type NextEpisodeTarget,
  type StreamStartInfo,
  type StreamTeardown,
  type TorrentStreamContext
} from './hooks/useStreamSession.js'
import { usePreferences } from './hooks/usePreferences.js'
import { buildResultRows } from './results.js'
import {
  INITIAL_NAV,
  currentRoute,
  navReducer,
  type AnimeRoute,
  type DetailRoute,
  type NavState,
  type Route,
  type StreamRouteInfo
} from './navigation.js'

/** Detail-card context line for a movie row ("movie · 2023"). */
function movieContext(result: SearchResult | undefined): string {
  if (!result) return 'movie'
  const year = /\b(19\d{2}|20\d{2})\b/.exec(result.title)?.[1]
  return year ? `movie · ${year}` : 'movie'
}

function seasonLabel(ref: SeasonRef, data: SeriesData | null): string {
  if (ref.kind === 'complete') return 'Complete series packs'
  if (ref.kind === 'unsorted') return 'Episodes (no season tag)'
  if (ref.kind === 'season' && data) {
    return ref.season === 0 ? 'Specials' : `Season ${ref.season}`
  }
  return 'Season'
}

function animeKey(anilistId: number): string {
  return `anime:${anilistId}`
}

function detailContextFor(
  route: DetailRoute,
  seriesIndex: Map<string, SeriesData>,
  movieRows: SearchResult[]
): string {
  if (route.source === 'movie') return movieContext(movieRows[route.index])
  const series = route.seriesKey ? seriesIndex.get(route.seriesKey) : null
  if (!series || !route.ref) return 'show'
  const label = seasonLabel(route.ref, series)
  if (route.episode === null || route.episode === undefined) return `${series.show} · ${label}`
  return route.ref.kind === 'season'
    ? `${series.show} · S${pad2(route.ref.season)}E${pad2(route.episode)}`
    : `${series.show} · E${pad2(route.episode)}`
}

function startNav(initialQuery: string): NavState {
  if (initialQuery.trim().length > 0) {
    return {
      ...INITIAL_NAV,
      stack: [{ kind: 'search' }, { kind: 'results', selected: 0 }]
    }
  }
  return INITIAL_NAV
}

export interface AppProps {
  config: TorrentialConfig
  /** The pre-warmed shared WebTorrent client owner (lives for the session). */
  host: EngineHost
  initialQuery: string
  magnetArg?: string
  noPlayer: boolean
  playerOverride?: string
  /** --phone: share the stream to the LAN and skip the desktop player. */
  phone?: boolean
  /** --lan-ip: advertise this LAN address on the QR instead of detecting one. */
  lanIp?: string
  /** --keep: move the streamed file to config.keep_directory on teardown. */
  keep?: boolean
  /** Path the config was loaded from (undefined = default), used by /theme persistence. */
  configFile?: string
  warnings: string[]
  /** Lets cli.ts hook SIGINT into the same teardown path as ctrl+c. */
  onRegisterShutdown: (fn: () => Promise<void>) => void
}

export function App({
  config,
  host,
  initialQuery,
  magnetArg,
  noPlayer,
  playerOverride,
  phone = false,
  lanIp,
  keep = false,
  configFile,
  warnings,
  onRegisterShutdown
}: AppProps): React.ReactElement {
  const [nav, dispatch] = useReducer(navReducer, initialQuery, startNav)
  const route = currentRoute(nav)
  const audio = nav.audio

  const [query, setQuery] = useState(initialQuery)
  const [searchSeq, setSearchSeq] = useState(0)
  const [sessionState, setSessionState] = useState<SessionState>(() => loadState())

  const prefs = usePreferences(config.mode, configFile)
  const mode = prefs.mode
  const { applyThemeCommand, applyModeCommand, setNote, closeThemeList } = prefs

  /* ------------------------------------------------------------------ *
   * Search (no auto-router: the unified results screen is the landing)
   * ------------------------------------------------------------------ */

  const { statuses, allResults, hunting, hunt, resetResults } = useSearch({
    query,
    searchSeq,
    mode,
    config
  })

  /* ------------------------------------------------------------------ *
   * Derived indexes
   * ------------------------------------------------------------------ */

  const seriesIndex = useMemo(() => buildSeriesIndex(allResults), [allResults])
  const movieRows = useMemo(
    () => allResults.filter(r => !r.anime && r.media?.kind === 'movie').sort(bySeeders),
    [allResults]
  )
  const resultRows = useMemo(() => buildResultRows(allResults), [allResults])

  const detailView = useMemo(() => {
    if (route.kind !== 'detail') return null
    if (route.source === 'movie') {
      const torrents = movieRows
      const index = Math.min(route.index, Math.max(0, torrents.length - 1))
      return {
        torrents,
        index,
        contextLabel: movieContext(torrents[index]),
        target: { kind: 'auto' } as StreamTarget,
        resume: null,
        series: null
      }
    }
    const series = route.seriesKey ? (seriesIndex.get(route.seriesKey) ?? null) : null
    if (!series || !route.ref) return null
    let torrents: SearchResult[] = []
    if (route.episode === null || route.episode === undefined) {
      torrents = packsForSeason(series, route.ref)
    } else {
      const bucket =
        route.ref.kind === 'season'
          ? (series.seasons.get(route.ref.season) ?? null)
          : route.ref.kind === 'unsorted'
            ? series.unsorted
            : null
      torrents = bucket ? torrentsForEpisode(bucket, route.episode) : []
    }
    const index = Math.min(route.index, Math.max(0, torrents.length - 1))
    const contextLabel = detailContextFor(route, seriesIndex, movieRows)
    const target: StreamTarget =
      route.episode === null || route.episode === undefined
        ? { kind: 'auto' }
        : {
            kind: 'episode',
            season: route.ref.kind === 'season' ? route.ref.season : null,
            episode: route.episode
          }
    let resume = null
    if (route.episode !== null && route.episode !== undefined && torrents.length > 0) {
      const entry = sessionState.watched[series.key]
      const season = route.ref.kind === 'season' ? route.ref.season : null
      const candidate = torrents[index]
      if (entry && entry.episode === route.episode && entry.season === season && candidate) {
        resume = resumeOffer(entry, candidate.title)
      }
    }
    return { torrents, index, contextLabel, target, resume, series }
  }, [route, movieRows, seriesIndex, sessionState.watched])

  /* ------------------------------------------------------------------ *
   * Stream session: torrent engine or direct HLS, one player path
   * ------------------------------------------------------------------ */

  const nextEpisodeTarget = useCallback((): NextEpisodeTarget | null => {
    if (route.kind !== 'stream' || route.info.mode !== 'torrent') return null
    const info = route.info
    if (!info.seriesKey || info.episode === null || info.episode === undefined) return null
    const series = seriesIndex.get(info.seriesKey)
    if (!series) return null
    const season = info.season ?? null
    const bucket = season === null ? series.unsorted : series.seasons.get(season)
    if (!bucket) return null
    const episodes = [...bucket.episodes.keys()].sort((a, b) => a - b)
    const next = episodes.find(episode => episode > (info.episode as number))
    if (next === undefined) return null
    const best = torrentsForEpisode(bucket, next)[0]
    if (!best) return null
    return {
      label: season === null ? `E${pad2(next)}` : `S${pad2(season)}E${pad2(next)}`,
      title: best.title,
      season,
      episode: next,
      seriesKey: info.seriesKey,
      resolve: async (): Promise<string | null> => {
        if (best.magnet) return best.magnet
        if (best.fetchMagnet) {
          try {
            return await best.fetchMagnet()
          } catch {
            return null
          }
        }
        return best.infoHash ?? null
      }
    }
  }, [route, seriesIndex])

  const handleBegin = useCallback(
    (info: StreamStartInfo): void => {
      const streamRoute: Route = {
        kind: 'stream',
        info:
          info.kind === 'torrent'
            ? {
                mode: 'torrent',
                target: info.target,
                seriesKey: info.context?.seriesKey,
                season: info.context?.season ?? null,
                episode: info.context?.episode ?? null
              }
            : { mode: 'direct', row: info.row }
      }
      dispatch({ type: route.kind === 'stream' ? 'replace' : 'push', route: streamRoute })
      if (info.kind === 'torrent' && info.context?.seriesKey && info.context.episode != null) {
        const { seriesKey, season = null, episode } = info.context
        setSessionState(prev => recordWatched(prev, seriesKey, { season, episode }))
      }
      if (
        info.kind === 'direct' &&
        info.row.anilistId !== undefined &&
        info.row.episodeNumber !== undefined
      ) {
        const key = animeKey(info.row.anilistId)
        const ep = info.row.episodeNumber
        setSessionState(prev => recordWatched(prev, key, { season: null, episode: ep }))
      }
    },
    [route.kind]
  )

  const handleTeardown = useCallback(
    (result: StreamTeardown): void => {
      const streamInfo: StreamRouteInfo | null = route.kind === 'stream' ? route.info : null

      if (result.kind === 'torrent') {
        const ctx: TorrentStreamContext | undefined =
          result.context ??
          (streamInfo?.mode === 'torrent'
            ? { seriesKey: streamInfo.seriesKey, season: streamInfo.season, episode: streamInfo.episode }
            : undefined)
        const finalStats = result.stats

        // Persist the resume point before routing away.
        if (
          ctx?.seriesKey &&
          ctx.episode !== null &&
          ctx.episode !== undefined &&
          finalStats &&
          finalStats.positionSecs !== null &&
          finalStats.positionSecs >= 1
        ) {
          const nextState = recordProgress(sessionState, ctx.seriesKey, {
            season: ctx.season ?? null,
            episode: ctx.episode,
            positionSecs: finalStats.positionSecs,
            durationSecs: finalStats.durationSecs,
            torrent: finalStats.title,
            fileName: finalStats.fileName
          })
          if (nextState !== sessionState) {
            saveState(nextState)
            setSessionState(nextState)
          }
        }

        if (result.finished && ctx?.seriesKey && ctx.episode != null) {
          const series = seriesIndex.get(ctx.seriesKey)
          const season = ctx.season ?? null
          const bucket = series
            ? season === null
              ? series.unsorted
              : (series.seasons.get(season) ?? null)
            : null
          const plan = planPlaybackReturn({
            finished: true,
            last: { seriesKey: ctx.seriesKey, season, episode: ctx.episode },
            seriesKey: series?.key ?? null,
            episodes: bucket ? [...bucket.episodes.keys()] : null,
            gridSeason: season
          })
          if (series && bucket && plan.toEpisodes && plan.cursorEpisode !== null) {
            const ref: SeasonRef =
              season === null ? { kind: 'unsorted' } : { kind: 'season', season }
            const rows = buildEpisodeRows(bucket)
            const selected = Math.max(0, rows.findIndex(row => row.episode === plan.cursorEpisode))
            dispatch({
              type: 'rewindTo',
              kind: 'episodes',
              patch: { seriesKey: series.key, ref, selected, note: plan.note }
            })
            return
          }
        }
        dispatch({ type: 'pop' })
        return
      }

      // ── direct stream ended ──
      const row = result.row
      const anilistId = row.anilistId
      if (anilistId !== undefined && row.episodeNumber !== undefined) {
        const key = animeKey(anilistId)
        if (result.elapsedSecs >= 1) {
          const duration = row.episodeDurationSecs ?? null
          const positionSecs =
            duration !== null ? Math.min(result.elapsedSecs, duration) : result.elapsedSecs
          const nextState = recordProgress(sessionState, key, {
            season: null,
            episode: row.episodeNumber,
            positionSecs,
            durationSecs: duration,
            torrent: key,
            fileName: `${row.title} E${pad2(row.episodeNumber)}`
          })
          if (nextState !== sessionState) {
            saveState(nextState)
            setSessionState(nextState)
          }
        }
        if (result.finished) {
          const data = cachedAnimeEpisodes(anilistId)
          const next =
            data !== null
              ? nextAnimeEpisodeNumber(data, result.audio, row.episodeNumber)
              : null
          if (next !== null) {
            dispatch({
              type: 'rewindTo',
              kind: 'anime',
              patch: {
                focusEpisode: next,
                preferredProvider: row.animeProvider,
                note: `finished E${pad2(row.episodeNumber)} — next up E${pad2(next)} · ⏎ to play`,
                busy: false
              }
            })
            return
          }
          dispatch({
            type: 'rewindTo',
            kind: 'anime',
            patch: {
              focusEpisode: row.episodeNumber,
              preferredProvider: row.animeProvider,
              note: `finished E${pad2(row.episodeNumber)} — last episode here · b for results`,
              busy: false
            }
          })
          return
        }
      }
      dispatch({ type: 'pop' })
    },
    [route, seriesIndex, sessionState]
  )

  const stream = useStreamSession({
    config,
    host,
    noPlayer,
    playerOverride,
    phone,
    lanIp,
    keep,
    nextEpisode: nextEpisodeTarget,
    onBegin: handleBegin,
    onTeardown: handleTeardown
  })
  const {
    stats,
    player,
    phone: phoneShare,
    togglePhoneShare,
    cyclePhoneAddress,
    keepNote,
    clearKeepNote,
    beginStream,
    beginDirectStream,
    teardownStream,
    selectFile,
    shutdown
  } = stream

  /* Persist history / last-watched. Failures are logged and ignored. */
  useEffect(() => {
    saveState(sessionState)
  }, [sessionState])

  /* ------------------------------------------------------------------ *
   * Navigation handlers
   * ------------------------------------------------------------------ */

  const submitSearch = useCallback(
    (text: string): void => {
      const trimmed = text.trim()
      if (trimmed.length === 0) return
      const cmd = parseSlashCommand(trimmed)
      if (cmd?.kind === 'theme') {
        applyThemeCommand(cmd.arg)
        return
      }
      if (cmd?.kind === 'mode') {
        applyModeCommand(cmd.arg)
        return
      }
      if (cmd?.kind === 'unknown') {
        setNote({
          kind: 'err',
          text: `unknown command "/${cmd.name}" — try /theme <name> or /mode <auto|tv|movies>`
        })
        return
      }
      const torrentId = looksLikeTorrentId(trimmed)
      if (torrentId) {
        clearKeepNote()
        setNote(null)
        closeThemeList()
        beginStream(torrentId)
        return
      }
      clearKeepNote()
      setNote(null)
      closeThemeList()
      resetResults()
      setQuery(trimmed)
      setSearchSeq(seq => seq + 1)
      setSessionState(prev => pushHistory(prev, trimmed))
      dispatch({
        type: 'reset',
        stack: [{ kind: 'search' }, { kind: 'results', selected: 0 }]
      })
    },
    [
      applyModeCommand,
      applyThemeCommand,
      beginStream,
      clearKeepNote,
      closeThemeList,
      resetResults,
      setNote
    ]
  )

  const pickResult = useCallback(
    (row: ReturnType<typeof buildResultRows>[number]): void => {
      if (row.kind === 'anime') {
        const id = row.result.anilistId
        if (id === undefined) return
        const watched = lastWatchedFor(sessionState, animeKey(id))
        dispatch({
          type: 'push',
          route: {
            kind: 'anime',
            anilistId: id,
            title: row.result.title,
            selected: 0,
            focusEpisode: watched?.episode
          }
        })
        return
      }
      if (row.kind === 'series') {
        dispatch({
          type: 'push',
          route: { kind: 'seasons', seriesKey: row.summary.key, selected: 0 }
        })
        return
      }
      const index = Math.max(0, movieRows.findIndex(r => r.id === row.result.id))
      dispatch({
        type: 'push',
        route: { kind: 'detail', source: 'movie', index }
      })
    },
    [movieRows, sessionState]
  )

  const pickSeason = useCallback(
    (ref: SeasonRef): void => {
      if (route.kind !== 'seasons') return
      const series = seriesIndex.get(route.seriesKey)
      if (!series) return
      dispatch({
        type: 'push',
        route: { kind: 'episodes', seriesKey: series.key, ref, selected: 0 }
      })
      if (ref.kind === 'season') {
        const packs = packsForSeason(series, ref)
        const bucket = series.seasons.get(ref.season)
        const episodes = bucket ? bucket.episodes.size : 0
        if (packs.length === 0 || episodes < 2) {
          hunt(
            `season:${series.key}:${ref.season}`,
            seasonQueries(series.show, ref.season),
            `hunting ${ref.season === 0 ? 'specials' : `season ${ref.season}`} packs for ${series.show}`
          )
        }
      }
    },
    [route, seriesIndex, hunt]
  )

  const pickEpisode = useCallback(
    (row: EpisodeRow): void => {
      if (route.kind !== 'episodes') return
      const series = seriesIndex.get(route.seriesKey)
      if (!series) return
      dispatch({
        type: 'push',
        route: {
          kind: 'detail',
          source: 'series',
          seriesKey: series.key,
          ref: route.ref,
          episode: row.episode,
          index: 0
        }
      })
      const season = route.ref.kind === 'season' ? route.ref.season : null
      const torrents = row.torrents.length + row.ranges.length
      if (torrents < 3) {
        hunt(
          `ep:${series.key}:${season ?? 'x'}:${row.episode}`,
          episodeQueries(series.show, season, row.episode),
          season === null
            ? `hunting episode ${row.episode} of ${series.show}`
            : `hunting S${pad2(season)}E${pad2(row.episode)} of ${series.show}`
        )
      }
    },
    [route, seriesIndex, hunt]
  )

  const pickPack = useCallback(
    (pack: SearchResult): void => {
      if (route.kind !== 'episodes') return
      const series = seriesIndex.get(route.seriesKey)
      if (!series) return
      const packs = packsForSeason(series, route.ref)
      const index = Math.max(0, packs.findIndex(p => p.id === pack.id))
      dispatch({
        type: 'push',
        route: {
          kind: 'detail',
          source: 'series',
          seriesKey: series.key,
          ref: route.ref,
          episode: null,
          index
        }
      })
    },
    [route, seriesIndex]
  )

  const streamResult = useCallback(
    (
      result: SearchResult,
      magnet: string,
      target: StreamTarget,
      startAtSecs: number | null = null
    ): void => {
      let context: TorrentStreamContext | undefined
      if (route.kind === 'detail' && route.source === 'series' && route.seriesKey) {
        context = {
          seriesKey: route.seriesKey,
          season: route.ref?.kind === 'season' ? route.ref.season : null,
          episode: route.episode ?? null
        }
      }
      beginStream(result.magnet ?? magnet, target, startAtSecs, context)
    },
    [route, beginStream]
  )

  const pickAnime = useCallback(
    async (
      anime: AnimeRoute,
      entry: AnimeEpisodeEntry,
      provider: string,
      startAtSecs: number | null
    ): Promise<void> => {
      dispatch({ type: 'setBusy', busy: true })
      dispatch({ type: 'setNote', text: null })
      const row = await resolveAnimeStream({
        anilistId: anime.anilistId,
        title: anime.title,
        episode: entry.number,
        episodeTitle: entry.title,
        audio,
        provider,
        timeoutMs: config.search_timeout * 1000
      })
      if (row.streamError) {
        dispatch({ type: 'setBusy', busy: false })
        dispatch({ type: 'setNote', text: `error: ${oneLine(row.streamError)}` })
        return
      }
      dispatch({
        type: 'rewindTo',
        kind: 'anime',
        patch: { busy: false, preferredProvider: provider }
      })
      beginDirectStream(row, startAtSecs)
    },
    [audio, beginDirectStream, config.search_timeout]
  )

  const pickFile = useCallback(
    (fileIndex: number): void => {
      selectFile(fileIndex)
    },
    [selectFile]
  )

  /* ------------------------------------------------------------------ *
   * Global shutdown (ctrl+c in-TUI + SIGINT from cli.ts)
   * ------------------------------------------------------------------ */

  useEffect(() => {
    onRegisterShutdown(shutdown)
  }, [onRegisterShutdown, shutdown])

  useInput((input, key) => {
    if (key.ctrl && (input === 'c' || input === '\x03')) {
      void shutdown()
    }
  })

  /* Boot: --magnet skips straight to the stream */
  useEffect(() => {
    if (magnetArg) beginStream(magnetArg)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const goBack = useCallback(() => dispatch({ type: 'pop' }), [])

  /* ------------------------------------------------------------------ *
   * Breadcrumbs for every route (one stack → where you are)
   * ------------------------------------------------------------------ */

  const crumbs = useMemo(() => {
    const parts: string[] = []
    for (const r of nav.stack) {
      if (r.kind === 'search') parts.push('search')
      else if (r.kind === 'results') parts.push('results')
      else if (r.kind === 'seasons') parts.push(seriesIndex.get(r.seriesKey)?.show ?? 'show')
      else if (r.kind === 'episodes') {
        const series = seriesIndex.get(r.seriesKey) ?? null
        parts.push(`${series?.show ?? 'show'} · ${seasonLabel(r.ref, series)}`)
      } else if (r.kind === 'detail') {
        parts.push(detailContextFor(r, seriesIndex, movieRows))
      } else if (r.kind === 'anime') parts.push(r.title)
      else if (r.kind === 'stream') parts.push('stream')
    }
    return parts
  }, [nav.stack, seriesIndex, movieRows])

  const searchScreen = (
    <SearchScreen
      crumbs={['search']}
      initialQuery={query}
      onSubmit={submitSearch}
      warnings={warnings}
      history={sessionState.history}
      keepNote={keepNote}
      themeNote={prefs.note}
      showThemeList={prefs.showThemeList}
      themeCursor={prefs.themeCursor}
      onThemeCursor={prefs.setThemeCursor}
      onThemePick={prefs.applyThemeById}
      onThemeClose={prefs.closeThemeList}
    />
  )

  switch (route.kind) {
    case 'search':
      return searchScreen

    case 'results':
      return (
        <ResultsScreen
          query={query}
          mode={mode}
          rows={resultRows}
          statuses={statuses}
          crumbs={crumbs}
          selected={Math.min(route.selected, Math.max(0, resultRows.length - 1))}
          onSelected={index => dispatch({ type: 'select', index })}
          onPick={pickResult}
          onBack={goBack}
          keepNote={keepNote}
        />
      )

    case 'seasons': {
      const series = seriesIndex.get(route.seriesKey) ?? null
      if (!series) return searchScreen
      const seasonRows = buildSeasonRows(series)
      return (
        <SeasonScreen
          crumbs={crumbs}
          show={series.show}
          rows={seasonRows}
          hunting={hunting}
          selected={Math.min(route.selected, Math.max(0, seasonRows.length - 1))}
          onSelected={index => dispatch({ type: 'select', index })}
          onPick={pickSeason}
          onBack={goBack}
        />
      )
    }

    case 'episodes': {
      const series = seriesIndex.get(route.seriesKey) ?? null
      if (!series) return searchScreen
      const season = seasonLabel(route.ref, series)
      const bucket =
        route.ref.kind === 'season'
          ? (series.seasons.get(route.ref.season) ?? null)
          : route.ref.kind === 'unsorted'
            ? series.unsorted
            : null
      const episodeRows = bucket ? buildEpisodeRows(bucket) : []
      const seasonPacks = packsForSeason(series, route.ref)
      const flatLength = episodeRows.length + seasonPacks.length
      const watched = lastWatchedFor(sessionState, series.key)
      let resumeEpisode: number | null = null
      if (watched) {
        if (route.ref.kind === 'season' && watched.season === route.ref.season) {
          resumeEpisode = watched.episode
        } else if (route.ref.kind === 'unsorted' && watched.season === null) {
          resumeEpisode = watched.episode
        }
      }
      return (
        <EpisodeScreen
          crumbs={crumbs}
          note={route.note ?? null}
          show={series.show}
          label={season}
          rows={episodeRows}
          packs={seasonPacks}
          hunting={hunting}
          resumeEpisode={resumeEpisode}
          selected={Math.min(route.selected, Math.max(0, flatLength - 1))}
          onSelected={index => dispatch({ type: 'select', index })}
          onPickEpisode={pickEpisode}
          onPickPack={pickPack}
          onBack={goBack}
        />
      )
    }

    case 'detail': {
      if (!detailView) {
        return searchScreen
      }
      return (
        <DetailScreen
          crumbs={crumbs}
          torrents={detailView.torrents}
          index={detailView.index}
          onIndex={index => dispatch({ type: 'setDetailIndex', index })}
          contextLabel={detailView.contextLabel}
          target={detailView.target}
          onStream={streamResult}
          resume={detailView.resume}
          hunting={hunting}
          onBack={goBack}
        />
      )
    }

    case 'anime': {
      const key = animeKey(route.anilistId)
      return (
        <AnimeScreen
          crumbs={crumbs}
          anilistId={route.anilistId}
          title={route.title}
          audio={audio}
          focusEpisode={route.focusEpisode}
          preferredProvider={route.preferredProvider}
          note={route.note ?? null}
          busy={route.busy === true}
          resumeForEpisode={episode => {
            const watched = lastWatchedFor(sessionState, key)
            if (!watched || watched.episode !== episode) return null
            const offer = resumeOffer(watched, key)
            return offer ? offer.positionSecs : null
          }}
          onToggleAudio={() => dispatch({ type: 'toggleAudio' })}
          onPick={(entry, provider, startAtSecs) => {
            void pickAnime(route, entry, provider, startAtSecs)
          }}
          onBack={goBack}
        />
      )
    }

    case 'stream': {
      const showPicker =
        stats !== null &&
        stats.awaitingFile &&
        stats.files !== undefined &&
        stats.files.length > 0 &&
        stats.phase === 'picking'
      if (showPicker && stats) {
        let wanted: { season: number | null; episode: number } | null = null
        for (let i = nav.stack.length - 1; i >= 0; i--) {
          const r = nav.stack[i]
          if (r?.kind === 'detail' && r.source === 'series' && r.episode != null && r.ref) {
            wanted = {
              season: r.ref.kind === 'season' ? r.ref.season : null,
              episode: r.episode
            }
            break
          }
        }
        return (
          <FilePickerScreen
            crumbs={crumbs}
            stats={stats}
            wanted={wanted}
            onPick={pickFile}
            onCancel={() => void teardownStream()}
          />
        )
      }
      return (
        <StreamScreen
          crumbs={crumbs}
          stats={stats}
          player={player}
          phone={phoneShare}
          onTogglePhone={togglePhoneShare}
          onCycleAddress={cyclePhoneAddress}
          keepCache={config.keep_cache}
          keepDir={keep ? config.keep_directory : null}
          onStop={() => void teardownStream()}
        />
      )
    }
  }
}
