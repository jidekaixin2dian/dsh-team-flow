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

type Listener = (...args: any[]) => unknown
type JobSpec = { id: string; kind?: string; status?: string; owner?: string }
type Options = { jobs?: JobSpec[]; foregroundPwsh?: string }

const userMessage = (id = 'steer') => ({ id, role: 'user', source: { kind: 'user' } })

class EventBus {
  private listeners = new Map<string, Listener[]>()
  on(name: string, listener: Listener): void {
    const list = this.listeners.get(name) ?? []
    list.push(listener)
    this.listeners.set(name, list)
  }
  emit(name: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(name) ?? [])]) listener(...args)
  }
  waterfall(name: string, args: unknown[], native: () => unknown): unknown {
    const queue = [...(this.listeners.get(name) ?? [])]
    const next = (): unknown => {
      const listener = queue.shift()
      return listener ? listener(...args, next) : native()
    }
    return next()
  }
}

// Mirrors the host contract at the point Promise/tool listeners interact:
// released waits return while the Steer is pending; delivery happens at the next step.
function fixture({ jobs: specs = [{ id: 'work' }], foregroundPwsh = 'background' }: Options = {}) {
  const bus = new EventBus()
  const session = { id: 'lead' }
  const nextStep: any[] = []
  const nextTurn: any[] = []
  const jobs = new Map(specs.map(spec => [spec.id, { kind: 'workflow', status: 'running', owner: 'lead', ...spec }]))
  const agent: any = {
    id: 'lead',
    session,
    inbox: { nextStep, nextTurn },
    async whenIdle() {},
    steer(message: any) {
      nextStep.push(message)
      bus.emit('agent/inbox/inserted', { agent, message })
    },
    followup(message: any) {
      nextTurn.push(message)
      bus.emit('agent/inbox/inserted', { agent, message })
    },
    inject(message: any) {
      nextStep.push(message)
      bus.emit('agent/inbox/inserted', { agent, message })
    },
  }
  const ctx = {
    on: (name: string, listener: Listener) => bus.on(name, listener),
    effect: () => {},
    agents: { list: () => [agent] },
    tools: {},
    logger: { warn: vi.fn() },
    get: (name: string) => name === 'jobs' ? { get: (id: string) => jobs.get(id) } : undefined,
    agentTeams: { tryMembership: () => ({ role: 'lead' }) },
  }
  installSteerWake(ctx as unknown as Parameters<typeof installSteerWake>[0], undefined, 'workflow', foregroundPwsh)
  const native = vi.fn(async () => ({ isError: false, content: [] }))
  const append = (type: string, data: object) => bus.emit('session/event', session, { type, data })
  const policy = () => {
    let selected: string | undefined
    bus.emit('team-flow/pwsh-policy', agent, (mode: string) => { selected = mode })
    return selected
  }
  const promotePwsh = (jobId: string) => {
    const mode = policy()
    if (mode !== 'background') return mode
    const exec = { agent, name: 'pwsh', signal: new AbortController().signal, arguments: { run_in_background: false } }
    bus.emit('tools/result', exec, { isError: false, content: [], value: { kind: 'background', jobId } })
    return mode
  }
  const waitResult = (jobId: string) => {
    const job = jobs.get(jobId)
    const exec = {
      agent, name: 'job_output', definition, signal: new AbortController().signal,
      arguments: { job_id: jobId, wait: true }, callId: `wait-${jobId}`,
    }
    bus.emit('tools/result', exec, {
      isError: false, content: [], value: { text: '', job: { ...job, detail: 'user steered' } },
    })
  }
  const claim = (message: any) => {
    const index = nextStep.indexOf(message)
    if (index >= 0) nextStep.splice(index, 1)
    bus.emit('agent/inbox/claimed', { agent, message, turn: 1 })
  }
  const deliver = (message: any, { deliveredId = message.id, text = '' }: { deliveredId?: string; text?: string } = {}) => {
    claim(message)
    append('step/start', { turn: 1, step: 2 })
    append('user/message', { ...message, id: deliveredId })
    append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'I know the answer' },
      ...(text ? [{ type: 'text', text }] : []),
      { type: 'tool-call', id: 'retry', name: 'job_output', arguments: JSON.stringify({}) },
    ] } })
  }
  const silentAssistant = () => append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'I know the answer' },
    { type: 'tool-call', id: 'retry', name: 'job_output', arguments: JSON.stringify({}) },
  ] } })
  const retry = (overrides: any = {}) => {
    const exec = {
      agent, name: 'job_output', definition, signal: new AbortController().signal,
      arguments: { job_id: specs[0]?.id ?? 'work', wait: true }, callId: 'retry', ...overrides,
    }
    return bus.waterfall('tools/execute', [exec], native) as Promise<any>
  }
  return { agent, jobs, native, append, policy, promotePwsh, waitResult, claim, deliver, silentAssistant, retry, bus }
}

