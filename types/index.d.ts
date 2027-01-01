export type StatusSnapshot = {
  percent: number | null
  costUsd: number | null
}

export type AgentRow = {
  id: string
  type: string
  description: string
  /** The latest progress summary. */
  activity: string
  status: string
  model: string | null
  tokens: number
}

export type PullRequest = {
  /** The branch it was looked up on; dropped once the session is on another. */
  branch: string
  number: number
  url: string
  /** `OPEN`, `MERGED` or `CLOSED`. */
  state: string
  isDraft: boolean
  checks: 'pass' | 'fail' | 'pending' | 'none'
}

declare module 'claude-code' {
  interface PluginState {
    'desktop-status-line': {
      snapshot: StatusSnapshot | null
      /** Cost of the last main-loop turn, subagents included. */
      lastTurnUsd: number | null
      /** What the agents panel lists, kept after the engine drops an agent. */
      agentRows: AgentRow[]
      /** The current branch's pull requests, newest first. */
      prs: PullRequest[]
      /** Session cost when the current main-loop turn started; null between turns. */
      turnStartUsd: number | null
      /** The session the rest of the state belongs to. */
      sessionId: string | null
      /** The sidebar title, which is also the name other sessions message this one by. */
      title: string | null
    }
  }
}
