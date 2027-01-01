import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register } from 'claude-code'

import type { AgentRow, PullRequest, StatusSnapshot } from '../types'

const snapshot = atom({ plugin: 'desktop-status-line', key: 'snapshot' } as const, null)
const lastTurnUsd = atom({ plugin: 'desktop-status-line', key: 'lastTurnUsd' } as const, null)
// Kept in state, not a variable, so a reload mid-turn still prices that turn.
const turnStartUsd = atom({ plugin: 'desktop-status-line', key: 'turnStartUsd' } as const, null)
const sessionId = atom({ plugin: 'desktop-status-line', key: 'sessionId' } as const, null)
const sessionTitle = atom({ plugin: 'desktop-status-line', key: 'title' } as const, null)

const agentRows = atom({ plugin: 'desktop-status-line', key: 'agentRows' } as const, [])
const pullRequests = atom({ plugin: 'desktop-status-line', key: 'prs' } as const, [])

const AGENTS_PANE = 'agents'

const ACTIVE = new Set(['pending', 'running', 'waiting'])

const CYAN = '#0891b2'

const ENDED = new Set(['completed', 'failed', 'killed'])

/** The branch's newest pull requests drawn; older ones are rarely wanted. */
const PR_LIMIT = 5

const PR_ICON = '⇄'

/** Read from the end of the transcript: `$.fs.read` refuses over 4 MiB, and titles are rewritten often. */
const TITLE_TAIL_BYTES = 512 * 1024

/** Matches the CLI script: default below 50%, yellow from 50%, red from 75%. */
function contextColor(pct: number): 'warning' | 'error' | undefined {
  if (pct >= 75) {
    return 'error'
  }

  return pct >= 50 ? 'warning' : undefined
}

/**
 * The newest title entry in a transcript's JSONL.
 *
 * - The app writes `custom-title` entries, the engine `ai-title`; a custom one wins.
 */
function lastTitle(text: string): string | null {
  for (const type of ['custom-title', 'ai-title']) {
    const at = text.lastIndexOf(`"type":"${type}"`)
    if (at === -1) {
      continue
    }

    const start = text.lastIndexOf('\n', at) + 1
    const end = text.indexOf('\n', at)
    try {
      const entry = JSON.parse(text.slice(start, end === -1 ? undefined : end))
      const title = entry.customTitle ?? entry.aiTitle ?? entry.title
      if (typeof title === 'string' && title.trim()) {
        return title.trim()
      }
    } catch {
      // A torn last line; try the other type.
    }
  }

  return null
}

async function refreshTitle($: EngineInterface): Promise<void> {
  let text: string
  try {
    const { transcriptPath } = await $.session.info()
    if (!transcriptPath) {
      return
    }

    const { size } = await $.fs.stat(transcriptPath)
    text = await $.fs.read(transcriptPath, { offset: Math.max(0, size - TITLE_TAIL_BYTES), length: TITLE_TAIL_BYTES })
  } catch {
    // No transcript yet.
    return
  }

  const title = lastTitle(text)
  if (title !== null) {
    await update($, sessionTitle, () => title)
  }
}

/** `/clear` and resume change the session id and keep the state: drop what belonged to the old one. */
async function resetOnNewSession($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  const previous = await read($, sessionId)
  if (previous === id) {
    return
  }

  if (previous !== null) {
    await update($, sessionTitle, () => null)
    await update($, lastTurnUsd, () => null)
    await update($, agentRows, () => [])
    await update($, pullRequests, () => [])
  }

  await update($, sessionId, () => id)
}

async function gitBranch($: EngineInterface): Promise<string | null> {
  try {
    const { exitCode, stdout } = await $.process.run(
      ['git', '--no-optional-locks', 'branch', '--show-current'],
      { timeoutMs: 3000 },
    )

    return exitCode === 0 && stdout.trim() ? stdout.trim() : null
  } catch {
    return null
  }
}

