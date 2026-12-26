/** The optional pwsh adapter owns its waiter. This plugin never starts or kills a process. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

type Mode = 'background' | 'stop'
type Choose = (mode: Mode) => void
type JobView = { owner: string; status: string; kind: string }
type Jobs = { get: (id: string, owner: string) => JobView | undefined }

interface Pending {
  jobs: Set<string>
  messages: Set<string>
  needsReply: boolean
}

function readMode(setting: unknown): Mode | undefined {
  const ref = setting as { get?: () => unknown } | undefined
  const value = typeof ref?.get === 'function' ? ref.get() : setting
  return value === 'background' || value === 'stop' ? value : undefined
}

/** Respond only to calls from a cooperating host. An unmodified host never emits this event. */
export function installPwshPolicy(
  ctx: Context,
  setting: unknown,
  pending: (agent: Agent, messageId?: string) => boolean,
): void {
  const sessions = new WeakMap<Agent['session'], Pending>()
  // Local extension point, not part of older Cordis event declarations.
  const bridge = ctx as unknown as {
    on: (event: 'team-flow/pwsh-policy', listener: (agent: Agent, choose: Choose) => void) => void
  }
  bridge.on('team-flow/pwsh-policy', (agent, choose) => {
    if (!agent || !pending(agent)) return
    const mode = readMode(setting)
    if (mode === 'background') {
      const state = sessions.get(agent.session) ?? { jobs: new Set<string>(), messages: new Set<string>(), needsReply: false }
      for (const message of agent.inbox.nextStep) if (pending(agent, message.id)) state.messages.add(message.id)
      sessions.set(agent.session, state)
    }
    if (mode) choose(mode)
  })

  ctx.on('tools/result', (exec, result) => {
    if (exec.name !== 'pwsh' || !exec.agent || exec.parent !== undefined || exec.signal.aborted || result.isError) return
    const state = sessions.get(exec.agent.session)
    const args = exec.arguments as { run_in_background?: unknown } | undefined
    const value = result.value as { kind?: unknown; jobId?: unknown } | undefined
    if (state && args?.run_in_background !== true && value?.kind === 'background' && typeof value.jobId === 'string') {
      state.jobs.add(value.jobId)
    }
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const state = sessions.get(agent.session)
    if (state && pending(agent, message.id)) state.messages.add(message.id)
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => { sessions.get(agent.session)?.messages.delete(message.id) })
  ctx.on('session/event', (session, event) => {
    const state = sessions.get(session)
    if (!state) return
    if (event.type === 'turn/end') {
      sessions.delete(session)
      return
    }
    if (event.type === 'user/message' && state.messages.delete(event.data.id)) state.needsReply = true
    if (event.type === 'assistant/message' && event.data.message.content.some(b => b.type === 'text' && b.text.trim())) {
      state.needsReply = false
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
    const state = sessions.get(exec.agent.session)
    if (!state?.needsReply || !state.jobs.has(id)) return next()
    let job
    try {
      const jobs = (ctx as unknown as { get?: (name: string) => Jobs | undefined }).get?.('jobs')
      job = jobs?.get(id, exec.agent.id)
    } catch { return next() }
    if (job?.kind !== 'pwsh' || job.status !== 'running' || job.owner !== exec.agent.id) return next()
    state.needsReply = false
    const message = 'PowerShell is still running. Reply to the latest user Steer in visible text before waiting again. Resume the same job if needed. Do not relaunch it.'
    return { isError: true, error: { message, info: { name: 'PwshReplyRequired', code: 'TEAM_FLOW_PWSH_REPLY_REQUIRED' } },
      content: [{ type: 'text', text: message }] }
  })
}
