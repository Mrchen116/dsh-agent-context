import { expect, it } from 'vitest'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { budget } from '../src/budget.ts'
import { CONTEXT_WINDOW_EXCEEDED_CODE, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { countRollovers } from '../src/rollover.ts'
import { searchHistory } from '../src/history.ts'
import { NotesStore } from '../src/notes.ts'
import {
  appendExchange,
  engineHarness,
  replaySession,
  followup,
  ScriptedAdapter,
  textResponse,
  usageResponse,
  errorFinish,
  toolCall,
} from './harness.ts'
function withUsage(chunks: ReturnType<typeof toolCall>, inputTokens: number) {
  return [
    ...chunks.slice(0, -1),
    { type: 'usage' as const, usage: { inputTokens, outputTokens: 20 } },
    chunks.at(-1)!,
  ]
}
it('hard-cap pressure crosses multiple windows in the same turn, preserving only effective state', async () => {
  const { ctx, agent, session } = await engineHarness('hard-cap')
  ctx.systemPrompt.context({
    name: 'authorization',
    order: 10,
    text: 'CURRENT_AUTHORIZATION_POLICY',
  })
  ctx.tools.register(
    defineTool({
      name: 'material',
      description: 'Read material',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: () => [{ type: 'text', text: 'material '.repeat(2000) }],
      },
      execute: async () => ({ ok: true }),
    }),
  )
  const adapter = new ScriptedAdapter([
    usageResponse('old response '.repeat(2000), 95000),
    withUsage(toolCall('material', '{}', 'm1'), 95000),
    withUsage(toolCall('material', '{}', 'm2'), 95000),
    textResponse('finished after pressure'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'old request')
  await followup(agent, 'NEW_TASK_INPUT')
  expect(countRollovers(session)).toBe(3)
  expect(
    session
      .snapshotEvents()
      .filter((e) => e.type === 'compaction/start')
      .map((e) => e.data.turn),
  ).toEqual([2, 2, 2])
  expect(JSON.stringify(adapter.requests[1])).toContain('NEW_TASK_INPUT')
  const input=adapter.requests[1]!.find(m=>m.content.some(b=>b.type==='text'&&b.text==='NEW_TASK_INPUT'))!
  expect(input.content.filter(b=>b.type==='text'&&'contextItemId' in b)).toEqual([{type:'text',text:'\n[id: 1]',contextItemId:'1'}])
  expect(JSON.stringify(adapter.requests[1])).not.toContain('old response')
  expect(JSON.stringify(adapter.requests.at(-1))).toContain(
    'CURRENT_AUTHORIZATION_POLICY',
  )
  expect(adapter.requests).toHaveLength(4)
})
it('overflow retries only after shrinking and stops when fixed-only input overflows again', async () => {
  const { ctx, agent, session } = await engineHarness('overflow')
  let state = 'before'
  ctx.systemPrompt.context({
    name: 'effective-state',
    order: 10,
    text: () => `STATE=${state}`,
  })
  const adapter = new ScriptedAdapter([
    textResponse('old material '.repeat(3000)),
    errorFinish('capacity', CONTEXT_WINDOW_EXCEEDED_CODE),
    errorFinish('still too large', CONTEXT_WINDOW_EXCEEDED_CODE),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'old user')
  state = 'current'
  await followup(agent, 'trigger overflow')
  expect(countRollovers(session)).toBe(1)
  expect(adapter.requests).toHaveLength(3)
  expect(JSON.stringify(adapter.requests[2])).toContain('STATE=current')
  expect(JSON.stringify(adapter.requests[2])).not.toContain('old material')
  expect(session.snapshotEvents().at(-1)).toMatchObject({
    type: 'turn/end',
    data: { reason: { kind: 'error' } },
  })
})
it('keeps the selected effort when retrying a request after an overflow reset', async () => {
  const { ctx, agent, session } = await engineHarness('overflow-effort')
  const high = ReasoningEffortId('high')
  const low = ReasoningEffortId('low')
  const efforts: Array<ReasoningEffortId | undefined> = []
  class EffortAdapter extends ScriptedAdapter {
    override async resolveModel(provider: string, model: string) {
      return {
        ...await super.resolveModel(provider, model),
        reasoning: {
          efforts: [{ id: low, name: 'Low' }, { id: high, name: 'High' }],
          defaultEffort: high,
        },
      }
    }
    override async *stream(options: Parameters<ScriptedAdapter['stream']>[0]) {
      efforts.push(options.reasoningEffort)
      yield* super.stream(options)
    }
  }
  ctx.llm.registerAdapter(['mock'], new EffortAdapter([
    textResponse('old material '.repeat(3000)),
    errorFinish('capacity', CONTEXT_WINDOW_EXCEEDED_CODE),
    textResponse('retried'),
  ]))
  await followup(agent, 'use default effort')
  agent.model.select({ provider: 'mock', model: 'mock', reasoningEffort: low })
  await followup(agent, 'use low effort')
  expect(countRollovers(session)).toBe(1)
  expect(efforts).toEqual([high, low, low])
  expect(session.requestHeader()?.config.reasoningEffort).toBe(low)
})

it('manual reset uses the idle lease and rejects a non-shrinking context', async () => {
  const { ctx, engine, agent, session } = await engineHarness('manual')
  const adapter = new ScriptedAdapter([textResponse('evidence '.repeat(1000))])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'question')
  expect(
    await engine.compactNow(agent, new AbortController().signal),
  ).not.toBeNull()
  expect(countRollovers(session)).toBe(1)
  await expect(
    engine.compactNow(agent, new AbortController().signal),
  ).rejects.toThrow(/not smaller|no conversational progress/)
  expect(countRollovers(session)).toBe(1)
})

it.each(['pressure', 'overflow'] as const)('keeps consumed Inbox work retrievable without automatic task replay after %s reset', async reason => {
  const { ctx, agent, session } = await engineHarness(`inbox-${reason}`, {}, { maxTokens: 32768 })
  await new NotesStore(NotesStore.directoryFor(agent.id, session.id)).write('checkpoint.md', 'Old greeting completed. No new work.')
  ctx.tools.register(defineTool({
    name: 'inbox', description: 'Read incoming work', parameters: {},
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async () => ({ messages: [{ id: 'new-message-629', sender: { type: 'user', is_owner: true }, text: 'LATEST_TASK_629: read my journal and list the todos' }], observation: 'live' }),
  }))
  ctx.tools.register(defineTool({
    name: 'material', description: 'Read background material', parameters: {},
    output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'background '.repeat(16000) }] },
    execute: async () => ({ ok: true }),
  }))
  const scripts = [
    textResponse('old completed material '.repeat(1000)),
    toolCall('inbox', '{}', 'inbox-read'),
    reason === 'pressure'
      ? withUsage(toolCall('material', '{}', 'large-read'), 223853)
      : errorFinish('capacity', CONTEXT_WINDOW_EXCEEDED_CODE),
    textResponse('request inspection only; this is not product acceptance'),
  ]
  class ProductionWindowAdapter extends ScriptedAdapter {
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, context: { contextWindow: 258400 } }
    }
  }
  const adapter = new ProductionWindowAdapter(scripts)
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'old greeting')
  await followup(agent, 'System wake: check your inbox')
  expect(countRollovers(session)).toBe(1)
  const request = adapter.requests.at(-1)!.flatMap(message => message.content
    .filter(block => block.type === 'text').map(block => block.text)).join('\n')
  expect(request).not.toContain('<interrupted_turn>')
  expect(request).not.toContain('LATEST_TASK_629') // Raw task bodies still require History.
  expect(request).not.toContain('Old greeting completed.')
  const restored = await replaySession(ctx, session)
  const page = searchHistory(restored, { role: 'tool', tool_name: 'inbox' })
  expect(page.items).toHaveLength(1)
  expect(page.items[0]).toMatchObject({ role: 'tool' })
  expect(page.items[0]).not.toHaveProperty('turn_id')
  expect(page.items[0]!.content).toContain('LATEST_TASK_629')
  expect(page.items[0]!.content).toContain('new-message-629')
  expect(searchHistory(restored, { role: 'user', query: 'System wake' }).items.map(item => item.content)).toEqual(['System wake: check your inbox'])
})


