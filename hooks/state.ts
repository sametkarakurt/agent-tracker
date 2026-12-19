import type { Span, Trace } from '../types'

export const MAX_TRACES = 25
export const MAX_SPANS = 600
export const MAX_TEXT = 2000
export const STORE_TRACES = 15
export const STORE_TEXT = 300

export const storeKey = (cwd: string) => `traces:${cwd}`

export const clip = (text: string, max = MAX_TEXT) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text

export const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, ' ').trim(), max)

export const fmt = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${(n / 1000).toFixed(1)}k`
      : String(Math.round(n))

export const dur = (ms: number) =>
  ms < 1000
    ? `${Math.round(ms)}ms`
    : ms < 60_000
      ? `${(ms / 1000).toFixed(2)}s`
      : `${(ms / 60_000).toFixed(2)}dk`

export const clockOf = (ms: number) => {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')

  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
}

export const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path

export const shortId = (id: string) => id.replace(/[^a-zA-Z0-9]/g, '').slice(-8)

export const tokensOf = (s: Span) =>
  s.tokens ? s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheWrite : 0

const DETAIL_KEYS = ['command', 'file_path', 'pattern', 'description', 'url', 'query', 'path', 'skill', 'prompt']

/** A one-line summary of a tool call's arguments. */
export const summaryOf = (args: Record<string, unknown>, root?: string) => {
  for (const key of DETAIL_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') {
      const text = root && value.startsWith(`${root}/`) ? value.slice(root.length + 1) : value

      return oneLine(text, 140)
    }
  }

  return ''
}

const HIDDEN_ARGS = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])

/** The tool's own arguments, as JSON. */
export const inputOf = (args: Record<string, unknown>) => {
  const own: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (!HIDDEN_ARGS.has(key)) {
      own[key] = value
    }
  }
  try {
    return clip(JSON.stringify(own, null, 2))
  } catch {
    return ''
  }
}

/** The latest trace still running, else the latest. */
export const currentTrace = (list: readonly Trace[]) => {
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]
    if (t && t.end === undefined) {
      return t
    }
  }

  return list[list.length - 1]
}

/** The newest span, across traces, that matches. */
export const findSpan = (list: readonly Trace[], match: (s: Span) => boolean) => {
  for (let i = list.length - 1; i >= 0; i--) {
    const trace = list[i]
    if (!trace) {
      continue
    }
    for (let j = trace.spans.length - 1; j >= 0; j--) {
      const span = trace.spans[j]
      if (span && match(span)) {
        return { trace, span }
      }
    }
  }

  return undefined
}

/** The open run (invoke_agent span) of a loop: main's when `agentId` is absent. */
export const openRun = (list: readonly Trace[], agentId: string | undefined) =>
  findSpan(list, s => s.kind === 'agent' && s.agentId === agentId && s.end === undefined)

export const withSpan = (list: Trace[], traceId: string, span: Span): Trace[] =>
  list.map(t => (t.id === traceId ? { ...t, spans: [...t.spans, span].slice(-MAX_SPANS) } : t))

export const patchSpan = (list: Trace[], spanId: string, patch: (s: Span) => Span): Trace[] =>
  list.map(t =>
    t.spans.some(s => s.id === spanId)
      ? { ...t, spans: t.spans.map(s => (s.id === spanId ? patch(s) : s)) }
      : t,
  )

/** A trace cut down to what is worth keeping across sessions. */
export const forStore = (t: Trace): Trace => ({
  ...t,
  spans: t.spans.map(s => ({
    ...s,
    input: s.input === undefined ? undefined : clip(s.input, STORE_TEXT),
    output: s.output === undefined ? undefined : clip(s.output, STORE_TEXT),
    status: s.status === 'running' ? 'ok' : s.status,
    end: s.end ?? t.end,
  })),
})
