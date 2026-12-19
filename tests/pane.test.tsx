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