it('defers a silent re-wait once, without executing the wait or treating thinking as a reply', async () => {
  const f = fixture()
  const steer = userMessage()
  f.agent.steer(steer)
  f.waitResult('work')
  f.deliver(steer, { text: '  \n' })
  expect(await f.retry()).toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED' } } })
  expect(f.native).not.toHaveBeenCalled()
  expect(await f.retry()).toEqual({ isError: false, content: [] })
  expect(f.native).toHaveBeenCalledTimes(1)
})

it.each([
  ['visible answer beside the tool call', { text: 'The answer is 95.' }],
  ['ordinary inject without Steer', { kind: 'inject' }],
  ['Queue without Steer', { kind: 'queue' }],
  ['unrelated delivered message', { deliveredId: 'other' }],
  ['non-workflow job', { jobKind: 'shell' }],
] as const)('preserves native waiting for %s', async (_, options) => {
  const f = fixture(options.jobKind ? { jobs: [{ id: 'work', kind: options.jobKind }] } : {})
  const steer = userMessage()
  if (options.kind === 'inject') f.agent.inject(steer)
  else if (options.kind === 'queue') f.agent.followup(steer)
  else f.agent.steer(steer)
  f.waitResult('work')
  if (options.kind) {
    f.silentAssistant()
  } else {
    f.deliver(steer, { deliveredId: options.deliveredId, text: options.text ?? '' })
  }
  await f.retry()
  expect(f.native).toHaveBeenCalledOnce()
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
  const f = fixture({ jobs: [{ id: 'work' }, { id: 'other' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  f.waitResult('work')
  f.deliver(steer)
  await f.retry(overrides)
  expect(f.native).toHaveBeenCalledOnce()
})

it.each([
  ['completed', { status: 'completed' }],
  ['stopping', { status: 'stopping' }],
  ['owned by another session', { owner: 'other' }],
] as const)('leaves a job now %s to the host', async (_, changes) => {
  const f = fixture()
  const steer = userMessage()
  f.agent.steer(steer)
  f.waitResult('work')
  f.deliver(steer)
  Object.assign(f.jobs.get('work')!, changes)
  await f.retry()
  expect(f.native).toHaveBeenCalledOnce()
})

it('does not carry a reply obligation into another turn', async () => {
  const f = fixture()
  const steer = userMessage()
  f.agent.steer(steer)
  f.waitResult('work')
  f.deliver(steer)
  f.append('turn/end', { turn: 1 })
  f.append('turn/start', { turn: 2 })
  await f.retry()
  expect(f.native).toHaveBeenCalledOnce()
})

it.each([['A', 'B'], ['B', 'A']] as const)(
  'defers a silent re-wait of %s once when one Steer released jobs A and B',
  async (first, second) => {
    const f = fixture({ jobs: [{ id: 'A' }, { id: 'B' }] })
    const steer = userMessage()
    f.agent.steer(steer)
    f.waitResult('A')
    f.waitResult('B')
    f.deliver(steer)
    expect(await f.retry({ arguments: { job_id: first, wait: true } }))
      .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED' } } })
    expect(f.native).not.toHaveBeenCalled()
    expect(await f.retry({ arguments: { job_id: second, wait: true } })).toEqual({ isError: false, content: [] })
    expect(f.native).toHaveBeenCalledTimes(1)
    await f.retry({ arguments: { job_id: first, wait: true } })
    expect(f.native).toHaveBeenCalledTimes(2)
  },
)

it('allows both workflow jobs after a visible answer', async () => {
  const f = fixture({ jobs: [{ id: 'A' }, { id: 'B' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  f.waitResult('A')
  f.waitResult('B')
  f.deliver(steer, { text: 'The answer is 95.' })
  await f.retry({ arguments: { job_id: 'A', wait: true } })
  await f.retry({ arguments: { job_id: 'B', wait: true } })
  expect(f.native).toHaveBeenCalledTimes(2)
})

it('still defers another running workflow after one completed result is collected', async () => {
  const f = fixture({ jobs: [{ id: 'A' }, { id: 'B' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  f.waitResult('A')
  f.waitResult('B')
  f.deliver(steer)
  f.jobs.get('A')!.status = 'completed'
  await f.retry({ arguments: { job_id: 'A', wait: true } })
  expect(f.native).toHaveBeenCalledTimes(1)
  expect(await f.retry({ arguments: { job_id: 'B', wait: true } }))
    .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED' } } })
  await f.retry({ arguments: { job_id: 'B', wait: true } })
  expect(f.native).toHaveBeenCalledTimes(2)
})

it('reminds once when one Steer promoted two PowerShell jobs', async () => {
  const f = fixture({ jobs: [{ id: 'P1', kind: 'pwsh' }, { id: 'P2', kind: 'pwsh' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  expect(f.promotePwsh('P1')).toBe('background')
  expect(f.promotePwsh('P2')).toBe('background')
  f.deliver(steer)
  expect(await f.retry({ arguments: { job_id: 'P1', wait: true } }))
    .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } } })
  expect(f.native).not.toHaveBeenCalled()
  await f.retry({ arguments: { job_id: 'P2', wait: true } })
  expect(f.native).toHaveBeenCalledTimes(1)
})

it('associates a promoted PowerShell job only with the Steer that interrupted it', async () => {
  const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }] })
  const earlier = userMessage('earlier')
  f.agent.steer(earlier)
  f.deliver(earlier)
  expect(f.policy()).toBeUndefined()
  const steer = userMessage('steer')
  f.agent.steer(steer)
  expect(f.promotePwsh('P')).toBe('background')
  f.deliver(steer)
  expect(await f.retry({ arguments: { job_id: 'P', wait: true } }))
    .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } } })
  expect(f.native).not.toHaveBeenCalled()
  expect(await f.retry({ arguments: { job_id: 'P', wait: true } })).toEqual({ isError: false, content: [] })
  expect(f.native).toHaveBeenCalledTimes(1)
  await f.retry({ arguments: { job_id: 'P', wait: true } })
  expect(f.native).toHaveBeenCalledTimes(2)
})

it('keeps consecutive Steers attached to the PowerShell jobs they interrupted', async () => {
  const f = fixture({ jobs: [{ id: 'P1', kind: 'pwsh' }, { id: 'P2', kind: 'pwsh' }] })
  const first = userMessage('first')
  f.agent.steer(first)
  expect(f.promotePwsh('P1')).toBe('background')
  f.deliver(first)
  expect(f.policy()).toBeUndefined()
  const second = userMessage('second')
  f.agent.steer(second)
  expect(f.promotePwsh('P2')).toBe('background')
  f.deliver(second)
  expect(await f.retry({ arguments: { job_id: 'P2', wait: true } }))
    .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } } })
  expect(f.native).not.toHaveBeenCalled()
  expect(await f.retry({ arguments: { job_id: 'P2', wait: true } })).toEqual({ isError: false, content: [] })
  expect(f.native).toHaveBeenCalledTimes(1)
  expect(await f.retry({ arguments: { job_id: 'P1', wait: true } }))
    .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } } })
  expect(f.native).toHaveBeenCalledTimes(1)
  await f.retry({ arguments: { job_id: 'P1', wait: true } })
  expect(f.native).toHaveBeenCalledTimes(2)
})