async function sessionCost($: EngineInterface): Promise<number | null> {
  return (await $.session.usage()).cost?.usd ?? null
}

// The newest lookup of each kind: a slow older answer must not land after it. A reload may restart these.
let agentsLookup = 0
let prLookup = 0

/** The list drops an agent some time after it ends, so rows are kept in state. */
async function refreshAgents($: EngineInterface): Promise<void> {
  const lookup = ++agentsLookup
  let listed: AgentInfo[]
  try {
    listed = await $.agent.list()
  } catch {
    // Keep the last known rows.
    return
  }

  if (lookup === agentsLookup) {
    await update($, agentRows, prev => mergeRows(prev, listed))
  }
}

function toRow(agent: AgentInfo): AgentRow {
  return {
    id: agent.id,
    type: agent.type,
    description: agent.description,
    activity: agent.label,
    status: agent.status,
    model: agent.model ?? null,
    tokens: agent.tokenCount,
  }
}

/** Newest first. One the engine no longer lists has ended. */
function mergeRows(prev: AgentRow[], listed: AgentInfo[]): AgentRow[] {
  const byId = new Map(listed.map(agent => [agent.id, toRow(agent)]))
  const known = new Set(prev.map(row => row.id))
  const fresh = [...byId.values()].filter(row => !known.has(row.id)).reverse()
  const kept = prev.map(
    row => byId.get(row.id) ?? (ENDED.has(row.status) ? row : { ...row, status: 'completed' }),
  )

  return [...fresh, ...kept]
}

function agentMark(status: string): { mark: string; color?: 'success' | 'error' | 'warning' } {
  if (status === 'completed') {
    return { mark: '✓', color: 'success' }
  }

  if (status === 'failed' || status === 'killed') {
    return { mark: '✗', color: 'error' }
  }

  return ACTIVE.has(status) ? { mark: '▶', color: 'warning' } : { mark: '…' }
}

const FAILED_CHECKS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])

/** Rolls up `gh`'s check runs (`status`, `conclusion`) and commit statuses (`state`). */
function checkSummary(rollup: { status?: string; conclusion?: string; state?: string }[]): PullRequest['checks'] {
  if (rollup.length === 0) {
    return 'none'
  }

  if (rollup.some(c => FAILED_CHECKS.has(c.conclusion || c.state || ''))) {
    return 'fail'
  }

  const isPending = rollup.some(
    c => (c.status !== undefined && c.status !== 'COMPLETED') || c.state === 'PENDING' || c.state === 'EXPECTED',
  )

  return isPending ? 'pending' : 'pass'
}

type GhPullRequest = {
  number: number
  url: string
  state: string
  isDraft: boolean
  statusCheckRollup?: { status?: string; conclusion?: string; state?: string }[]
}

/**
 * The current branch's pull requests, newest first, in every state; none without `gh`, a GitHub remote or a PR.
 *
 * - A failed lookup (offline, timeout, rate limit) keeps the last answer for the same branch.
 */
async function refreshPr($: EngineInterface): Promise<void> {
  const lookup = ++prLookup
  // The terminal draws nothing here, so it makes no calls to GitHub.
  const surfaces = await $.session.surfaces()
  if (surfaces.length > 0 && surfaces.every(surface => surface === 'terminal')) {
    return
  }

  const branch = await gitBranch($)
  let found: PullRequest[] = []
  // A failed lookup keeps the last answer, if it was for this branch.
  let isFailed = false
  try {
    if (branch !== null) {
      const { exitCode, stdout } = await $.process.run(
        [
          'gh', 'pr', 'list', '--head', branch, '--state', 'all', '--limit', String(PR_LIMIT),
          '--json', 'number,url,state,isDraft,statusCheckRollup',
        ],
        { timeoutMs: 8000 },
      )
      if (exitCode === 0) {
        const listed: GhPullRequest[] = JSON.parse(stdout)
        found = listed
          .map(pr => ({
            branch,
            number: pr.number,
            url: pr.url,
            state: pr.state,
            isDraft: pr.isDraft,
            checks: checkSummary(pr.statusCheckRollup ?? []),
          }))
          .sort((a, b) => b.number - a.number)
      } else {
        isFailed = true
      }
    }
  } catch {
    isFailed = true
  }

  if (lookup !== prLookup) {
    return
  }

  await update($, pullRequests, prev => {
    if (!isFailed) {
      return found
    }

    return prev.length > 0 && prev[0].branch === branch ? prev : []
  })
}

