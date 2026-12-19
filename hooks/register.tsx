import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { ProjectInfo, Span, SpanStatus, Tab, Trace, View } from '../types'
import {
  MAX_TRACES,
  STORE_TRACES,
  baseName,
  clip,
  clockOf,
  currentTrace,
  dur,
  findSpan,
  fmt,
  forStore,
  inputOf,
  oneLine,
  openRun,
  patchSpan,
  shortId,
  storeKey,
  summaryOf,
  tokensOf,
  withSpan,
} from './state'
import { agentGraph, graphSvg, graphText } from './graph'

const traces = atom({ plugin: 'agent-tracker', key: 'traces' } as const, [] as Trace[], {
  shape: 'traces-1',
})
const view = atom(
  { plugin: 'agent-tracker', key: 'view' } as const,
  { tab: 'overview' } as View,
  { shape: 'view-1' },
)
const sessionCost = atom(
  { plugin: 'agent-tracker', key: 'sessionCostUsd' } as const,
  null as number | null,
)
const session = atom(
  { plugin: 'agent-tracker', key: 'session' } as const,
  null as ProjectInfo | null,
  { shape: 'session-2' },
)

const PANE = 'agent-tracker'
const TITLE = 'Agents'

const TABS: [Tab, string][] = [
  ['overview', 'Genel bakış'],
  ['graph', 'Graf'],
  ['traces', 'İzler'],
  ['models', 'Modeller'],
  ['tools', 'Tool’lar'],
]

const OP: Record<Span['kind'], string> = {
  agent: 'invoke_agent',
  chat: 'chat',
  tool: 'execute_tool',
}

const ICON: Record<Span['kind'], string> = { agent: '▣', chat: '✦', tool: '⚒' }

const KIND_COLOR: Record<Span['kind'], string> = {
  agent: 'suggestion',
  chat: 'claude',
  tool: 'success',
}

const HEX: Record<Span['kind'], string> = { agent: '#7F77DD', chat: '#D4537E', tool: '#639922' }

const STATUS_TEXT: Record<SpanStatus, string> = {
  running: 'çalışıyor',
  ok: 'ok',
  error: 'hata',
  denied: 'reddedildi',
  cancelled: 'iptal',
}

const isBad = (s: Span) => s.status === 'error' || s.status === 'denied'

const SPARK = '▁▂▃▄▅▆▇█'
const spark = (values: number[]) => {
  const max = Math.max(1, ...values)

  return values.map(v => SPARK[Math.min(7, Math.round((v / max) * 7))] ?? ' ').join('')
}

