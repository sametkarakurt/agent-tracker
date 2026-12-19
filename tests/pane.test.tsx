import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'agent-tracker',
  component: 'Pane',
  requestId: 'agent-tracker',
  props: {
    title: 'Agents',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('a request becomes a trace with chat and tool spans, on every surface', async ($, on) => {
  let clock = 1_000
  on('clock.now', () => ({ value: (clock += 250) }))
  on('command.register', () => ({ value: { command: 'takip' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [{ id: 't1', name: 'Bash', input: {}, startedAt: 0 }],
      stopReason: 'tool_use' as const,
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 0,
        model: 'claude-opus-5-5',
      },
    }
  })
  on('tool.call', () => ({ result: {}, text: 'v0.18.1' }))
  on('turn.complete', () => ({ text: 'Sürüm 0.18.1' }))

  await $.session.start({ cwd: '/work/shop-api', surface: 'desktop', isInteractive: true })
  await $.turn.start({ turnId: 'turn-abc12345', text: 'sentry cli neden güncellenmiyor?' })
  const step = $.turn.step({ turnId: 'turn-abc12345', index: 0, model: 'claude-opus-5-5', messageCount: 3 })
  for await (const _ of step) {
    // read to the end
  }
  await $.tool.call({ tool: 'Bash', command: 'sentry --version', tool_use_id: 'tu1' })
  await $.turn.complete({
    turnId: 'turn-abc12345',
    answer: 'Sürüm 0.18.1',
    durationMs: 900,
    isAborted: false,
    reason: 'answer',
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    // Overview: the project and the trace.
    expect(await ui.find({ type: 'Text', text: /shop-api/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /sentry cli neden/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /6\.5k token/ })).toBeTruthy()

    // The waterfall: the run, the chat and the tool call.
    await ui.press({ key: 'trace-turn-abc12345' })
    expect(await ui.find({ type: 'Text', text: /invoke_agent/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /- chat/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /execute_tool · sentry --version/ })).toBeTruthy()

    // A span's detail: its input and output.
    await ui.press({ key: 'span-tool:tu1' })
    expect(await ui.find({ type: 'Text', text: /"command": "sentry --version"/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^v0\.18\.1$/ })).toBeTruthy()

    // Back, and the models tab.
    await ui.press({ key: 'back' })
    await ui.press({ key: 'tab-models' })
    expect(await ui.find({ type: 'Text', text: /claude-opus-5-5/ })).toBeTruthy()
    await ui.press({ key: 'tab-overview' })
    await ui.unmount()
  }
})

test('a value an earlier version stored is declined', async ($, on) => {
  on('clock.now', () => ({ value: 1000 }))
  on('state.get', () => ({ value: { value: [{ tool: 'Bash' }], version: 1 } }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await ui.find({ type: 'Text', text: /Henüz iz yok/ })).toBeTruthy()
  await ui.unmount()
})

test('a subagent becomes a node joined to the agent that started it, with its tokens', async ($, on) => {
  let clock = 1_000
  on('clock.now', () => ({ value: (clock += 250) }))
  on('command.register', () => ({ value: { command: 'takip' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    const isSub = e.agentId !== undefined
    return {
      turnId: e.turnId,
      index: e.index,
      answer: isSub ? 'buldum' : '',
      toolUses: isSub ? [] : [{ id: 'tu-agent', name: 'Agent', input: {}, startedAt: 0 }],
      stopReason: isSub ? ('end_turn' as const) : ('tool_use' as const),
      usage: {
        input_tokens: isSub ? 3000 : 1000,
        output_tokens: isSub ? 1000 : 500,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        model: isSub ? 'claude-haiku-5-5' : 'claude-opus-5-5',
      },
    }
  })
  on('turn.complete', () => ({ text: 'tamam' }))
  // The Agent call runs its subagent's loop before it returns.
  on('tool.call', async (_, e) => {
    if (e.tool === 'Agent') {
      await $.turn.start({ turnId: 'sub-1', agentId: 'agent-x1', text: 'kodu tara' })
      for await (const _ of $.turn.step({ turnId: 'sub-1', agentId: 'agent-x1', index: 0, model: 'claude-haiku-5-5', messageCount: 1 })) {
        // read to the end
      }
      await $.turn.complete({ turnId: 'sub-1', agentId: 'agent-x1', answer: 'buldum', durationMs: 10, isAborted: false, reason: 'answer' })
    }
    return { result: {}, text: 'ok' }
  })

  await $.session.start({ cwd: '/work/shop-api', surface: 'desktop', isInteractive: true })
  await $.turn.start({ turnId: 'turn-main', text: 'projeyi incele' })
  for await (const _ of $.turn.step({ turnId: 'turn-main', index: 0, model: 'claude-opus-5-5', messageCount: 2 })) {
    // read to the end
  }
  await $.tool.call({ tool: 'Agent', prompt: 'kodu tara', description: 'kodu tara', subagent_type: 'Explore', tool_use_id: 'tu-agent' })
  await $.turn.complete({ turnId: 'turn-main', answer: 'tamam', durationMs: 900, isAborted: false, reason: 'answer' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'tab-graph' })
    // The main node: its own 1.5k, and 5.5k with its subagent's.
    expect(await ui.find({ type: 'Text', text: /1\.5k token · alt ajanlarla 5\.5k/ })).toBeTruthy()
    // The subagent's node, one level under, with its own tokens.
    expect(await ui.find({ type: 'Text', text: /4\.0k token · 1 istek/ })).toBeTruthy()
    if (surface === 'terminal') {
      expect(await ui.find({ type: 'Text', text: /└─ ● subagent · 4\.0k token/ })).toBeTruthy()
    } else {
      expect(await ui.find({ type: 'Svg' })).toBeTruthy()
    }
    // A node opens its run in the trace.
    await ui.press({ key: 'node-agent-x1' })
    expect(await ui.find({ type: 'Text', text: /AI Spans/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Ajan grafiği/ })).toBeTruthy()
    await ui.press({ key: 'back' })
    await ui.unmount()
  }
})