it.each([
  { label: 'keeps the current task when pruning removes pressure', extraText: '', resets: 0, explicit: false },
  { label: 'still resets when non-tool content remains over the hard limit', extraText: 'UNPRUNABLE '.repeat(100000), resets: 1, explicit: false },
  { label: 'honors an explicit new window without substituting a prune', extraText: '', resets: 1, explicit: true },
])('$label', async ({ extraText, resets, explicit }) => {
  const { ctx, agent, session } = await engineHarness(`native-prune-${resets}`, {}, { maxTokens: 32768 })
  await ctx.plugin(ToolResultPruner)
  ctx.tools.register(defineTool({
    name: 'material', description: 'Read one archival volume', parameters: {},
    output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'SOURCE_HEAD\n' + 'archive material '.repeat(2644) + '\nSOURCE_TAIL' }] },
    execute: async () => ({ ok: true }),
  }))
  const calls = Array.from({ length: 25 }, (_, index) => toolCall('material', '{}', `volume-${index}`)
    .slice(0, -1).map(chunk => 'index' in chunk ? { ...chunk, index: index + (extraText ? 1 : 0) } : chunk)).flat()
  class ProductionWindowAdapter extends ScriptedAdapter {
    override async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model, context: { contextWindow: 258400 } }
    }
  }
  const adapter = new ProductionWindowAdapter([
    [...(extraText ? textResponse(extraText).slice(0, -1) : []), ...calls, ...(explicit ? toolCall('new_context', '{}', 'explicit-reset').slice(0, -1).map(chunk => 'index' in chunk ? { ...chunk, index: 25 } : chunk) : []), { type: 'finish', reason: { kind: 'tool-calls' } }],
    textResponse('request inspection only; real delivery is separately verified'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'CURRENT_INBOX_TASK: inspect every volume before reporting todos')
  const events = session.snapshotEvents()
  expect(events.filter(e => {
    if (e.type !== 'compaction/prune') return false
    const next = events[e.seq + 1]
    return next?.type === 'tool/result' && e.data.shadowedTokenCount > ctx.tokenMeter.estimateMessage(next.data.message)
  })).toHaveLength(explicit ? 0 : 25)
  expect(countRollovers(session)).toBe(resets)
  expect(adapter.requests).toHaveLength(2)
  const requestText = adapter.requests[1]!.flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text)).join('\n')
  if (resets === 0) {
    expect(requestText).toContain('CURRENT_INBOX_TASK')
    expect(requestText.match(/tool result middle pruned/g)).toHaveLength(25)
    expect(requestText.length).toBeLessThan(150000)
  } else {
    expect(requestText).not.toContain('UNPRUNABLE')
  }
  // The native replacements retain source links; originals remain in the durable log.
  const originalResults = events.filter(e => e.type === 'tool/result').filter(e => e.surfaceOp === 'append')
  expect(originalResults).toHaveLength(explicit ? 26 : 25)
  expect(originalResults[0]!.data.message.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('archive material '.repeat(1000)) })
  const restored = await replaySession(ctx, session, events)
  expect(restored.deriveMessages()).toEqual(session.deriveMessages())
})