/** A bar chart as SVG markup, for the surfaces that draw Svg. */
const barsSvg = (values: number[], color: string, from: string, to: string) => {
  const w = 340
  const h = 96
  const base = h - 16
  const max = Math.max(1, ...values)
  const bw = w / Math.max(1, values.length)
  const rects = values
    .map((v, i) => {
      const bh = (v / max) * (base - 12)

      return `<rect x="${(i * bw + 1).toFixed(1)}" y="${(base - bh).toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${color}"><title>${fmt(v)}</title></rect>`
    })
    .join('')

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="system-ui, sans-serif">` +
    `<line x1="0" y1="${base}" x2="${w}" y2="${base}" stroke="#8888" stroke-width="1"/>` +
    `<text x="0" y="9" font-size="10" fill="#888">${fmt(max)}</text>` +
    rects +
    `<text x="0" y="${h - 3}" font-size="10" fill="#888">${from}</text>` +
    `<text x="${w}" y="${h - 3}" font-size="10" fill="#888" text-anchor="end">${to}</text>` +
    `</svg>`
  )
}

/** Spans in tree order, each with its depth. */
const treeOf = (trace: Trace) => {
  const ids = new Set(trace.spans.map(s => s.id))
  const kids = new Map<string, Span[]>()
  const roots: Span[] = []
  for (const s of trace.spans) {
    if (s.parentId !== undefined && ids.has(s.parentId)) {
      kids.set(s.parentId, [...(kids.get(s.parentId) ?? []), s])
    } else {
      roots.push(s)
    }
  }
  const out: { span: Span; depth: number }[] = []
  const walk = (s: Span, depth: number) => {
    out.push({ span: s, depth })
    for (const k of (kids.get(s.id) ?? []).sort((a, b) => a.start - b.start)) {
      walk(k, depth + 1)
    }
  }
  for (const r of roots.sort((a, b) => a.start - b.start)) {
    walk(r, 0)
  }

  return out
}

const agentLabel = (s: Span) =>
  s.kind === 'agent' ? (s.agentId === undefined ? 'claude-code' : s.name) : s.name

export const register: Register = on => {
  // ── Recording ────────────────────────────────────────────────────────────

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'takip',
      description: 'Agents panelini aç: izler, span’ler, modeller, tool’lar',
    })
    const cwd = e.cwd
    await update($, session, () => ({ cwd }))

    // The project's earlier traces, kept across sessions.
    const kept = await read($, traces)
    if (kept.length === 0) {
      const stored = await $.store.get(storeKey(cwd))
      if (Array.isArray(stored)) {
        await update($, traces, () => (stored as Trace[]).slice(-MAX_TRACES))
      }
    }
    void $.ui.open({ id: PANE, title: TITLE })

    return next(e)
  })

  on('command.run', { command: 'takip' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: 'Agents paneli açıldı.' }
  })

  // A run of a loop begins: main's opens a trace, a subagent's nests under its Agent call.
  on('turn.start', async ($, e, next) => {
    const now = await $.clock.now()
    const runId = `run:${e.turnId}`

    if (e.agentId === undefined) {
      const cwd = (await read($, session))?.cwd ?? ''
      const prompt = e.text.trim() === '' ? '(devam)' : e.text
      await update($, traces, list =>
        [
          ...list,
          {
            id: e.turnId,
            prompt: clip(prompt, 1000),
            cwd,
            start: now,
            spans: [
              {
                id: runId,
                kind: 'agent',
                name: 'claude-code',
                start: now,
                status: 'running',
                input: clip(prompt),
                summary: oneLine(prompt, 100),
              },
            ],
          } satisfies Trace,
        ].slice(-MAX_TRACES),
      )

      return next(e)
    }

    const agentId = e.agentId
    const info = (await $.agent.list()).find(one => one.id === agentId)
    await update($, traces, list => {
      const hit =
        findSpan(list, s => s.kind === 'tool' && s.childAgentId === agentId) ??
        findSpan(
          list,
          s => s.kind === 'tool' && s.name === 'Agent' && s.status === 'running' && s.childAgentId === undefined,
        )
      const trace = hit?.trace ?? currentTrace(list)
      if (!trace) {
        return list
      }
      const out =
        hit && hit.span.childAgentId === undefined
          ? patchSpan(list, hit.span.id, s => ({ ...s, childAgentId: agentId }))
          : list

      return withSpan(out, trace.id, {
        id: runId,
        parentId: hit?.span.id,
        kind: 'agent',
        name: info?.type ?? 'subagent',
        agentId,
        start: now,
        status: 'running',
        model: info?.model,
        input: clip(e.text),
        summary: info?.description ? oneLine(info.description, 100) : undefined,
      })
    })

    return next(e)
  })

  // The Agent call's subagent: name it and tie it to the call.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    const agentId = started.agentId
    if (agentId !== undefined) {
      const toolId = e.tool_use_id ? `tool:${e.tool_use_id}` : undefined
      await update($, traces, list => {
        let out = list
        if (toolId) {
          out = patchSpan(out, toolId, s => ({ ...s, childAgentId: agentId }))
        }
        const run = findSpan(out, s => s.kind === 'agent' && s.agentId === agentId)
        if (run) {
          out = patchSpan(out, run.span.id, s => ({
            ...s,
            parentId: s.parentId ?? toolId,
            name: e.subagentType,
            summary: oneLine(e.description, 100),
            model: started.model ?? s.model,
          }))
        }

        return out
      })
    }

    return started
  }).catch(($, e, next) => next(e))

  // Every model request: a chat span with its tokens.
  on('turn.step', async function* ($, e, next) {
    const now = await $.clock.now()
    const id = `chat:${e.turnId}:${e.index}`
    await update($, traces, list => {
      const run = findSpan(list, s => s.id === `run:${e.turnId}`)

      return run
        ? withSpan(list, run.trace.id, {
            id,
            parentId: run.span.id,
            kind: 'chat',
            name: 'chat',
            agentId: e.agentId,
            start: now,
            status: 'running',
            model: e.model,
            input: `${e.messageCount} mesaj${e.effort !== undefined ? ` · effort ${e.effort}` : ''}`,
          })
        : list
    })

    const res = yield* next(e)

    const end = await $.clock.now()
    const u = res.usage
    const calls = res.toolUses.map(t => t.name)
    await update($, traces, list =>
      patchSpan(list, id, s => ({
        ...s,
        end,
        status: res.stopReason === null ? 'error' : 'ok',
        model: u?.model ?? s.model,
        tokens: u
          ? {
              input: u.input_tokens,
              output: u.output_tokens,
              cacheRead: u.cache_read_input_tokens,
              cacheWrite: u.cache_creation_input_tokens,
            }
          : s.tokens,
        output: clip(
          [res.answer.trim(), calls.length > 0 ? `→ tool: ${calls.join(', ')}` : ''].filter(Boolean).join('\n\n'),
        ),
        summary:
          res.answer.trim() !== ''
            ? oneLine(res.answer, 100)
            : calls.length > 0
              ? `→ ${calls.join(', ')}`
              : undefined,
      })),
    )

    return res
  })

  // A run ends: close its span, and main's closes the trace and keeps it.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const now = await $.clock.now()
    const status: SpanStatus =
      e.reason === 'answer' ? 'ok' : e.reason === 'aborted' ? 'cancelled' : 'error'
    await update($, traces, list => {
      let out = patchSpan(list, `run:${e.turnId}`, s => ({
        ...s,
        end: now,
        status,
        output: clip(done.text),
        model: e.usage?.model ?? s.model,
      }))
      if (e.agentId === undefined) {
        out = out.map(t => (t.id === e.turnId ? { ...t, end: now } : t))
      }

      return out
    })

    if (e.agentId === undefined) {
      const cwd = (await read($, session))?.cwd
      if (cwd) {
        const list = await read($, traces)
        const mine = list.filter(t => t.cwd === cwd).slice(-STORE_TRACES).map(forStore)
        await $.store.set(storeKey(cwd), mine).catch(() => undefined)
      }
    }

    return done
  })

  on('session.measure', async ($, e, next) => {
    if (e.cost) {
      const usd = e.cost.usd
      await update($, sessionCost, () => usd)
    }

    return next(e)
  })

  // Every tool call: an execute_tool span under the run that made it.
  on('tool.call', async ($, e, next) => {
    const now = await $.clock.now()
    const id = `tool:${e.tool_use_id ?? `${e.tool}-${now}`}`
    const args = e as unknown as Record<string, unknown>
    const cwd = (await read($, session))?.cwd
    await update($, traces, list => {
      const run = openRun(list, e.agentId)
      const trace = run?.trace ?? currentTrace(list)

      return trace
        ? withSpan(list, trace.id, {
            id,
            parentId: run?.span.id,
            kind: 'tool',
            name: e.tool,
            agentId: e.agentId,
            start: now,
            status: 'running',
            input: inputOf(args),
            summary: summaryOf(args, cwd),
          })
        : list
    })

    const ran = await next(e)

    const end = await $.clock.now()
    const status: SpanStatus =
      ran.deny !== undefined ? 'denied' : ran.isError === true ? 'error' : 'ok'
    const output = ran.deny ?? ran.text ?? ''
    await update($, traces, list =>
      patchSpan(list, id, s => ({ ...s, end, status, output: clip(output) })),
    )

    return ran
  }).catch(($, e, next) => next(e))

  // ── Drawing ──────────────────────────────────────────────────────────────

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    const isTerminal = e.surface === 'terminal'
    const Svg = !isTerminal && 'Svg' in els ? els.Svg : undefined

    const list = await read($, traces)
    const v = await read($, view)
    const cost = await read($, sessionCost)
    const usd = typeof cost === 'number' ? cost : null
    const cwd = (await read($, session))?.cwd
    const now = await $.clock.now()

    const go = (next: View) => update($, view, () => next)
    const all = list.flatMap(t => t.spans)
    const chats = all.filter(s => s.kind === 'chat')
    const tools = all.filter(s => s.kind === 'tool')
    const totalTokens = chats.reduce((n, s) => n + tokensOf(s), 0)
    const errors = all.filter(isBad).length
    const endOf = (s: { end?: number }) => s.end ?? now

    const track = isTerminal ? 'userMessageBackground' : 'promptBorder'
    const thin = isTerminal ? 1 : 0.3

    /** A bar placed in time: `offset` and `width` in whole percent. */
    const timeBar = (offset: number, width: number, color: string) => (
      <Box flexDirection="row" width="100%" height={thin} backgroundColor={track}>
        {offset > 0 ? <Box width={`${offset}%`} /> : null}
        <Box width={`${Math.max(1, width)}%`} backgroundColor={color} />
      </Box>
    )

    const shareBar = (share: number, color: string) => (
      <Box width="100%" height={thin} backgroundColor={track}>
        <Box width={`${Math.max(0, Math.min(100, share))}%`} backgroundColor={color} />
      </Box>
    )

    const tile = (label: string, value: string, color?: string) => (
      <Box flexDirection="column" borderStyle="round" paddingX={1} minWidth={12}>
        <Text dimColor>{label}</Text>
        <Text bold color={color}>
          {value}
        </Text>
      </Box>
    )

    const chart = (title: string, values: number[], hex: string, from: string, to: string) => (
      <Box flexDirection="column" borderStyle="round" paddingX={1} gap="xs" flexGrow={1}>
        <Text bold>{title}</Text>
        {Svg ? (
          <Svg source={barsSvg(values, hex, from, to)} alt={`${title}: ${values.join(', ')}`} isInteractive />
        ) : (
          <Box mono flexDirection="column">
            <Text>{spark(values)}</Text>
            <Text dimColor>
              {from} … {to} · en çok {fmt(Math.max(0, ...values))}
            </Text>
          </Box>
        )}
      </Box>
    )

    const header = (
      <Box flexDirection="column" gap="xs">
        <Box flexDirection="row" gap="sm" alignItems="center">
          <Box flexDirection="column" flexGrow={1}>
            <Text bold>
              ▣ {cwd ? baseName(cwd) : 'proje'} <Text dimColor>· claude-code</Text>
            </Text>
            {cwd ? (
              <Text dimColor maxLines={1}>
                {cwd}
              </Text>
            ) : null}
          </Box>
          <Button
            key="clear"
            label="Temizle"
            onPress={async () => {
              await update($, traces, () => [])
              await go({ tab: 'overview' })
            }}
          />
        </Box>
        <Box flexDirection="row" gap="xs" flexWrap="wrap">
          {TABS.map(([tab, label]) => (
            <Button
              key={`tab-${tab}`}
              label={label}
              variant={v.tab === tab && v.traceId === undefined ? 'primary' : 'secondary'}
              onPress={() => go({ tab })}
            />
          ))}
        </Box>
      </Box>
    )

    const traceRow = (t: Trace) => {
      const agents = t.spans.filter(s => s.kind === 'agent').length
      const tok = t.spans.filter(s => s.kind === 'chat').reduce((n, s) => n + tokensOf(s), 0)
      const bad = t.spans.filter(isBad).length
      const isOpen = t.end === undefined

      return (
        <Button key={`trace-${t.id}`} plain onPress={() => go({ tab: v.tab, traceId: t.id })}>
          <Box flexDirection="column">
            <Text maxLines={1}>
              <Text color={isOpen ? 'warning' : 'suggestion'}>{shortId(t.id)}</Text>{' '}
              <Text dimColor>{clockOf(t.start)}</Text> {oneLine(t.prompt, 90)}
            </Text>
            <Text dimColor>
              {isOpen ? '◐ sürüyor' : '✓'} · {dur(endOf(t) - t.start)} · {agents} ajan · {t.spans.length} span ·{' '}
              {fmt(tok)} token
              {bad > 0 ? <Text color="error"> · {bad} hata</Text> : null}
            </Text>
          </Box>
        </Button>
      )
    }

    /** The trace's agents as nodes: a drawing, then a row a node that opens its run. */
    const graphOf = (t: Trace, onPick: (runId: string) => unknown) => {
      const nodes = agentGraph(t)
      if (nodes.length === 0) {
        return <Text dimColor>Bu izde ajan yok.</Text>
      }
      const total = nodes.reduce((n, a) => n + a.tokens, 0)
      const top = Math.max(1, ...nodes.map(a => a.tokens))

      return (
        <Box flexDirection="column" gap="sm">
          <Box flexDirection="column" borderStyle="round" paddingX={1} gap="xs">
            {Svg ? (
              <Svg
                source={graphSvg(nodes)}
                alt={graphText(nodes)}
                isInteractive
              />
            ) : (
              <Box mono flexDirection="column">
                {graphText(nodes)
                  .split('\n')
                  .map((line, i) => (
                    <Text key={`g-${i}`} maxLines={1}>
                      {line}
                    </Text>
                  ))}
              </Box>
            )}
            <Text dimColor>
              {nodes.length} node · {nodes.length - 1} alt ajan · toplam {fmt(total)} token
            </Text>
          </Box>
          {nodes.map(a => (
            <Button key={`node-${a.key}`} plain onPress={() => onPick(a.runId)}>
              <Box flexDirection="column">
                <Text maxLines={1}>
                  {'  '.repeat(a.depth)}
                  {a.depth > 0 ? '↳ ' : ''}
                  <Text color={a.status === 'running' ? 'warning' : a.status === 'error' || a.status === 'denied' ? 'error' : 'suggestion'}>
                    ●
                  </Text>{' '}
                  <Text bold>{a.agentId === undefined ? 'claude-code (ana)' : a.name}</Text>
                  <Text dimColor>
                    {' '}
                    · {fmt(a.tokens)} token
                    {a.total !== a.tokens ? ` · alt ajanlarla ${fmt(a.total)}` : ''} · {a.chats} istek · {a.tools} tool
                    {a.summary && a.agentId !== undefined ? ` · ${a.summary}` : ''}
                  </Text>
                </Text>
                {shareBar(Math.round((a.tokens / top) * 100), a.status === 'running' ? 'warning' : 'claude')}
              </Box>
            </Button>
          ))}
        </Box>
      )
    }

    // ── Trace: the waterfall and the chosen span ──
    const trace = v.traceId ? list.find(t => t.id === v.traceId) : undefined
    if (trace) {
      const rows = treeOf(trace).slice(0, 200)
      const t0 = trace.start
      const span = Math.max(1, endOf(trace) - t0, ...trace.spans.map(s => endOf(s) - t0))
      const picked = trace.spans.find(s => s.id === v.spanId)
      const tok = trace.spans.filter(s => s.kind === 'chat').reduce((n, s) => n + tokensOf(s), 0)

      return (
        <Box flexDirection="column" gap="sm">
          <Box flexDirection="row" gap="sm" alignItems="center">
            <Button key="back" label="← Geri" onPress={() => go({ tab: v.tab, graphId: v.graphId ?? (v.tab === 'graph' ? trace.id : undefined) })} />
            <Text bold>İz {shortId(trace.id)}</Text>
            <Text dimColor>
              {clockOf(trace.start)} · {dur(endOf(trace) - trace.start)} · {fmt(tok)} token
            </Text>
          </Box>
          <Text maxLines={3}>
            <Text dimColor>İstek: </Text>
            {trace.prompt}
          </Text>

          <Text bold>Ajan grafiği</Text>
          {graphOf(trace, runId => go({ ...v, spanId: runId }))}

          <Text bold>AI Spans</Text>
          <Box flexDirection="column" borderStyle="round" paddingX={1}>
            {rows.map(({ span: s, depth }) => {
              const color = isBad(s) ? 'error' : KIND_COLOR[s.kind]
              const offset = Math.floor(((s.start - t0) / span) * 100)
              const width = Math.round(((endOf(s) - s.start) / span) * 100)
              const isPicked = s.id === v.spanId

              return (
                <Button key={`span-${s.id}`} plain onPress={() => go({ ...v, spanId: s.id })}>
                  <Box flexDirection="column">
                    <Box flexDirection="row" gap="sm">
                      <Text maxLines={1} bold={isPicked}>
                        {'  '.repeat(depth)}
                        {isPicked ? '› ' : ''}
                        <Text color={color}>{ICON[s.kind]}</Text> <Text bold>{agentLabel(s)}</Text>
                        <Text dimColor>
                          {' '}
                          - {OP[s.kind]}
                          {s.summary ? ` · ${s.summary}` : ''}
                        </Text>
                      </Text>
                      <Box flexGrow={1} />
                      <Text dimColor={s.status !== 'running'} color={s.status === 'running' ? 'warning' : undefined}>
                        {s.end === undefined ? '…' : ''}
                        {dur(endOf(s) - s.start)}
                      </Text>
                    </Box>
                    {timeBar(offset, width, color)}
                  </Box>
                </Button>
              )
            })}
          </Box>

          {picked ? (
            <Box flexDirection="column" borderStyle="round" borderColor={KIND_COLOR[picked.kind]} paddingX={1} gap="xs">
              <Text bold>Span</Text>
              <Text dimColor>ID: {picked.id}</Text>
              <Text>
                <Text color={KIND_COLOR[picked.kind]}>{ICON[picked.kind]}</Text>{' '}
                <Text bold>
                  {OP[picked.kind]} {agentLabel(picked)}
                </Text>
              </Text>
              <Text>
                <Text bold>{dur(endOf(picked) - picked.start)}</Text>{' '}
                <Text color={isBad(picked) ? 'error' : picked.status === 'running' ? 'warning' : 'success'}>
                  [{STATUS_TEXT[picked.status]}]
                </Text>
                <Text dimColor>
                  {' '}
                  · ajan {picked.agentId === undefined ? 'claude-code (ana)' : (trace.spans.find(r => r.kind === 'agent' && r.agentId === picked.agentId)?.name ?? picked.agentId)}
                </Text>
              </Text>

              {picked.input ? (
                <Box flexDirection="column" gap="xs">
                  <Text bold>Input</Text>
                  <Box mono borderStyle="round" paddingX={1}>
                    <Text maxLines={14}>{picked.input}</Text>
                  </Box>
                </Box>
              ) : null}
              {picked.output ? (
                <Box flexDirection="column" gap="xs">
                  <Text bold>Output</Text>
                  <Box mono borderStyle="round" paddingX={1}>
                    <Text maxLines={14} color={isBad(picked) ? 'error' : undefined}>
                      {picked.output}
                    </Text>
                  </Box>
                </Box>
              ) : null}

              <Text bold>Attributes</Text>
              <Box mono flexDirection="column">
                <Text>
                  <Text dimColor>op            </Text>
                  {OP[picked.kind]}
                </Text>
                <Text>
                  <Text dimColor>status        </Text>
                  {picked.status}
                </Text>
                <Text>
                  <Text dimColor>start         </Text>
                  {clockOf(picked.start)} (+{dur(picked.start - t0)})
                </Text>
                {picked.model ? (
                  <Text>
                    <Text dimColor>model         </Text>
                    {picked.model}
                  </Text>
                ) : null}
                {picked.tokens ? (
                  <Box flexDirection="column">
                    <Text>
                      <Text dimColor>tokens.input  </Text>
                      {fmt(picked.tokens.input)}
                    </Text>
                    <Text>
                      <Text dimColor>tokens.output </Text>
                      {fmt(picked.tokens.output)}
                    </Text>
                    <Text>
                      <Text dimColor>cache.read    </Text>
                      {fmt(picked.tokens.cacheRead)}
                    </Text>
                    <Text>
                      <Text dimColor>cache.write   </Text>
                      {fmt(picked.tokens.cacheWrite)}
                    </Text>
                  </Box>
                ) : null}
                {picked.childAgentId ? (
                  <Text>
                    <Text dimColor>child.agent   </Text>
                    {picked.childAgentId}
                  </Text>
                ) : null}
                {picked.parentId ? (
                  <Text>
                    <Text dimColor>parent        </Text>
                    {picked.parentId}
                  </Text>
                ) : null}
              </Box>

              {picked.kind === 'agent' || picked.childAgentId ? (
                <Button
                  key="view-agent"
                  label="Ajanın konuşmasını aç"
                  onPress={async () => {
                    const agentId = picked.childAgentId ?? picked.agentId
                    await $.ui.view(agentId === undefined ? {} : { agentId })
                  }}
                />
              ) : null}
            </Box>
          ) : (
            <Text dimColor>Ayrıntı için bir span’e tıkla.</Text>
          )}
        </Box>
      )
    }

    // ── Graph: one trace's agents as nodes ──
    if (v.tab === 'graph') {
      const shown = (v.graphId ? list.find(t => t.id === v.graphId) : undefined) ?? currentTrace(list)

      return (
        <Box flexDirection="column" gap="sm">
          {header}
          {shown ? (
            <Box flexDirection="column" gap="sm">
              <Box flexDirection="row" gap="xs" flexWrap="wrap">
                {list
                  .slice(-8)
                  .reverse()
                  .map(t => (
                    <Button
                      key={`pick-${t.id}`}
                      label={`${t.end === undefined ? '◐ ' : ''}${clockOf(t.start)} ${oneLine(t.prompt, 18)}`}
                      variant={t.id === shown.id ? 'primary' : 'secondary'}
                      onPress={() => go({ tab: 'graph', graphId: t.id })}
                    />
                  ))}
              </Box>
              <Text maxLines={2}>
                <Text dimColor>İş: </Text>
                {shown.prompt}
              </Text>
              {graphOf(shown, runId => go({ tab: 'graph', traceId: shown.id, spanId: runId }))}
            </Box>
          ) : (
            <Text dimColor>Henüz iş yok. Bir istek yazınca burada node olarak görünür.</Text>
          )}
        </Box>
      )
    }

    // ── Overview ──
    if (v.tab === 'overview') {
      const first = list[0]?.start ?? now
      const n = 24
      const step = Math.max(1, (now - first) / n)
      const calls = Array.from({ length: n }, () => 0)
      const toks = Array.from({ length: n }, () => 0)
      for (const s of chats) {
        const i = Math.min(n - 1, Math.max(0, Math.floor((s.start - first) / step)))
        calls[i] = (calls[i] ?? 0) + 1
        toks[i] = (toks[i] ?? 0) + tokensOf(s)
      }
      const running = all.filter(s => s.kind === 'agent' && s.end === undefined)

      return (
        <Box flexDirection="column" gap="md">
          {header}
          <Box flexDirection="row" gap="sm" flexWrap="wrap">
            {tile('İzler', String(list.length))}
            {tile('LLM çağrısı', String(chats.length))}
            {tile('Tool çağrısı', String(tools.length))}
            {tile('Hata', String(errors), errors > 0 ? 'error' : undefined)}
            {tile('Token', fmt(totalTokens))}
            {usd !== null ? tile('Maliyet (tahmini)', `~$${usd.toFixed(2)}`) : null}
          </Box>

          <Text bold>Şu an çalışanlar</Text>
          {running.length === 0 && <Text dimColor>Çalışan ajan yok.</Text>}
          {running.map(r => {
            const owner = list.find(t => t.spans.some(s => s.id === r.id))
            const doing = findSpan(
              list,
              s => s.kind === 'tool' && s.agentId === r.agentId && s.end === undefined,
            )?.span

            return (
              <Button
                key={`run-${r.id}`}
                plain
                onPress={() => go({ tab: v.tab, traceId: owner?.id, spanId: r.id })}
              >
                <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
                  <Text maxLines={1}>
                    <Text color="warning">◐ </Text>
                    <Text bold>{agentLabel(r)}</Text>
                    <Text dimColor> · {dur(now - r.start)}</Text>
                    {r.summary ? <Text dimColor> · {r.summary}</Text> : null}
                  </Text>
                  <Text maxLines={1}>
                    <Text dimColor>Şu an: </Text>
                    {doing ? `${doing.name}${doing.summary ? ` ${doing.summary}` : ''}` : 'düşünüyor (model isteği)'}
                  </Text>
                </Box>
              </Button>
            )
          })}

          <Box flexDirection="row" gap="sm" flexWrap="wrap">
            {chart('LLM çağrıları', calls, HEX.agent, clockOf(first), clockOf(now))}
            {chart('Token', toks, HEX.chat, clockOf(first), clockOf(now))}
          </Box>

          <Text bold>Son izler</Text>
          {list.length === 0 && <Text dimColor>Henüz iz yok. Bir istek yazınca burada görünür.</Text>}
          {list
            .slice(-8)
            .reverse()
            .map(traceRow)}
        </Box>
      )
    }

    // ── Traces ──
    if (v.tab === 'traces') {
      return (
        <Box flexDirection="column" gap="sm">
          {header}
          <Text dimColor>
            {list.length} iz · tıklayınca span şelalesi açılır
          </Text>
          {list.length === 0 && <Text dimColor>Henüz iz yok.</Text>}
          {list.slice().reverse().map(traceRow)}
        </Box>
      )
    }

    // ── Models / Tools: one row a name ──
    const isModels = v.tab === 'models'
    const source = isModels ? chats : tools
    const groups = new Map<string, Span[]>()
    for (const s of source) {
      const key = isModels ? (s.model ?? 'bilinmiyor') : s.name
      groups.set(key, [...(groups.get(key) ?? []), s])
    }
    const rows = [...groups.entries()]
      .map(([name, spans]) => {
        const done = spans.filter(s => s.end !== undefined)
        const times = done.map(s => (s.end ?? s.start) - s.start)

        return {
          name,
          count: spans.length,
          errors: spans.filter(isBad).length,
          avg: times.length > 0 ? times.reduce((a, b) => a + b, 0) / times.length : 0,
          max: times.length > 0 ? Math.max(...times) : 0,
          input: spans.reduce((n, s) => n + (s.tokens?.input ?? 0), 0),
          output: spans.reduce((n, s) => n + (s.tokens?.output ?? 0), 0),
          cache: spans.reduce((n, s) => n + (s.tokens?.cacheRead ?? 0) + (s.tokens?.cacheWrite ?? 0), 0),
          tokens: spans.reduce((n, s) => n + tokensOf(s), 0),
        }
      })
      .sort((a, b) => (isModels ? b.tokens - a.tokens : b.count - a.count))
    const top = Math.max(1, ...rows.map(r => (isModels ? r.tokens : r.count)))

    return (
      <Box flexDirection="column" gap="sm">
        {header}
        {rows.length === 0 && <Text dimColor>Henüz veri yok.</Text>}
        {rows.map(r => (
          <Box flexDirection="column" borderStyle="round" paddingX={1}>
            <Text>
              <Text bold>{isModels ? r.name : r.name.startsWith('mcp__') ? r.name.split('__').slice(1).join(' › ') : r.name}</Text>
              <Text dimColor> · {r.count} çağrı</Text>
              {r.errors > 0 ? <Text color="error"> · {r.errors} hata</Text> : null}
            </Text>
            <Text dimColor>
              {isModels
                ? `${fmt(r.tokens)} token · girdi ${fmt(r.input)} · çıktı ${fmt(r.output)} · cache ${fmt(r.cache)} · ort. ${dur(r.avg)}`
                : `ort. ${dur(r.avg)} · en uzun ${dur(r.max)} · hata oranı %${Math.round((r.errors / r.count) * 100)}`}
            </Text>
            {shareBar(Math.round(((isModels ? r.tokens : r.count) / top) * 100), isModels ? 'claude' : 'success')}
          </Box>
        ))}
      </Box>
    )
  })
}
