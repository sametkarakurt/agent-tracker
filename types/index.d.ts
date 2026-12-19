export type SpanKind = 'agent' | 'chat' | 'tool'
export type SpanStatus = 'running' | 'ok' | 'error' | 'denied' | 'cancelled'

export type SpanTokens = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** One unit of work: an agent's run (invoke_agent), a model request (chat) or a tool call. */
export type Span = {
  id: string
  parentId?: string
  kind: SpanKind
  /** The tool's or the agent type's name. */
  name: string
  /** The loop it ran in; absent for the main session. */
  agentId?: string
  /** For an Agent tool call: the subagent it started. */
  childAgentId?: string
  start: number
  end?: number
  status: SpanStatus
  model?: string
  tokens?: SpanTokens
  input?: string
  output?: string
  /** A one-line summary for the waterfall row. */
  summary?: string
}

/** One request of the person's, from prompt to answer, and all it caused. */
export type Trace = {
  id: string
  prompt: string
  cwd: string
  start: number
  end?: number
  spans: Span[]
}

export type Tab = 'overview' | 'graph' | 'traces' | 'models' | 'tools'

export type View = {
  tab: Tab
  traceId?: string
  spanId?: string
  /** The trace the Graf tab shows; absent, the latest. */
  graphId?: string
}

export type ProjectInfo = {
  cwd: string
}

declare module 'claude-code' {
  interface PluginState {
    'agent-tracker': {
      traces: Shaped<Trace[]>
      view: Shaped<View>
      sessionCostUsd: number | null
      session: Shaped<ProjectInfo | null>
    }
  }
}
