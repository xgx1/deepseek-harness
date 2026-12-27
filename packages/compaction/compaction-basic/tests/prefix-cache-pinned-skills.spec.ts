import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  LlmAdapter,
  type LlmResolvedModelInfo,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import LlmService from '@deepseek-ai/dsh-llm'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { BasicCompactionEngine } from '../src/index.ts'
import { selectCompactableRange } from '../src/region.ts'
import type { SummarizationInput, SummaryResult } from '../src/summarizer.ts'

const SIGNAL = new AbortController().signal
const MODEL = 'test-model'

class FakeCompactionEngine extends BasicCompactionEngine {
  readonly calls: SummarizationInput[] = []
  nextSummary = 'Concise handoff summary.'
  protected override summarize(input: SummarizationInput): Promise<SummaryResult> {
    this.calls.push(input)
    return Promise.resolve({
      summary: [{ type: 'text', text: this.nextSummary }],
      provider: MODEL,
      model: MODEL,
    })
  }
}

function createContext(contextWindow = 40_000): Context {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  void new LlmService(ctx)
  void new MemorySessionDataService(ctx)
  void new SessionStore(ctx)
  void new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  class TestAdapter extends LlmAdapter {
    override stream(): AsyncGenerator<never> { throw new Error('unused in unit test') }
    override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      return Promise.resolve({ provider, id: model, name: model, context: { contextWindow } })
    }
  }
  ctx.llm.registerAdapter([MODEL], new TestAdapter())
  return ctx
}

function fakeAgent(session: Session): Agent {
  return {
    id: session.id,
    session,
    options: { provider: MODEL, model: MODEL },
    model: { current: () => ({ provider: MODEL, model: MODEL }) },
  } as unknown as Agent
}

function skillBlock(name: string, body: string): string {
  return `<skill_content name="${name}">\n<skill_instructions>\n${body}\n</skill_instructions>\n</skill_content>`
}

function appendAssistant(session: Session, turn: number, step: number, content: Parameters<typeof createAssistantMessage>[0]['content']) {
  session.append('step/start', { turn, step })
  const ev = session.append('assistant/message', {
    turn, step, message: createAssistantMessage({ content, source: { provider: MODEL, model: MODEL } }), stream: [],
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step })
  return ev
}

function seedLayer0(session: Session): { sysSeq: number; agentsSeq: number; rtSeq: number; catSeq: number } {
  session.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
  const sys = session.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage('System prompt.'),
  }, { surfaceOp: 'append' })
  const agents = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'AGENTS.md baseline' }],
    source: { kind: 'agent-instructions', form: 'instructions', baseline: true } as never,
  }), { surfaceOp: 'append' })
  const rt = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Runtime context baseline' }],
    source: { kind: 'runtime-context', form: 'context' } as never,
  }), { surfaceOp: 'append' })
  const cat = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Skill catalog baseline' }],
    source: { kind: 'skill-catalog', form: 'instructions' } as never,
  }), { surfaceOp: 'append' })
  return { sysSeq: sys.seq, agentsSeq: agents.seq, rtSeq: rt.seq, catSeq: cat.seq }
}