type PrColor = 'success' | 'error' | 'warning' | 'merged' | 'inactive'

/** Grey for a draft, green for ready, purple for merged, red for closed. */
function prColor(pr: PullRequest): PrColor {
  if (pr.state === 'MERGED') {
    return 'merged'
  }

  if (pr.state === 'CLOSED') {
    return 'error'
  }

  return pr.isDraft ? 'inactive' : 'success'
}

/** Checks matter only while the pull request is open. */
function checkMark(pr: PullRequest): { mark: string; color: PrColor } | null {
  if (pr.state !== 'OPEN') {
    return null
  }

  if (pr.checks === 'fail') {
    return { mark: '✗', color: 'error' }
  }

  if (pr.checks === 'pending') {
    return { mark: '…', color: 'warning' }
  }

  return pr.checks === 'pass' ? { mark: '✓', color: 'success' } : null
}

/** Background agents can finish while the main loop is idle; recheck only while any run. */
async function pollRunningAgents($: EngineInterface): Promise<void> {
  const rows = await read($, agentRows)
  if (rows.some(row => ACTIVE.has(row.status))) {
    await refreshAgents($)
  }
}

async function refresh($: EngineInterface): Promise<void> {
  await resetOnNewSession($)
  const [usage] = await Promise.all([$.session.usage(), refreshAgents($)])
  const next: StatusSnapshot = {
    percent: usage.context.percent ?? null,
    costUsd: usage.cost?.usd ?? null,
  }

  await update($, snapshot, () => next)
}