it.each([
  ['P', 'W', 'P', 'TEAM_FLOW_PWSH_REPLY_REQUIRED', 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED'],
  ['W', 'P', 'W', 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED', 'TEAM_FLOW_PWSH_REPLY_REQUIRED'],
] as const)(
  'keeps old workflow and new PowerShell reminders separate in %s→%s→%s order',
  async (first, second, third, firstCode, secondCode) => {
    const f = fixture({ jobs: [{ id: 'W' }, { id: 'P', kind: 'pwsh' }] })
    const earlier = userMessage('workflow')
    f.agent.steer(earlier)
    f.waitResult('W')
    f.deliver(earlier)
    expect(f.policy()).toBeUndefined()
    const later = userMessage('pwsh')
    f.agent.steer(later)
    expect(f.promotePwsh('P')).toBe('background')
    f.deliver(later)
    expect(await f.retry({ arguments: { job_id: first, wait: true } }))
      .toMatchObject({ isError: true, error: { info: { code: firstCode } } })
    expect(f.native).not.toHaveBeenCalled()
    expect(await f.retry({ arguments: { job_id: second, wait: true } }))
      .toMatchObject({ isError: true, error: { info: { code: secondCode } } })
    expect(f.native).not.toHaveBeenCalled()
    expect(await f.retry({ arguments: { job_id: third, wait: true } })).toEqual({ isError: false, content: [] })
    expect(f.native).toHaveBeenCalledTimes(1)
  },
)

it('allows a promoted PowerShell job after a visible answer', async () => {
  const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  expect(f.promotePwsh('P')).toBe('background')
  f.deliver(steer, { text: 'The answer is 95.' })
  await f.retry({ arguments: { job_id: 'P', wait: true } })
  expect(f.native).toHaveBeenCalledOnce()
})

it('reminds once for a second Steer that releases a promoted PowerShell wait', async () => {
  const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }] })
  const first = userMessage('first')
  f.agent.steer(first)
  expect(f.promotePwsh('P')).toBe('background')
  f.deliver(first, { text: 'Answered the first Steer.' })
  const second = userMessage('second')
  f.agent.steer(second)
  f.waitResult('P')
  f.deliver(second)
  expect(await f.retry({ arguments: { job_id: 'P', wait: true } }))
    .toMatchObject({ isError: true, error: { info: { code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } } })
  expect(f.native).not.toHaveBeenCalled()
  expect(await f.retry({ arguments: { job_id: 'P', wait: true } })).toEqual({ isError: false, content: [] })
})