describe('Layer 0/1 prefix cache preservation, pinned skills LRU, and pruneBeforeFullCompaction', () => {
  it('disables destructive pre-compaction in-place tool-result pruning by default', async () => {
    const ctx = createContext(1_000)
    const pruner = new ToolResultPruner(ctx, { thresholdChars: 100, headChars: 20, tailChars: 10 })
    const pruneSpy = vi.spyOn(pruner, 'pruneSession')
    const compact = new FakeCompactionEngine(ctx, {
      auto: false, headroomTokens: 0, maxTokens: 8192, minSummaryTokens: 1, thresholdRatio: 0.5, quoteTokens: 0,
    })
    const session = await createUnpublishedSession(ctx, { id: SessionId('no-default-prune') })
    session.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('sys') }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'run ' + 'u'.repeat(1_200) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const callId = brandString<ToolCallId>('c-big')
    appendAssistant(session, 1, 1, [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }])
    const toolRes = session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'X'.repeat(3_000) }], isError: false }),
    }, { surfaceOp: 'append' })
    appendAssistant(session, 1, 2, [{ type: 'text', text: 'Done ' + 'd'.repeat(400) }])
    const compacted = await compact.compactIfNeeded(fakeAgent(session), 'pressure', SIGNAL)
    expect(compacted).not.toBeNull()
    expect(pruneSpy).not.toHaveBeenCalled()
    // Summarizer received full unpruned tool result (not middle-pruned in place beforehand)
    expect(JSON.stringify(compact.calls[0])).toContain('X'.repeat(200))
    expect(toolRes.seq).toBeGreaterThan(0)
  })

  it('skips contiguous Layer 0 baseline nodes in selectCompactableRange while compacting later deltas', async () => {
    const ctx = createContext()
    const session = await createUnpublishedSession(ctx, { id: SessionId('layer0-skip') })
    const { sysSeq, agentsSeq, rtSeq, catSeq } = seedLayer0(session)
    const u1 = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'later delta' }], source: { kind: 'runtime-context', form: 'context' } as never }), { surfaceOp: 'append' })
    const a1 = appendAssistant(session, 1, 1, [{ type: 'text', text: 'world' }])

    const range = selectCompactableRange(session, ctx.tokenMeter.measure(session), 0, true)
    expect(range).not.toBeNull()
    expect(range!.start).toBe(u1.seq)
    expect(range!.end).toBe(a1.seq)
    expect(session.surface.nodes.slice(0, 4)).toEqual([sysSeq, agentsSeq, rtSeq, catSeq])
  })

  it('extracts <skill_content> from tool/result and user /skill into Layer 1 after Layer 0, preserving Layer 0 and deduplicating across compactions', async () => {
    const ctx = createContext(40_000)
    const compact = new FakeCompactionEngine(ctx, { auto: false, headroomTokens: 0, maxTokens: 8192, quoteTokens: 0 })
    const session = await createUnpublishedSession(ctx, { id: SessionId('pin-skills-1') })
    const { sysSeq, agentsSeq, rtSeq, catSeq } = seedLayer0(session)

    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: skillBlock('skill-b', 'Skill B instructions ' + 'B'.repeat(200)) }],
      source: { kind: 'skill-invocation', name: 'skill-b', form: 'instructions' } as never,
    }), { surfaceOp: 'append' })
    const c1 = brandString<ToolCallId>('call-skill-a')
    appendAssistant(session, 1, 1, [{ type: 'tool-call', id: c1, name: 'skill', arguments: JSON.stringify({ name: 'skill-a' }) }])
    session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId: c1, content: [{ type: 'text', text: skillBlock('skill-a', 'Skill A instructions ' + 'A'.repeat(200)) }], isError: false }),
    }, { surfaceOp: 'append' })
    appendAssistant(session, 1, 2, [{ type: 'text', text: 'Done turn 1 '.repeat(60) }])

    const range1 = selectCompactableRange(session, ctx.tokenMeter.measure(session), 0, true)!
    await compact.compactRegion(range1.start, range1.end, fakeAgent(session), SIGNAL)

    expect(session.surface.nodes.slice(0, 4)).toEqual([sysSeq, agentsSeq, rtSeq, catSeq])
    expect(session.surface.nodes).toHaveLength(6)
    const pinnedSeq1 = session.surface.nodes[4]!
    const pinnedEv1 = session.eventAt(pinnedSeq1)!
    expect(pinnedEv1.type).toBe('user/message')
    expect((pinnedEv1.data as { source: { kind: string; skills: string[] } }).source).toMatchObject({
      kind: 'pinned-skills',
      skills: ['skill-b', 'skill-a'],
    })

    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Turn 2 question '.repeat(60) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    appendAssistant(session, 1, 3, [{ type: 'text', text: 'Turn 2 answer '.repeat(60) }])

    const range2 = selectCompactableRange(session, ctx.tokenMeter.measure(session), 0, true)!
    expect(range2.start).toBe(session.surface.nodes[5])
    await compact.compactRegion(range2.start, range2.end, fakeAgent(session), SIGNAL)

    expect(session.surface.nodes.slice(0, 5)).toEqual([sysSeq, agentsSeq, rtSeq, catSeq, pinnedSeq1])
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeGreaterThan(0)
  })

  it('enforces pinnedSkillsMaxTokens with gentle LRU eviction and appends a 1-line eviction notice near the summary', async () => {
    const ctx = createContext(40_000)
    const compact = new FakeCompactionEngine(ctx, {
      auto: false, headroomTokens: 0, maxTokens: 8192, quoteTokens: 0, pinnedSkillsMaxTokens: 180,
    })
    const session = await createUnpublishedSession(ctx, { id: SessionId('pin-skills-lru') })
    const { sysSeq, agentsSeq, rtSeq, catSeq } = seedLayer0(session)
    session.append('turn/start', { turn: 1 })

    let stepCounter = 1
    const addSkillTurn = (name: string, bodyLen: number) => {
      const callId = brandString<ToolCallId>(`call-${stepCounter}-${name}`)
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `Use ${name} ` + 'u'.repeat(300) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      appendAssistant(session, 1, stepCounter, [{ type: 'tool-call', id: callId, name: 'skill', arguments: JSON.stringify({ name }) }])
      session.append('tool/result', { turn: 1, step: stepCounter, message: createToolResultMessage({ callId, content: [{ type: 'text', text: skillBlock(name, 'X'.repeat(bodyLen)) }], isError: false }) }, { surfaceOp: 'append' })
      stepCounter += 1
      appendAssistant(session, 1, stepCounter, [{ type: 'text', text: 'Done '.repeat(80) }])
      stepCounter += 1
    }

    addSkillTurn('old-skill', 200)
    addSkillTurn('keep-skill', 200)
    const r1 = selectCompactableRange(session, ctx.tokenMeter.measure(session), 0, true)!
    await compact.compactRegion(r1.start, r1.end, fakeAgent(session), SIGNAL)
    expect((session.eventAt(session.surface.nodes[4]!)!.data as { source: { skills: string[] } }).source.skills).toEqual(['old-skill', 'keep-skill'])

    addSkillTurn('new-skill', 250)
    const r2 = selectCompactableRange(session, ctx.tokenMeter.measure(session), 0, true)!
    await compact.compactRegion(r2.start, r2.end, fakeAgent(session), SIGNAL)

    expect(session.surface.nodes.slice(0, 4)).toEqual([sysSeq, agentsSeq, rtSeq, catSeq])
    const pinnedEv2 = session.eventAt(session.surface.nodes[4]!)!
    expect((pinnedEv2.data as { source: { skills: string[] } }).source.skills).toEqual(['keep-skill', 'new-skill'])
    const checkpointEv = session.eventAt(session.surface.nodes[5]!)!
    const checkpointText = JSON.stringify(checkpointEv.data)
    expect(checkpointText).toContain('已从持久前缀区卸载旧技能 old-skill，如需再用可重新调用 skill 工具加载')
  })
})