it('uses native pruning for the public pressure entry before the hard limit', async () => {
  const { ctx, engine, agent, session } = await engineHarness('public-native-prune')
  await ctx.plugin(ToolResultPruner)
  ctx.llm.registerAdapter(['mock'], new ScriptedAdapter([textResponse('ready')]))
  await followup(agent, 'setup')
  appendExchange(session, 2, 'x'.repeat(150000), true)
  const before = budget(agent, ctx.tokenMeter, engine.config)
  expect(before.T).toBeGreaterThanOrEqual(before.W)
  expect(before.T).toBeLessThan(before.H)
  expect(await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal)).toBeNull()
  expect(session.snapshotEvents().filter(e => e.type === 'compaction/prune')).toHaveLength(1)
  expect(budget(agent, ctx.tokenMeter, engine.config).T).toBeLessThan(before.W)
  expect(countRollovers(session)).toBe(0)
})

it('prunes native tool results before the existing provider-overflow reset', async () => {
  const { ctx, agent, session } = await engineHarness('overflow-native-prune')
  await ctx.plugin(ToolResultPruner)
  ctx.tools.register(defineTool({
    name: 'material', description: 'Read material', parameters: {},
    output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'archive '.repeat(5000) }] },
    execute: async () => ({ ok: true }),
  }))
  const adapter = new ScriptedAdapter([
    toolCall('material', '{}'),
    errorFinish('capacity', CONTEXT_WINDOW_EXCEEDED_CODE),
    textResponse('retried'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'read material')
  // Below W, the first continuation still receives the original result.
  expect(JSON.stringify(adapter.requests[1])).toContain('archive '.repeat(1000))
  const events = session.snapshotEvents()
  const prune = events.find(e => e.type === 'compaction/prune')
  expect(prune).toBeDefined()
  expect(prune!.seq).toBeLessThan(events.find(e => e.type === 'compaction/start')!.seq)
  expect(countRollovers(session)).toBe(1)
  expect(adapter.requests).toHaveLength(3)
})

