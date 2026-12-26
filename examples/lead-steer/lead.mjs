// DSH Desktop 0.3.0-rc.5. The user's Steer is the only interrupt source.
// Keep the turn signal, persistent inbox, native tool policies and teammate lifetimes intact.
export const name = 'dsh-lead-steer'
export const inject = ['agents', 'agentLoop', 'subagents', 'tools', 'jobs']
const states = new WeakMap()
const yieldStep = new Error('Lead yielded to a committed user Steer')
const stopped = (text, code = 'LEAD_STEER') => ({
  isError: true,
  error: { message: text, info: { name: 'LeadSteer', code } },
  content: [{ type: 'text', text }],
})
const pending = s => s.ids.size && s.agent.inbox.nextStep.some(m => s.ids.has(m.id) && m.source?.kind === 'user')
const merged = (signal, controller) => AbortSignal.any([signal, controller.signal])
function watch(s, fn) {
  s.wake.add(fn)
  if (pending(s)) fn()
  return () => s.wake.delete(fn)
}
// Diagnostics are transient, local to this instance, and contain no message text.
export function inspect(agent) {
  const s = states.get(agent)
  if (!s) return null
  return { phase: s.phase, last: s.last, tools: [...s.running.values()], yields: { ...s.counts } }
}
function note(s, key) {
  s.counts[key] = (s.counts[key] || 0) + 1
  s.last = { type: key, time: Date.now() }
}
function patch(agent, key, create, undo) {
  const descriptor = Object.getOwnPropertyDescriptor(agent, key),
    fn = create(agent[key])
  Object.defineProperty(agent, key, { configurable: true, writable: true, value: fn })
  undo.push(() => {
    if (agent[key] === fn) {
      if (descriptor) Object.defineProperty(agent, key, descriptor)
      else Reflect.deleteProperty(agent, key)
    }
  })
}
function attach(agent, lead, all) {
  if (states.has(agent) || !Object.isExtensible(agent) || !agent.inbox) return
  const keys = ['send', 'step', 'prepareRequest', 'buildRequest']
  if (
    keys.some(
      k => typeof agent[k] !== 'function' || Object.getOwnPropertyDescriptor(agent, k)?.configurable === false
    )
  )
    return
  const undo = []
  const s = {
    agent,
    ids: new Set(),
    wake: new Set(),
    running: new Map(),
    counts: {},
    phase: 'idle',
    inStep: false,
    requests: new WeakMap(),
  }
  states.set(agent, s)
  all.set(agent, () => {
    for (const fn of undo.reverse()) fn()
    s.enabled = false
    s.ids.clear()
    s.wake.clear()
    states.delete(agent)
    all.delete(agent)
  })
  s.enabled = true
  // ReactLoopAgent.steer calls send(input,'next-step',true). Queue and inject differ.
  patch(
    agent,
    'send',
    original =>
      function (message, target, wakeup) {
        const out = original.apply(this, arguments)
        if (
          this !== agent ||
          !s.enabled ||
          target !== 'next-step' ||
          wakeup !== true ||
          message?.source?.kind !== 'user' ||
          !message.id ||
          !lead(agent)
        )
          return out
        if (!agent.inbox.nextStep.some(m => m.id === message.id)) return out
        s.ids.add(message.id)
        for (const notify of [...s.wake]) {
          try {
            notify()
          } catch {
            note(s, 'listenerError')
          }
        }
        return out
      },
    undo
  )
  patch(
    agent,
    'step',
    original =>
      async function (decision) {
        if (this !== agent || !s.enabled || !lead(agent)) return original.apply(this, arguments)
        const turn = agent.phase.abort.signal
        s.inStep = true
        try {
          return await original.apply(this, arguments)
        } catch (e) {
          if (e !== yieldStep) throw e
          turn.throwIfAborted()
          // No replacement prompt. Native turn() will claim next-step in order.
          return null
        } finally {
          s.inStep = false
          s.phase = 'idle'
        }
      },
    undo
  )
  patch(
    agent,
    'buildRequest',
    original =>
      function (config, call, tools, pos, series, signal) {
        if (this !== agent || !s.inStep || !call || !s.enabled) return original.apply(this, arguments)
        const local = new AbortController()
        // Use the host builder to retain its frozen request and private request identity.
        const req = original.call(this, config, call, tools, pos, series, merged(signal, local))
        s.requests.set(req, { local, signal })
        return req
      },
    undo
  )
  patch(
    agent,
    'prepareRequest',
    original =>
      async function () {
        const prep = await original.apply(this, arguments),
          call = prep.preparedCall
        if (this !== agent || !s.inStep || !s.enabled || !call) return prep
        return {
          ...prep,
          preparedCall: {
            ...call,
            stream(req) {
              const token = s.requests.get(req)
              if (!token) return call.stream(req)
              s.requests.delete(req)
              return deliver(s, call, req, token)
            },
          },
        }
      },
    undo
  )
}
async function* deliver(s, call, req, { local, signal }) {
  s.phase = 'model'
  const off = watch(s, () => {
    if (signal.aborted || local.signal.aborted) return
    note(s, s.phase)
    local.abort(yieldStep)
  })
  try {
    // All prior user messages were committed by step() before this call.
    local.signal.throwIfAborted()
    for await (const chunk of call.stream(req)) {
      local.signal.throwIfAborted()
      if (chunk.type === 'reasoning-delta') s.phase = 'reasoning'
      if (chunk.type === 'text-delta') s.phase = 'answer'
      if (chunk.type === 'tool-call-delta') s.phase = 'tool-input'
      yield chunk
    }
    local.signal.throwIfAborted()
  } catch (e) {
    if (signal.aborted) signal.throwIfAborted()
    if (local.signal.aborted) throw yieldStep
    throw e
  } finally {
    off()
    s.phase = 'idle'
  }
}

