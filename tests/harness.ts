/**
 * Shared test harness: a real cordis context with public published prerequisite
 * services and scripted LLM adapters.
 *
 * @module tests/harness
 */

import { join } from 'node:path'
import { afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

import {
  createDetachedSession,
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  LlmResolvedModelInfo,
  Message,
  StreamChunk,
  GenerateOptions,
  RequestMessage,
} from '@deepseek-ai/dsh-llm'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

export const MODEL = 'mock'
const harnesses = new WeakMap<
  Context,
  Awaited<ReturnType<typeof mountAgentLoopTestHarness>>
>()

/** The scripted adapter's per-request chunk script. */
export type StreamScript = readonly StreamChunk[][]

/** The context window the mock adapters advertise. */
export const CONTEXT_WINDOW = 100_000

/** One text answer per request, with a large advertised context window. */
export class TextAdapter extends LlmAdapter {
  readonly requests: RequestMessage[][] = []

  override resolveModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: CONTEXT_WINDOW },
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push([...options.messages])
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: 'answer' },
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * One scripted chunk sequence per request. Script entries are consumed in
 * order; a final entry repeats when the script is exhausted.
 */
export class ScriptedAdapter extends LlmAdapter {
  readonly requests: RequestMessage[][] = []

  constructor(private readonly script: StreamScript) {
    super()
  }

  override resolveModel(
    provider: string,
    model: string,
  ): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: CONTEXT_WINDOW },
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push([...options.messages])
    const entry =
      this.script[Math.min(this.requests.length - 1, this.script.length - 1)]
    if (entry === undefined)
      throw new Error('scripted adapter ran out of entries')
    for (const chunk of entry) yield chunk
  }
}

/** One streamed text answer with the given content. */
export function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One streamed `new_context` tool call with the given JSON arguments. */
export function newContextCall(
  argumentsJson: string,
  callId = 'c1',
): StreamChunk[] {
  return toolCall('new_context', argumentsJson, callId)
}

/** One streamed tool call for any registered tool name. */
export function toolCall(
  name: string,
  argumentsJson: string,
  callId = 'c1',
): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    {
      type: 'tool-call-delta',
      index: 0,
      id: ToolCallId(callId),
      name,
      argumentsDelta: argumentsJson.slice(0, 5),
    },
    {
      type: 'tool-call-delta',
      index: 0,
      id: ToolCallId(callId),
      argumentsDelta: argumentsJson.slice(5),
    },
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: ToolCallId(callId),
        name,
        arguments: argumentsJson,
      },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/**
 * Mount the public release prerequisite stack and real AgentLoop test driver.
 */
export async function mountTestContext(): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  harnesses.set(ctx, harness)
  await ctx.plugin(TokenMeter)
  return ctx
}

/**
 * Append one closed conversational exchange to a session: direct user message,
 * assistant tool call, tool result, assistant answer, all inside one turn.
 */
export function appendExchange(
  session: Session,
  turn: number,
  text: string,
  withToolCall = false,
): void {
  session.append('turn/start', { turn })
  session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: `user: ${text}` }],
      source: { kind: 'user' },
    }),
    { surfaceOp: 'append' },
  )
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) {
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
  }
  session.append(
    'assistant/message',
    {
      stream: [],
      turn,
      step: 1,
      message: createAssistantMessage({
        content: withToolCall
          ? [
              {
                type: 'tool-call',
                id: ToolCallId(`t${turn}`),
                name: 'demo_tool',
                arguments: '{"x":1}',
              },
            ]
          : [{ type: 'text', text: `assistant: ${text}` }],
        source: { provider: MODEL, model: MODEL },
      }),
    },
    { surfaceOp: 'append' },
  )
  if (withToolCall) {
    session.append(
      'tool/result',
      {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId: ToolCallId(`t${turn}`),
          content: [{ type: 'text', text: `result: ${text}` }],
          isError: false,
        }),
      },
      { surfaceOp: 'append' },
    )
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/** Construct an independent log with the same registered state and meter as live Agents. */
export async function sessionFixture(id: string) {
  const ctx = await mountTestContext()
  cleanup.push(async () => {
    await ctx.fiber.dispose()
  })
  const session = await createDetachedSession(ctx, { id: SessionId(id) })
  return { ctx, session }
}

/** Rebuild a log through the mounted SessionData provider, preserving its original header. */
export function replaySession(ctx: Context, session: Session, seed = session.snapshotEvents()) {
  return createDetachedSession(ctx, { id: session.id, header: session.header, seed })
}

/** A closed multi-turn session with tool calls in the early exchanges. */
export async function closedConversation(turns = 4): Promise<Session> {
  const { session } = await sessionFixture(`closed-${turns}-${Math.random().toString(36).slice(2, 8)}`)
  for (let index = 1; index <= turns; index += 1) {
    appendExchange(session, index, `exchange ${index}`, index <= 2)
  }
  return session
}

/** The text of every derived model-visible message, in request order. */
export function derivedTexts(session: Session): string[] {
  return session
    .deriveMessages()
    .map((message: Message) =>
      message.content
        .map((block) =>
          block.type === 'text' ? block.text : `[${block.type}]`,
        )
        .join(''),
    )
}

// ---- engine test harness (shared by engine.spec.ts and safety.spec.ts) ----

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ContextRolloverEngine } from '../src/index.ts'
import type { RolloverConfig } from '../src/config.ts'

/** A notes base directory for one test. */
export async function tempNotesDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rollover-engine-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

export interface EngineHarness {
  readonly ctx: Context
  readonly engine: ContextRolloverEngine
  readonly agent: Agent
  readonly session: Session
  readonly notesBase: string
}

/** Mount one engine over the standard test stack with a temp notes base. */
export async function engineHarness(
  id: string,
  config: Partial<RolloverConfig> = {},
  options: { maxTokens?: number } = { maxTokens: 10000 },
): Promise<EngineHarness> {
  const ctx = await mountTestContext()
  const notesBase = await tempNotesDir()
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = notesBase
  cleanup.push(async () => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
  })
  cleanup.push(async () => {
    await ctx.fiber.dispose()
  })
  await ctx.plugin(ContextRolloverEngine, config)
  const engine = ctx.compaction
  if (!(engine instanceof ContextRolloverEngine))
    throw new Error('agent-context did not mount as the compaction service')
  const agent = await harnesses
    .get(ctx)!
    .create(SessionId(id), { provider: MODEL, model: MODEL, ...options })
  return { ctx, engine, agent, session: agent.session, notesBase }
}

/** One scripted response with an honest usage baseline of `inputTokens`. */
export function usageResponse(
  text: string,
  inputTokens: number,
): StreamChunk[] {
  return [
    ...textResponse(text).slice(0, -1),
    { type: 'usage', usage: { inputTokens, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** One scripted response that fails with the given provider failure code. */
export function errorFinish(message: string, code: string): StreamChunk[] {
  return [
    { type: 'finish', reason: { kind: 'error', failure: { message, code } } },
  ]
}

/**
 * The plugin-attributed pressure reminder texts in the durable log.
 *
 * never disagree with the engine about what counts as a delivered reminder.
 */
/** Send one direct user message to the agent and wait for the turn to close. */
export async function followup(agent: Agent, text: string): Promise<void> {
  agent.followup(
    createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }),
  )
  await agent.whenIdle()
}

/** Seed `count` small exchanges so a rollover has real content to shadow. */
export async function seedExchanges(
  agent: Agent,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await followup(agent, `research question ${index}`)
  }
}