it('counts active tool schema tokens during pre-step admission and filters restricted tools', async () => {
  const { ctx, engine, agent } = await engineHarness('tool-schema-budget')
  const { estimateToolsTokens } = await import('@deepseek-ai/dsh-token-meter/estimate')
  ctx.tools.register(
    defineTool({
      name: 'active_heavy_tool',
      description: 'Active schema '.repeat(200),
      parameters: {
        payload: { type: 'string', description: 'Payload '.repeat(100) },
      },
      output: { schema: { type: 'json' }, render: () => [] },
      execute: async () => ({}),
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'inactive_heavy_tool',
      description: 'Inactive schema '.repeat(800),
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [] },
      execute: async () => ({}),
    }),
  )
  agent.ctx.tools.restrict({ deny: ['inactive_heavy_tool'] })
  expect(ctx.tools.get('inactive_heavy_tool')).toBeDefined()
  expect(ctx.tools.get('inactive_heavy_tool', agent)).toBeUndefined()
  const adapter = new ScriptedAdapter([
    textResponse('first'),
    textResponse('second'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'hello')
  const headerTools = agent.session.requestHeader()?.tools ?? []
  expect(headerTools.some(t => t.name === 'active_heavy_tool')).toBe(true)
  expect(headerTools.some(t => t.name === 'inactive_heavy_tool')).toBe(false)
  const toolTokens = estimateToolsTokens(agent.session.requestHeader())
  expect(toolTokens).toBeGreaterThan(200)
  const reading = budget(agent, ctx.tokenMeter, engine.config)
  expect(reading.fixed_tokens).toBeGreaterThan(toolTokens)
})

it('rolls over before the first small-model request when switching from a large context window', async () => {
  const { ctx, agent, session } = await engineHarness('model-switch-shrink', {}, { maxTokens: 4000 })
  class DualWindowAdapter extends ScriptedAdapter {
    readonly models: string[] = []
    override async resolveModel(provider: string, model: string) {
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: model === 'small' ? 24000 : 200000 },
        systemPromptUpdate: 'in-history' as const,
      }
    }
    override async *stream(options: Parameters<ScriptedAdapter['stream']>[0]) {
      this.models.push(options.model)
      yield* super.stream(options)
    }
  }
  let phase = 'one'
  ctx.systemPrompt.section({
    name: 'dynamic-mode',
    order: 2400,
    text: () => `DYNAMIC_PHASE:${phase}`,
  })
  const adapter = new DualWindowAdapter([
    usageResponse('first large answer '.repeat(2500), 30000),
    usageResponse('second large answer '.repeat(2500), 35000),
    textResponse('small model succeeded cleanly'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  await followup(agent, 'turn one on large model')
  phase = 'two'
  await followup(agent, 'turn two appends in-history system message')
  expect(
    session.deriveMessages().filter(m => m.role === 'system'),
  ).toHaveLength(2)
  expect(countRollovers(session)).toBe(0)

  agent.model.select({ provider: 'mock', model: 'small' })
  await followup(agent, 'continue on smaller model')
  expect(countRollovers(session)).toBe(1)
  expect(adapter.models).toEqual(['mock', 'mock', 'small'])
  const smallRequest = adapter.requests[2]!
  expect(JSON.stringify(smallRequest)).not.toContain('first large answer')
  expect(JSON.stringify(smallRequest)).toContain('continue on smaller model')
  const reminderBlocks = smallRequest
    .flatMap(m => m.content)
    .filter(b => b.type === 'text' && b.text.includes('<system-reminder>'))
  expect(reminderBlocks).toHaveLength(1)
})
