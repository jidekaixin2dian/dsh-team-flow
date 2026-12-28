/** The optional pwsh adapter owns its waiter. This plugin never starts or kills a process. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

type Mode = 'background' | 'stop'
type Choose = (mode: Mode) => void
type JobView = { owner: string; status: string; kind: string }
type Jobs = { get: (id: string, owner: string) => JobView | undefined }

interface SessionReplies {
  steers: Map<string, Set<string>>
  delivered: Set<string>
  resolved: Set<string>
  pwshJobs: Set<string>
}

/** Shared per-session Steer reminder state for the PowerShell and workflow paths. */
export interface SteerReplyLifecycle {
  track: (agent: Agent, messageId: string) => void
  associateWorkflow: (agent: Agent, messageId: string, jobId: string) => void
  associatePwsh: (agent: Agent, jobId: string) => void
  hasPwshJob: (agent: Agent, jobId: string) => boolean
  takeReminder: (agent: Agent, kind: 'pwsh' | 'workflow', jobId: string) => boolean
}

function readMode(setting: unknown): Mode | undefined {
  const ref = setting as { get?: () => unknown } | undefined
  const value = typeof ref?.get === 'function' ? ref.get() : setting
  return value === 'background' || value === 'stop' ? value : undefined
}

export function installSteerReplyLifecycle(
  ctx: Context,
  pending: (agent: Agent, messageId?: string) => boolean,
): SteerReplyLifecycle {
  const sessions = new WeakMap<Agent['session'], SessionReplies>()
  const stateFor = (agent: Agent): SessionReplies => {
    let state = sessions.get(agent.session)
    if (!state) {
      state = { steers: new Map(), delivered: new Set(), resolved: new Set(), pwshJobs: new Set() }
      sessions.set(agent.session, state)
    }
    return state
  }
  const track = (agent: Agent, messageId: string) => {
    const state = stateFor(agent)
    if (state.resolved.has(messageId) || state.steers.has(messageId)) return
    state.steers.set(messageId, new Set())
  }
  const resolve = (state: SessionReplies, messageId: string) => {
    state.steers.delete(messageId)
    state.resolved.add(messageId)
  }
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (pending(agent, message.id)) track(agent, message.id)
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const state = sessions.get(agent.session)
    if (state) resolve(state, message.id)
  })
  ctx.on('session/event', (session, event) => {
    const state = sessions.get(session)
    if (!state) return
    if (event.type === 'turn/end') {
      sessions.delete(session)
      return
    }
    if (event.type === 'user/message') {
      state.delivered.add(event.data.id)
      return
    }
    if (event.type === 'assistant/message'
        && event.data.message.content.some(block => block.type === 'text' && block.text.trim())) {
      for (const id of state.steers.keys()) if (state.delivered.has(id)) resolve(state, id)
    }
  })
  return {
    track,
    associateWorkflow(agent, messageId, jobId) {
      const state = stateFor(agent)
      if (state.resolved.has(messageId)) return
      let jobs = state.steers.get(messageId)
      if (!jobs) {
        jobs = new Set()
        state.steers.set(messageId, jobs)
      }
      jobs.add(jobId)
    },
    associatePwsh(agent, jobId) {
      const state = sessions.get(agent.session)
      if (!state || state.steers.size === 0) return
      state.pwshJobs.add(jobId)
    },
    hasPwshJob(agent, jobId) {
      return sessions.get(agent.session)?.pwshJobs.has(jobId) ?? false
    },
    takeReminder(agent, kind, jobId) {
      const state = sessions.get(agent.session)
      if (!state || (kind === 'pwsh' && !state.pwshJobs.has(jobId))) return false
      for (const [id, jobs] of state.steers) {
        if (state.delivered.has(id) && (kind === 'pwsh' || jobs.has(jobId))) {
          resolve(state, id)
          return true
        }
      }
      return false
    },
  }
}

/** Respond only to calls from a cooperating host. An unmodified host never emits this event. */
export function installPwshPolicy(
  ctx: Context,
  setting: unknown,
  pending: (agent: Agent, messageId?: string) => boolean,
  shared?: SteerReplyLifecycle,
): void {
  const replies = shared ?? installSteerReplyLifecycle(ctx, pending)
  // Local extension point, not part of older Cordis event declarations.
  const bridge = ctx as unknown as {
    on: (event: 'team-flow/pwsh-policy', listener: (agent: Agent, choose: Choose) => void) => void
  }
  bridge.on('team-flow/pwsh-policy', (agent, choose) => {
    if (!agent || !pending(agent)) return
    const mode = readMode(setting)
    if (mode === 'background') {
      for (const message of agent.inbox.nextStep) if (pending(agent, message.id)) replies.track(agent, message.id)
    }
    if (mode) choose(mode)
  })

  ctx.on('tools/result', (exec, result) => {
    if (exec.name !== 'pwsh' || !exec.agent || exec.parent !== undefined || exec.signal.aborted || result.isError) return
    const args = exec.arguments as { run_in_background?: unknown } | undefined
    const value = result.value as { kind?: unknown; jobId?: unknown } | undefined
    if (args?.run_in_background !== true && value?.kind === 'background' && typeof value.jobId === 'string') {
      replies.associatePwsh(exec.agent, value.jobId)
    }
  })

  // The model may try to wait silently, especially after a second Steer.
  // One reminder per delivery. Never gate job_kill or consume the read cursor.
  ctx.on('tools/execute', async (exec, next): Promise<ToolExecutionResult> => {
    if (exec.name !== 'job_output' || !exec.agent || exec.parent !== undefined || exec.signal.aborted) return next()
    const args = exec.arguments as { job_id?: unknown; wait?: unknown; timeout_ms?: unknown } | undefined
    const id = args?.job_id
    if (args?.wait !== true || typeof id !== 'string') return next()
    const timeout = args.timeout_ms
    if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)) return next()
    if (!replies.hasPwshJob(exec.agent, id)) return next()
    let job
    try {
      const jobs = (ctx as unknown as { get?: (name: string) => Jobs | undefined }).get?.('jobs')
      job = jobs?.get(id, exec.agent.id)
    } catch { return next() }
    if (job?.kind !== 'pwsh' || job.status !== 'running' || job.owner !== exec.agent.id) return next()
    if (!replies.takeReminder(exec.agent, 'pwsh', id)) return next()
    const message = 'PowerShell is still running. Reply to the latest user Steer in visible text before waiting again. Resume the same job if needed. Do not relaunch it.'
    return { isError: true, error: { message, info: { name: 'PwshReplyRequired', code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } },
      content: [{ type: 'text', text: message }] }
  })
}
