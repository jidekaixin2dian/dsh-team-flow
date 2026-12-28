import { expect, it, vi } from 'vitest'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { WorkflowResult, WorkflowRun, WorkflowStartRequest } from '@deepseek-ai/dsh-workflow'
import { toolCallResponse } from 'm1-upstream/packages/core/agent-loop/tests/mock-adapter.ts'
import * as compat from '../lib/index.js'
import { input, setup } from './harness.ts'

it.runIf(['rc1', 'rc5', '0.2.3-alpha.2', '0.2.3-alpha.3'].includes(process.env.TEAM_FLOW_HOST ?? ''))('defers the next foreground workflow without stopping active work', async () => {
  const [{ WorkflowEngine, WorkflowRunId }, WorkflowTool, { default: LocalJobs }, ToolJobs] = await Promise.all([
    import('@deepseek-ai/dsh-workflow'),
    import('@deepseek-ai/dsh-tool-workflow'),
    import('@deepseek-ai/dsh-jobs-local'),
    import('@deepseek-ai/dsh-tool-jobs'),
  ])
  const workflowToolName = 'team_workflow'
  const active = Promise.withResolvers<WorkflowResult>()
  const completed: WorkflowResult = { stopReason: 'completed', agentsStarted: 0, value: 1 }
  const calls: WorkflowStartRequest[] = []
  const cancelled = vi.fn()
  class StubEngine extends WorkflowEngine {
    start(request: WorkflowStartRequest): WorkflowRun {
      calls.push(request)
      return {
        id: WorkflowRunId(`run-${calls.length}`),
        meta: request.meta,
        result: request.meta.name === 'first' ? active.promise : Promise.resolve(completed),
        cancel: cancelled,
        async dispose() {},
      }
    }
  }
  const args = (name: string) => ({ script: 'return 1', meta: { name, description: 'Test workflow' } })
  const first = toolCallResponse('workflow-1', workflowToolName, args('first'))
  const second = toolCallResponse('workflow-2', workflowToolName, args('second'))
  const h = await setup('workflow-steer', {
    toolTeam: false,
    leadScript: [[...first.slice(0, -2), ...second.map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk)]],
    prepare: async ctx => {
      await ctx.plugin(LocalJobs)
      await ctx.plugin(ToolJobs)
      await ctx.plugin(StubEngine)
      await ctx.plugin(WorkflowTool, { toolName: workflowToolName })
      await ctx.plugin(compat, { workflowToolName })
    },
  })
  const steer = input()
  h.lead.followup(input())
  try {
    await expect.poll(() => calls.map(call => call.meta.name)).toEqual(['first'])
    h.lead.inject(input())
    h.lead.followup(input())
    expect(await h.execute(workflowToolName, args('ordinary'))).toMatchObject({ isError: false })

    h.lead.steer(steer)
    expect(await h.execute(workflowToolName, { ...args('explicit-foreground'), run_in_background: false }))
      .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_DEFERRED' } } })
    expect(await h.execute(workflowToolName, { ...args('background'), run_in_background: true }))
      .toMatchObject({ isError: false, value: { kind: 'background' } })
    expect(await h.execute(workflowToolName, { meta: args('invalid').meta }))
      .toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
    const signal = new AbortController().signal
    const lift = h.lead.ctx.tools.restrict({ deny: [workflowToolName] })
    const admission = await (async () => {
      if ('setRoot' in h.ctx.tools) {
        const { ToolStep } = await import('m1-upstream/packages/core/tools/src/step.ts')
        return { toolStep: ToolStep.capture(h.ctx.tools, h.lead) }
      }
      return { toolSet: await h.ctx.tools.resolve({ agent: h.lead, modelSelection: { provider: 'mock', model: 'mock' }, signal }) }
    })().finally(lift)
    try {
      expect(h.ctx.tools.get(workflowToolName, h.lead)).toBeDefined()
      const batch = await h.ctx.tools.execute({
        agent: h.lead, signal, ...admission,
        calls: [{ id: ToolCallId('unavailable'), name: workflowToolName, arguments: JSON.stringify(args('unavailable')) }],
      })
      expect(batch.results[0]?.result)
        .toMatchObject({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
    } finally {
      admission.toolSet?.dispose()
    }
    expect(calls[0]?.signal?.aborted).toBe(false)
    expect(h.child?.status).toBe('running')
    expect(h.claims.some(claim => claim.id === steer.id)).toBe(false)
  } finally {
    active.resolve(completed)
  }
  await h.lead.whenIdle()
  expect(calls.map(call => call.meta.name)).toEqual(['first', 'ordinary', 'background'])
  expect(cancelled).not.toHaveBeenCalled()
  expect(h.results.filter(row => row.name === workflowToolName).at(-1)?.result).toMatchObject({
    isError: true,
    error: { info: { code: 'TEAM_FLOW_WORKFLOW_DEFERRED' } },
  })
  expect(h.claims.filter(claim => claim.id === steer.id)).toHaveLength(1)
  expect(await h.execute(workflowToolName, args('after-steer'))).toMatchObject({ isError: false })
})

function toolCallsResponse(calls: Array<{ id: string; name: string; args: object }>) {
  const chunks: Array<Record<string, unknown>> = []
  calls.forEach((call, index) => {
    const id = ToolCallId(call.id)
    const argumentsJson = JSON.stringify(call.args)
    chunks.push(
      { type: 'block-start', index, blockType: 'tool-call' },
      { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: argumentsJson.slice(0, 5) },
      { type: 'tool-call-delta', index, id, argumentsDelta: argumentsJson.slice(5) },
      { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: argumentsJson } },
    )
  })
  chunks.push({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }, { type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

it.runIf(process.env.TEAM_FLOW_HOST === '0.2.3-alpha.3')('lets the Lead answer a Steer before resuming the same workflow job', async () => {
  const [{ default: LocalJobs }, ToolJobs] = await Promise.all([
    import('@deepseek-ai/dsh-jobs-local'), import('@deepseek-ai/dsh-tool-jobs'),
  ])
  let jobId: string
  const wait = (id: string, text?: string) => () => toolCallResponse(id, 'job_output', { job_id: jobId, wait: true }, text)
  const h = await setup('workflow-reply', {
    child: false,
    toolTeam: false,
    leadScript: [wait('first'), wait('silent'), wait('resume', 'The answer is 95.')],
    prepare: async ctx => {
      await ctx.plugin(LocalJobs)
      await ctx.plugin(ToolJobs)
      await ctx.plugin(compat)
    },
  })
  const done = Promise.withResolvers<{ status: 'completed'; result: string }>()
  const cancel = vi.fn()
  jobId = h.ctx.jobs.start({
    kind: 'workflow', label: 'timer', owner: h.lead.id,
    run: () => ({ cancel, done: done.promise }),
  })
  const waits = vi.spyOn(h.ctx.jobs, 'wait')
  const steer = input()
  h.lead.followup(input())
  try {
    await expect.poll(() => waits.mock.calls.length, { timeout: 5000 }).toBe(1)
    h.lead.steer(steer)
    await expect.poll(() => waits.mock.calls.length, { timeout: 5000 }).toBe(2)
    expect(h.results[1]?.result).toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED' } } })
    expect(h.claims.filter(claim => claim.id === steer.id)).toHaveLength(1)
    expect(cancel).not.toHaveBeenCalled()
  } finally {
    done.resolve({ status: 'completed', result: 'timer finished' })
    waits.mockRestore()
  }
  await h.lead.whenIdle()
  expect(h.results[2]?.result).toMatchObject({ isError: false, value: { text: 'timer finished', job: { id: jobId, status: 'completed' } } })
})

for (const first of ['A', 'B'] as const) {
  it.runIf(process.env.TEAM_FLOW_HOST === '0.2.3-alpha.3')(`defers a silent re-wait of ${first} once when one Steer released two workflow jobs`, async () => {
    const [{ default: LocalJobs }, ToolJobs] = await Promise.all([
      import('@deepseek-ai/dsh-jobs-local'), import('@deepseek-ai/dsh-tool-jobs'),
    ])
    let jobA = '', jobB = ''
    const target = () => first === 'A' ? jobA : jobB
    const wait = (id: string, job: () => string, text?: string) => () => toolCallResponse(id, 'job_output', { job_id: job(), wait: true }, text)
    const h = await setup(`workflow-reply-two-${first}`, {
      child: false,
      toolTeam: false,
      leadScript: [
        () => toolCallsResponse([
          { id: 'wait-a', name: 'job_output', args: { job_id: jobA, wait: true } },
          { id: 'wait-b', name: 'job_output', args: { job_id: jobB, wait: true } },
        ]),
        wait('retry', target),
        wait('resume', target, 'The answer is 95.'),
      ],
      prepare: async ctx => {
        await ctx.plugin(LocalJobs)
        await ctx.plugin(ToolJobs)
        await ctx.plugin(compat)
      },
    })
    const doneA = Promise.withResolvers<{ status: 'completed'; result: string }>()
    const doneB = Promise.withResolvers<{ status: 'completed'; result: string }>()
    const cancelA = vi.fn(), cancelB = vi.fn()
    jobA = h.ctx.jobs.start({ kind: 'workflow', label: 'A', owner: h.lead.id, run: () => ({ cancel: cancelA, done: doneA.promise }) })
    jobB = h.ctx.jobs.start({ kind: 'workflow', label: 'B', owner: h.lead.id, run: () => ({ cancel: cancelB, done: doneB.promise }) })
    const waits = vi.spyOn(h.ctx.jobs, 'wait')
    const steer = input()
    h.lead.followup(input())
    try {
      await expect.poll(() => waits.mock.calls.length, { timeout: 5000 }).toBe(1)
      h.lead.steer(steer)
      await expect.poll(() => h.results.filter(row => row.name === 'job_output').length, { timeout: 5000 }).toBe(3)
      const outcomes = h.results.filter(row => row.name === 'job_output')
      expect(outcomes[0]?.result).toMatchObject({ isError: false, value: { job: { status: 'running' } } })
      expect(outcomes[1]?.result).toMatchObject({ isError: false, value: { job: { status: 'running' } } })
      expect(outcomes[2]?.result).toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED' } } })
      expect(h.claims.filter(claim => claim.id === steer.id)).toHaveLength(1)
      expect(cancelA).not.toHaveBeenCalled()
      expect(cancelB).not.toHaveBeenCalled()
    } finally {
      doneA.resolve({ status: 'completed', result: 'A finished' })
      doneB.resolve({ status: 'completed', result: 'B finished' })
      waits.mockRestore()
    }
    await h.lead.whenIdle()
    const final = h.results.filter(row => row.name === 'job_output').at(-1)
    expect(final?.result).toMatchObject({ isError: false, value: { job: { id: target(), status: 'completed' } } })
  })
}