it('allows a completed promoted PowerShell job', async () => {
  const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  expect(f.promotePwsh('P')).toBe('background')
  f.deliver(steer)
  f.jobs.get('P')!.status = 'completed'
  await f.retry({ arguments: { job_id: 'P', wait: true } })
  expect(f.native).toHaveBeenCalledOnce()
})

it('cleans up a promoted PowerShell association when the Steer is discarded', async () => {
  const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }] })
  const steer = userMessage()
  f.agent.steer(steer)
  expect(f.promotePwsh('P')).toBe('background')
  f.bus.emit('agent/inbox/discarded', { agent: f.agent, message: steer })
  const index = f.agent.inbox.nextStep.indexOf(steer)
  if (index >= 0) f.agent.inbox.nextStep.splice(index, 1)
  await f.retry({ arguments: { job_id: 'P', wait: true } })
  expect(f.native).toHaveBeenCalledOnce()
})

it.each([['P', 'W'], ['W', 'P']] as const)(
  'shares one reminder across the PowerShell and workflow paths (%s first)',
  async (first, second) => {
    const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }, { id: 'W' }] })
    const steer = userMessage()
    f.agent.steer(steer)
    expect(f.promotePwsh('P')).toBe('background')
    f.waitResult('W')
    f.deliver(steer)
    const code = first === 'P' ? 'TEAM_FLOW_PWSH_REPLY_REQUIRED' : 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED'
    expect(await f.retry({ arguments: { job_id: first, wait: true } }))
      .toMatchObject({ isError: true, error: { info: { code } } })
    expect(f.native).not.toHaveBeenCalled()
    expect(await f.retry({ arguments: { job_id: second, wait: true } })).toEqual({ isError: false, content: [] })
    expect(f.native).toHaveBeenCalledTimes(1)
    await f.retry({ arguments: { job_id: first, wait: true } })
    expect(f.native).toHaveBeenCalledTimes(2)
  },
)

it('keeps an explicit Stop policy free of a blocking reminder', async () => {
  const f = fixture({ jobs: [{ id: 'P', kind: 'pwsh' }], foregroundPwsh: 'stop' })
  const earlier = userMessage('earlier')
  f.agent.steer(earlier)
  f.deliver(earlier)
  expect(f.policy()).toBeUndefined()
  const steer = userMessage('steer')
  f.agent.steer(steer)
  expect(f.policy()).toBe('stop')
  f.bus.emit('tools/result',
    { agent: f.agent, name: 'pwsh', signal: new AbortController().signal, arguments: { run_in_background: false } },
    { isError: true, error: { message: 'stopped' }, content: [] })
  f.deliver(steer)
  await f.retry({ arguments: { job_id: 'P', wait: true } })
  expect(f.native).toHaveBeenCalledOnce()
})
