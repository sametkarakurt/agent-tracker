import type { Span, SpanStatus, Trace } from '../types'
import { fmt, tokensOf } from './state'

/** One agent of a trace: the main session or a subagent, with what it spent. */
export type AgentNode = {
  /** `main` for the main session, else the subagent's id. */
  key: string
  agentId?: string
  parentKey?: string
  name: string
  summary?: string
  model?: string
  status: SpanStatus
  /** Its first run (invoke_agent span), to open on a press. */
  runId: string
  start: number
  end?: number
  /** Tokens of its own model requests. */
  tokens: number
  /** Its own and every descendant's. */
  total: number
  chats: number
  tools: number
  depth: number
}

const MAIN = 'main'
const keyOf = (agentId: string | undefined) => agentId ?? MAIN

/** The trace's agents as a tree, in depth-first order: each subagent under the agent whose Agent call started it. */
export const agentGraph = (trace: Trace): AgentNode[] => {
  const byId = new Map(trace.spans.map(s => [s.id, s]))
  const runs = new Map<string, Span[]>()
  for (const s of trace.spans) {
    if (s.kind === 'agent') {
      const k = keyOf(s.agentId)
      runs.set(k, [...(runs.get(k) ?? []), s])
    }
  }

  const nodes = new Map<string, AgentNode>()
  for (const [key, list] of runs) {
    const sorted = [...list].sort((a, b) => a.start - b.start)
    const first = sorted[0] as Span
    const last = sorted[sorted.length - 1] as Span
    const agentId = first.agentId
    // The run hangs under its Agent tool call; that call's loop is the parent.
    const call = first.parentId !== undefined ? byId.get(first.parentId) : undefined
    let parentKey: string | undefined
    if (agentId !== undefined) {
      const viaCall = call ? keyOf(call.agentId) : MAIN
      parentKey = viaCall !== key && runs.has(viaCall) ? viaCall : runs.has(MAIN) ? MAIN : undefined
    }
    const own = trace.spans.filter(s => s.agentId === agentId)
    const chats = own.filter(s => s.kind === 'chat')
    const running = sorted.some(s => s.end === undefined)

    nodes.set(key, {
      key,
      agentId,
      parentKey,
      name: agentId === undefined ? 'claude-code' : first.name,
      summary: first.summary,
      model: chats.find(s => s.model)?.model ?? first.model,
      status: running ? 'running' : sorted.some(s => s.status === 'error') ? 'error' : last.status,
      runId: first.id,
      start: first.start,
      end: running ? undefined : Math.max(...sorted.map(s => s.end ?? s.start)),
      tokens: chats.reduce((n, s) => n + tokensOf(s), 0),
      total: 0,
      chats: chats.length,
      tools: own.filter(s => s.kind === 'tool').length,
      depth: 0,
    })
  }

  const kids = new Map<string, AgentNode[]>()
  const roots: AgentNode[] = []
  for (const n of nodes.values()) {
    if (n.parentKey !== undefined && nodes.has(n.parentKey)) {
      kids.set(n.parentKey, [...(kids.get(n.parentKey) ?? []), n])
    } else {
      roots.push(n)
    }
  }

  const out: AgentNode[] = []
  const seen = new Set<string>()
  const walk = (n: AgentNode, depth: number): number => {
    if (seen.has(n.key)) {
      return 0
    }
    seen.add(n.key)
    const at = out.length
    out.push({ ...n, depth })
    let total = n.tokens
    for (const k of (kids.get(n.key) ?? []).sort((a, b) => a.start - b.start)) {
      total += walk(k, depth + 1)
    }
    out[at] = { ...(out[at] as AgentNode), total }

    return total
  }
  for (const r of roots.sort((a, b) => a.start - b.start)) {
    walk(r, 0)
  }

  return out
}

const esc = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

export const NODE_COLOR: Record<SpanStatus, { fill: string; stroke: string }> = {
  running: { fill: '#FCEBC8', stroke: '#E0A020' },
  ok: { fill: '#DCE9FB', stroke: '#4A86D8' },
  error: { fill: '#FBDADA', stroke: '#D94848' },
  denied: { fill: '#FBDADA', stroke: '#D94848' },
  cancelled: { fill: '#E6E6E6', stroke: '#8A8A8A' },
}

/** Where each node sits: leaves take a column each, a parent centres over its children. */
export const layoutOf = (nodes: readonly AgentNode[]) => {
  const kids = new Map<string, AgentNode[]>()
  for (const n of nodes) {
    if (n.parentKey !== undefined) {
      kids.set(n.parentKey, [...(kids.get(n.parentKey) ?? []), n])
    }
  }
  const col = new Map<string, number>()
  let next = 0
  const place = (n: AgentNode): number => {
    const mine = kids.get(n.key) ?? []
    if (mine.length === 0) {
      col.set(n.key, next++)
    } else {
      const xs = mine.map(place)
      col.set(n.key, ((xs[0] as number) + (xs[xs.length - 1] as number)) / 2)
    }

    return col.get(n.key) as number
  }
  for (const n of nodes) {
    if (n.depth === 0) {
      place(n)
    }
  }

  return { col, columns: Math.max(1, next), rows: Math.max(1, ...nodes.map(n => n.depth + 1)) }
}