async function recordTurnCost($: EngineInterface, startUsd: number | null): Promise<void> {
  const endUsd = await sessionCost($)
  if (startUsd === null || endUsd === null) {
    return
  }

  await update($, lastTurnUsd, () => Math.max(0, endUsd - startUsd))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await refresh($)
    await refreshTitle($)
    $.clock.every(5000, () => void pollRunningAgents($))
    // Checks finish on GitHub's time, not the session's.
    $.clock.every(60_000, () => void refreshPr($))
    $.clock.after(0, () => void refreshPr($))

    return result
  })

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    const id = result.deny === undefined ? result.agentId : undefined
    if (id === undefined) {
      return result
    }

    // A row from the spawn itself, so the count holds even if the list cannot be read.
    // A resumed agent keeps its id and so its row.
    const row: AgentRow = {
      id,
      type: e.subagentType,
      description: e.description,
      activity: '',
      status: 'running',
      model: result.model ?? null,
      tokens: 0,
    }
    await update($, agentRows, prev => (prev.some(r => r.id === id) ? prev : [row, ...prev]))
    await refreshAgents($)

    return result
  }).catch(($, e, next) => next(e)) // A counting failure never blocks the spawn.

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await resetOnNewSession($)
      const startUsd = await sessionCost($)
      await update($, turnStartUsd, () => startUsd)
      // The app titles a session after its first prompt, and a rename can land at any time.
      await refreshTitle($)
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)

    if (e.agentId === undefined) {
      await refresh($)
    }

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined) {
      await recordTurnCost($, await read($, turnStartUsd))
      await update($, turnStartUsd, () => null)
      await refreshTitle($)
    }

    await refresh($)

    // Not awaited: the turn does not wait on GitHub.
    if (e.agentId === undefined) {
      $.clock.after(0, () => void refreshPr($))
    }

    return result
  })

  // The hint line under the prompt; the app draws no frame around it.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    // The terminal already has the real status line.
    if (e.surface === 'terminal') {
      return next(e)
    }

    const s = await read($, snapshot)
    if (s === null) {
      return next(e)
    }

    const lastTurn = await read($, lastTurnUsd)
    const rows = await read($, agentRows)
    const title = await read($, sessionTitle)
    const prs = await read($, pullRequests)
    const { Box, Button, Link, Text } = $.ui.resolve(e)

    const text = (content: JSX.Element | string, color?: string) => (
      <Text mono size="caption" color={color}>
        {content}
      </Text>
    )
    const parts: JSX.Element[] = []

    // A plain Button holding a Box draws without button chrome. It takes no `label`,
    // which the desktop draws in place of the content.
    if (title !== null) {
      parts.push(
        <Button
          plain
          key="copy-title"
          onPress={async press => {
            const { isCopied } = await $.ui.copy({ text: title, surface: press.surface })
            $.ui.toast(isCopied ? 'Session name copied' : 'Could not copy the session name')
          }}
        >
          <Box>
            <Text mono size="caption" weight="semibold">
              {title}
            </Text>
          </Box>
        </Button>,
      )
    }

    // The desktop draws this site's buttons ahead of everything else, so the two buttons
    // come first, with no separator between them.
    if (rows.length > 0) {
      const running = rows.filter(row => ACTIVE.has(row.status)).length
      parts.push(
        <Button plain key="agents" onPress={() => $.ui.open({ id: AGENTS_PANE, title: 'Agents' })}>
          <Box gap={1}>
            {text(`🤖 ${rows.length}`)}
            {running > 0 ? text(`▶${running}`, CYAN) : null}
          </Box>
        </Button>,
      )
    }

    const buttons = parts.length

    if (prs.length > 0) {
      parts.push(
        <Box gap={1}>
          {prs.map(pr => {
            const check = checkMark(pr)

            return (
              <Box key={`pr-${pr.number}`}>
                <Text mono size="caption" color={prColor(pr)}>
                  <Link href={pr.url} label={`${PR_ICON} #${pr.number}`} />
                </Text>
                {check === null ? null : text(check.mark, check.color)}
              </Box>
            )
          })}
        </Box>,
      )
    }

    if (s.percent === null) {
      parts.push(text(<Text dimColor>…%</Text>))
    } else {
      const pct = Math.min(100, Math.round(s.percent))
      parts.push(text(`${pct}%`, contextColor(pct)))
    }

    // Session total, then what the last turn cost.
    if (s.costUsd !== null) {
      parts.push(
        <Box gap={1}>
          {text(`$${s.costUsd.toFixed(2)}`)}
          {lastTurn === null ? null : text('|')}
          {lastTurn === null ? null : text(<Text dimColor>${lastTurn.toFixed(2)}</Text>)}
        </Box>,
      )
    }

    return (
      <Box flexWrap="wrap" alignItems="center" columnGap={1}>
        {/* The app's own hint stays in front. With none, this line takes the site over other mods. */}
        {e.props.hint ? await next(e) : null}
        {parts.flatMap((part, i) => (i === 0 || i < buttons ? [part] : [text('|'), part]))}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: AGENTS_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const rows = await read($, agentRows)

    return (
      <Box flexDirection="column" gap={1}>
        {rows.length === 0 ? <Text dimColor>No agents yet.</Text> : null}
        {rows.map(row => {
          const { mark, color } = agentMark(row.status)
          const facts = [row.type, row.model, `${Math.round(row.tokens / 1000)}k tokens`].filter(Boolean)

          return (
            <Box flexDirection="column">
              <Text>
                <Text color={color}>{mark}</Text> {row.description}
              </Text>
              <Text dimColor>{facts.join(' | ')}</Text>
              {row.activity && row.activity !== row.description ? <Text dimColor>{row.activity}</Text> : null}
            </Box>
          )
        })}
      </Box>
    )
  })
}