// Never complete a tool's dispatch early. DSH freezes the execution at
// settlement. Give cooperative calls a local cancellation signal before next,
// then await them all the way through cleanup, including failed tools.
const delegated = new Set(['workflow', 'pwsh', 'job_output', 'wait_agent'])
const controls = new Set(['job_kill', 'close_agent', 'shutdown_agent', 'send_input', 'kill_agent', 'spawn_agent'])
function setSignal(obj, signal) {
  const descriptor = Object.getOwnPropertyDescriptor(obj, 'signal')
  return !!descriptor?.writable && Reflect.set(obj, 'signal', signal)
}
export function apply(ctx) {
  const all = new Map()
  const nested = new Map()
  const readOnly =
    /^(?:read(?:_.*)?|ls|list(?:_.*)?|grep|glob|find|search|web_(?:search|fetch)|session_(?:search|trace|event_.*)|timeline_tree|job_list|sleep|check(?:_.*)?|inspect(?:_.*)?)$/
  const lead = a => {
    try {
      return !!a && ctx.subagents.rootOf(a) === a
    } catch {
      return false
    }
  }
  const add = agent => attach(agent, lead, all)
  ctx.on('agent/created', ({ agent }) => add(agent))
  ctx.on('agent/disposed', ({ agent }) => all.get(agent)?.())
  // Do not instrument work that was running when this plugin loaded.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && !all.has(agent)) add(agent)
  })
  for (const agent of ctx.agents.list()) if (agent.status !== 'running') add(agent)
  ctx.effect(() => () => {
    for (const dispose of [...all.values()]) dispose()
  })
  const forget = ({ agent, message }) => states.get(agent)?.ids.delete(message.id)
  ctx.on('agent/inbox/claimed', forget)
  ctx.on('agent/inbox/discarded', forget)
  ctx.on('lead-steer/workflow', (agent, register) => {
    const s = states.get(agent)
    if (s?.enabled && lead(agent))
      register(fn =>
        watch(s, () => {
          note(s, 'workflow')
          fn()
        })
      )
  })
  ctx.on(
    'agent/request-error',
    async (info, next) => {
      const s = states.get(info.agent)
      if (!s?.inStep || !lead(info.agent) || info.signal.aborted) return next()
      const local = new AbortController(),
        turn = info.signal
      if (!setSignal(info, merged(turn, local))) return next()
      s.phase = 'retry'
      const off = watch(s, () => local.abort(yieldStep))
      try {
        const r = await next()
        if (local.signal.aborted && !turn.aborted) {
          note(s, 'retry')
          throw yieldStep
        }
        return r
      } finally {
        off()
        s.phase = 'idle'
      }
    },
    { prepend: true }
  )
  const approvals = new WeakMap()
  function clearApproval(exec) {
    const close = approvals.get(exec)
    if (close) {
      approvals.delete(exec)
      close()
    }
  }
  ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      const s = states.get(exec.agent)
      if (!s || exec.parent !== undefined || !lead(exec.agent)) return next()
      if (pending(s)) return { kind: 'cancel' }
      const decision = await next()
      if (decision.kind === 'ask' && !exec.signal.aborted) {
        const local = new AbortController()
        if (setSignal(exec, merged(exec.signal, local)))
          approvals.set(
            exec,
            watch(s, () => local.abort(yieldStep))
          )
      }
      return decision
    },
    { prepend: true }
  )
  ctx.on('tools/result', exec => clearApproval(exec))
  ctx.on('tools/execute', async (exec, next) => {
    clearApproval(exec)
    const agent = exec.agent,
      s = states.get(agent)
    if (!s || exec.signal.aborted || !lead(agent)) return next()
    if (exec.parent !== undefined) {
      if (readOnly.test(exec.name)) return next()
      const id = exec.rootCallId
      nested.set(id, (nested.get(id) || 0) + 1)
      try {
        return await next()
      } finally {
        if (nested.get(id) === 1) nested.delete(id)
        else nested.set(id, nested.get(id) - 1)
      }
    }
    if (pending(s)) return stopped('Not started. Read the user Steer before deciding what to do.', 'LEAD_DEFERRED')
    const key = {},
      tool = exec.name
    s.running.set(key, tool)
    let off
    try {
      if (!delegated.has(tool) && !controls.has(tool) && exec.arguments?.run_in_background !== true) {
        const local = new AbortController(),
          caller = exec.signal
        if (setSignal(exec, merged(caller, local)))
          off = watch(s, () => {
            if (tool === 'run_code' && nested.has(exec.rootCallId)) return
            if (!caller.aborted && !local.signal.aborted) {
              note(s, 'tool')
              local.abort(new DOMException('User steered. Read the latest message before retrying.', 'AbortError'))
            }
          })
      }
      return await next()
    } finally {
      off?.()
      s.running.delete(key)
    }
  })
}