/** The agent graph as SVG markup: circles sized by tokens, joined by double lines. */
export const graphSvg = (nodes: readonly AgentNode[]) => {
  const { col, columns, rows } = layoutOf(nodes)
  const colW = 150
  const rowH = 175
  const pad = 20
  const w = Math.max(320, columns * colW)
  const h = rows * rowH + pad
  const top = Math.max(1, ...nodes.map(n => n.tokens))
  const radius = (n: AgentNode) => Math.round(24 + 14 * Math.sqrt(n.tokens / top))
  const pos = new Map(
    nodes.map(n => {
      const x = columns * colW < w ? w / 2 - (columns * colW) / 2 : 0

      return [n.key, { x: x + ((col.get(n.key) ?? 0) + 0.5) * colW, y: pad + 40 + n.depth * rowH }]
    }),
  )

  const edges = nodes
    .filter(n => n.parentKey !== undefined && pos.has(n.parentKey))
    .map(n => {
      const a = pos.get(n.parentKey as string) as { x: number; y: number }
      const b = pos.get(n.key) as { x: number; y: number }
      // From under the parent's labels to the top of the child's circle.
      const pr = radius(nodes.find(m => m.key === n.parentKey) as AgentNode)
      const y1 = a.y + pr + 38
      const y2 = b.y - radius(n) - 4
      const mid = (y1 + y2) / 2
      const d = `M${a.x} ${y1} C${a.x} ${mid} ${b.x} ${mid} ${b.x} ${y2}`

      return `<path d="${d}" fill="none" stroke="#8A8A8A" stroke-width="5" stroke-linecap="round"/><path d="${d}" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round"/>`
    })
    .join('')

  const circles = nodes
    .map(n => {
      const p = pos.get(n.key) as { x: number; y: number }
      const r = radius(n)
      const c = NODE_COLOR[n.status]
      const pulse =
        n.status === 'running'
          ? `<circle cx="${p.x}" cy="${p.y}" r="${r}" fill="none" stroke="${c.stroke}" stroke-width="2"><animate attributeName="r" from="${r}" to="${r + 12}" dur="1.4s" repeatCount="indefinite"/><animate attributeName="opacity" from="0.8" to="0" dur="1.4s" repeatCount="indefinite"/></circle>`
          : ''
      const title = esc(
        [
          n.agentId === undefined ? 'claude-code (ana oturum)' : n.name,
          n.summary,
          n.model,
          `kendi: ${fmt(n.tokens)} token · alt ajanlarla: ${fmt(n.total)} token`,
          `${n.chats} model isteği · ${n.tools} tool çağrısı`,
        ]
          .filter(Boolean)
          .join('\n'),
      )

      return (
        `<g><title>${title}</title>${pulse}` +
        `<circle cx="${p.x}" cy="${p.y}" r="${r}" fill="${c.fill}" stroke="${c.stroke}" stroke-width="2"/>` +
        `<text x="${p.x}" y="${p.y + 1}" font-size="14" font-weight="700" fill="#1F2A3A" text-anchor="middle">${fmt(n.tokens)}</text>` +
        `<text x="${p.x}" y="${p.y + 14}" font-size="9" fill="#4A5568" text-anchor="middle">token</text>` +
        `<text x="${p.x}" y="${p.y + r + 16}" font-size="12" font-weight="600" fill="#888" text-anchor="middle">${esc(cut(n.name, 20))}</text>` +
        `<text x="${p.x}" y="${p.y + r + 30}" font-size="10" fill="#888" text-anchor="middle">${n.tools} tool${n.total !== n.tokens ? ` &#183; &#931; ${fmt(n.total)}` : ''}</text>` +
        `</g>`
      )
    })
    .join('')

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="system-ui, sans-serif">${edges}${circles}</svg>`
}

/** The agent graph as tree text, for the terminal. */
export const graphText = (nodes: readonly AgentNode[]) => {
  const lines: string[] = []
  const lastAt = new Map<number, boolean>()
  nodes.forEach((n, i) => {
    const rest = nodes.slice(i + 1)
    const nextSibling = rest.find(m => m.depth <= n.depth)
    const isLast = nextSibling === undefined || nextSibling.depth < n.depth
    lastAt.set(n.depth, isLast)
    let prefix = ''
    for (let d = 1; d < n.depth; d++) {
      prefix += lastAt.get(d) ? '   ' : '│  '
    }
    if (n.depth > 0) {
      prefix += isLast ? '└─ ' : '├─ '
    }
    const dot = n.status === 'running' ? '◐' : n.status === 'ok' ? '●' : n.status === 'cancelled' ? '○' : '✕'
    const sum = n.total !== n.tokens ? ` (Σ ${fmt(n.total)})` : ''
    lines.push(`${prefix}${dot} ${n.name} · ${fmt(n.tokens)} token${sum} · ${n.tools} tool`)
  })

  return lines.join('\n')
}
