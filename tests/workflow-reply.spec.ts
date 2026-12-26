import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { installSteerWake } from '../lib/wake-core.js'

const definition = {
  name: 'job_output',
  parameters: {
    type: 'object', required: ['job_id'], additionalProperties: false,
    properties: { job_id: { type: 'string' }, wait: { type: 'boolean' }, timeout_ms: { type: 'number' } },
  },
  output: { schema: {
    type: 'object', required: ['text', 'job'],
    properties: {
      text: { type: 'string' },
      job: {
        type: 'object', required: ['id', 'kind', 'status'],
        properties: { id: { type: 'string' }, kind: { type: 'string' }, status: { type: 'string' } },
      },
    },
  } },
}

// Reproduce the host boundary: native wait releases, Steer is claimed, then the model may re-wait.
function fixture({ inject = false, deliveredId = 'steer', text = '', kind = 'workflow' } = {}) {
  const events = new EventEmitter()
  const session = { id: 'lead' }
  const message = { id: 'steer', role: 'user', source: { kind: 'user' } }
  const nextStep: typeof message[] = []
  const agent = {
    session, id: session.id, inbox: { nextStep }, async whenIdle() {},
    steer(input: typeof message) {
      nextStep.push(input)
      events.emit('agent/inbox/inserted', { agent, message: input })
    },
  }
  const job = { id: 'work', owner: agent.id, kind, status: 'running' }
  const jobs = { get: (id: string) => ({ ...job, id }) }
  const ctx = {
    on: events.on.bind(events), effect: () => {}, agents: { list: () => [agent] },
    get: (name: string) => name === 'jobs' ? jobs : undefined,
    agentTeams: { tryMembership: () => ({ role: 'lead' }) },
  }
  const insert = agent.steer
  installSteerWake(ctx as unknown as Parameters<typeof installSteerWake>[0])
  const exec = {
    agent, name: 'job_output', definition, signal: new AbortController().signal,
    arguments: { job_id: job.id, wait: true }, callId: 'wait',
  }
  const append = (type: string, data: object) => events.emit('session/event', session, { type, data })
  if (inject) insert(message)
  else agent.steer(message)
  events.emit('tools/result', exec, {
    isError: false, content: [], value: { text: '', job: { ...job, detail: 'user steered' } },
  })
  nextStep.shift()
  events.emit('agent/inbox/claimed', { agent, message, turn: 1 })
  append('step/start', { turn: 1, step: 2 })
  append('user/message', { ...message, id: deliveredId })
  append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'I know the answer' },
    ...(text ? [{ type: 'text', text }] : []),
    { type: 'tool-call', id: 'retry', name: exec.name, arguments: JSON.stringify(exec.arguments) },
  ] } })
  const native = vi.fn(async () => ({ isError: false, content: [] }))
  const [execute] = events.listeners('tools/execute')
  const retry = (overrides = {}) => execute!({ ...exec, callId: 'retry', ...overrides }, native)
  return { retry, native, job, append }
}

it('defers a silent re-wait once, without executing the wait or treating thinking as a reply', async () => {
  const { retry, native } = fixture({ text: '  \n' })
  expect(await retry()).toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED' } } })
  expect(native).not.toHaveBeenCalled()
  await retry()
  expect(native).toHaveBeenCalledTimes(1)
})

it.each([
  ['visible answer beside the tool call', { text: 'The answer is 95.' }],
  ['user injection without Steer', { inject: true }],
  ['unrelated delivered message', { deliveredId: 'other' }],
  ['non-workflow job', { kind: 'shell' }],
] as const)('preserves native waiting for %s', async (_, options) => {
  const { retry, native } = fixture(options)
  await retry()
  expect(native).toHaveBeenCalledOnce()
})

it.each([
  ['another job', { arguments: { job_id: 'other', wait: true } }],
  ['nonblocking read', { arguments: { job_id: 'work', wait: false } }],
  ['nested wait', { parent: { name: 'run_code' } }],
  ['caller Stop', { signal: AbortSignal.abort() }],
  ['invalid timeout', { arguments: { job_id: 'work', wait: true, timeout_ms: -1 } }],
  ['invalid arguments', { arguments: { job_id: 'work', wait: true, extra: true } }],
  ['unavailable tool', { definition: undefined }],
] as const)('leaves %s to the host', async (_, overrides) => {
  const { retry, native } = fixture()
  await retry(overrides)
  expect(native).toHaveBeenCalledOnce()
})

it.each([
  ['completed', { status: 'completed' }],
  ['stopping', { status: 'stopping' }],
  ['owned by another session', { owner: 'other' }],
] as const)('leaves a job now %s to the host', async (_, changes) => {
  const { retry, native, job } = fixture()
  Object.assign(job, changes)
  await retry()
  expect(native).toHaveBeenCalledOnce()
})

it('does not carry a reply obligation into another turn', async () => {
  const { retry, native, append } = fixture()
  append('turn/end', { turn: 1 })
  append('turn/start', { turn: 2 })
  await retry()
  expect(native).toHaveBeenCalledOnce()
})
