import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { prepare } from '../scripts/prepare-workflow.mjs'
import { apply, inspect } from '../examples/lead-steer/lead.mjs'

function fixture(t, teammate = false) {
  const listeners = new Map()
  const turn = new AbortController()
  const user = { id: 'update', source: { kind: 'user' } }
  const agent = {
    id: 'lead',
    phase: { abort: turn },
    inbox: { nextStep: [], nextTurn: [] },
    send(message, target, wakeup) {
      this.inbox[target === 'next-step' ? 'nextStep' : 'nextTurn'].push(message)
    },
    prepareRequest() {
      return {
        preparedCall: {
          async *stream(request) {
            yield { type: 'reasoning-delta' }
            // Some providers report cancellation as a final chunk instead of throwing.
            yield { type: 'finish', reason: { kind: request.signal.aborted ? 'aborted' : 'stop' } }
          },
        },
      }
    },
    buildRequest(config, call, tools, position, startsSeries, signal) {
      return Object.freeze({ signal })
    },
    async step(onReasoning) {
      const { preparedCall } = await this.prepareRequest()
      const request = this.buildRequest({}, preparedCall, [], {}, true, turn.signal)
      for await (const chunk of preparedCall.stream(request)) {
        if (chunk.type === 'reasoning-delta') onReasoning(request)
        if (chunk.type === 'finish') return chunk.reason.kind
      }
    },
  }
  const root = teammate ? {} : agent
  apply({
    agents: { list: () => [agent] },
    subagents: { rootOf: () => root },
    on: (name, fn) => listeners.set(name, fn),
    effect: setup => t.after(setup()),
  })
  const steer = () => agent.send(user, 'next-step', true)
  const emit = (name, ...args) => listeners.get(name)(...args)
  return { agent, turn, user, steer, emit }
}

test('Steer yields the current model attempt and leaves the user message for the next step', async t => {
  const { agent, turn, user, steer, emit } = fixture(t)
  const result = await agent.step(request => {
    assert.equal(inspect(agent).phase, 'reasoning')
    steer()
    assert.equal(request.signal.aborted, true)
  })
  assert.equal(result, null)
  assert.equal(turn.signal.aborted, false)
  assert.deepEqual(agent.inbox.nextStep, [user])
  emit('agent/inbox/claimed', { agent, message: agent.inbox.nextStep.shift() })
  assert.equal(await agent.step(() => {}), 'stop')
})

for (const [name, target, wakeup, teammate] of [
  ['Queue', 'next-turn', true],
  ['inject', 'next-step', false],
  ['teammate Steer', 'next-step', true, true],
]) {
  test(`${name} leaves the model request running`, async t => {
    const { agent, user } = fixture(t, teammate)
    assert.equal(await agent.step(() => agent.send(user, target, wakeup)), 'stop')
  })
}

test('a real turn cancellation takes precedence over Steer', async t => {
  const { agent, turn, steer } = fixture(t)
  const reason = new Error('turn cancelled')
  await assert.rejects(
    agent.step(() => {
      steer()
      turn.abort(reason)
    }),
    error => error === reason
  )
})

test('Steer cancels a read and drains cleanup even if the host freezes the execution', async t => {
  const { agent, turn, steer, emit } = fixture(t)
  const exec = { agent, name: 'read', signal: turn.signal }
  const result = { isError: true, content: [{ type: 'text', text: 'read aborted' }] }
  const settled = await emit('tools/execute', exec, async () => {
    steer()
    assert.equal(exec.signal.aborted, true)
    Object.freeze(exec)
    await new Promise(resolve => setImmediate(resolve))
    return result
  })
  assert.equal(settled, result)
  assert.equal(turn.signal.aborted, false)
  assert.deepEqual(inspect(agent).tools, [])
})

test('a read-only signal is left intact while the host finishes the call', async t => {
  const { agent, turn, emit, steer } = fixture(t)
  const exec = Object.freeze({ agent, name: 'read', signal: turn.signal })
  assert.equal(
    await emit('tools/execute', exec, async () => {
      steer()
      assert.equal(exec.signal.aborted, false)
      return 'finished'
    }),
    'finished'
  )
  assert.deepEqual(inspect(agent).tools, [])
})

test('an unknown workflow build is rejected before patching', () => {
  assert.throws(() => prepare('different build'), /Expected the exact/)
})

test('a workflow stays with its native owner until explicitly handed off', async t => {
  const { agent, turn, steer, emit } = fixture(t)
  const exec = { agent, name: 'workflow', signal: turn.signal }
  let wakeups = 0
  await emit('tools/execute', exec, async () => {
    let unwatch
    emit('lead-steer/workflow', agent, watch => {
      unwatch = watch(() => wakeups++)
    })
    agent.send({ id: 'queued', source: { kind: 'user' } }, 'next-turn', true)
    assert.equal(wakeups, 0)
    steer()
    assert.equal(wakeups, 1)
    assert.equal(exec.signal, turn.signal)
    assert.equal(exec.signal.aborted, false)
    unwatch()
  })
})

// Point this at a newly generated copy alongside its rc.5 dependencies.
const adapter = process.env.DSH_TEST_WORKFLOW_ADAPTER
for (const [title, atLimit] of [
  ['one run and one disposal even when the execution freezes before the job settles', false],
  ['a job limit keeps the same run in the foreground', true],
]) {
  test(
    title,
    {
      skip: !adapter && 'Set DSH_TEST_WORKFLOW_ADAPTER to the generated workflow module',
      timeout: 5000,
    },
    async t => {
      const { apply: install } = await import(pathToFileURL(adapter).href)
      const { agent, turn, steer, emit } = fixture(t)
      const completion = Promise.withResolvers()
      const records = []
      agent.session = { append: (type, data) => records.push([type, data.runId]) }
      let tool,
        hooks,
        starts = 0,
        disposals = 0,
        registrations = 0
      const jobs = {
        start(spec) {
          registrations++
          if (atLimit) throw new Error('job limit reached')
          assert.equal(spec.owner, agent.id)
          assert.equal(hooks, undefined)
          hooks = spec.run({ id: 'owned-job' })
          return 'owned-job'
        },
      }
      install(
        {
          emit,
          on() {},
          get: key => (key === 'jobs' ? jobs : undefined),
          tools: {
            register: value => {
              tool = value
            },
          },
          systemPrompt: { section() {}, getSectionOrder: () => 0 },
          workflowEngine: {
            start({ meta }) {
              starts++
              return {
                id: 'original',
                meta,
                result: completion.promise,
                dispose: async () => {
                  disposals++
                },
              }
            },
          },
        },
        { toolName: 'workflow', maxResultChars: 1024, enableRunInBackground: true }
      )

      const args = { script: 'return 42', meta: { name: 'fixture', description: 'workflow handoff' } }
      const exec = { agent, name: 'workflow', arguments: args, signal: turn.signal, callId: 'a', rootCallId: 'a' }
      const result = emit('tools/execute', exec, () => tool.execute(args, exec))
      assert.equal(starts, 1)
      steer()
      if (atLimit) {
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(registrations, 1)
        assert.equal(disposals, 0)
        completion.resolve({ stopReason: 'completed', agentsStarted: 0, value: 42 })
        assert.deepEqual(await result, { kind: 'foreground', runId: 'original', agentsStarted: 0, result: 42 })
        assert.equal(hooks, undefined)
      } else {
        assert.deepEqual(await result, { kind: 'background', runId: 'original', jobId: 'owned-job' })
        Object.freeze(exec)
        assert.equal(disposals, 0)
        completion.resolve({ stopReason: 'completed', agentsStarted: 0, value: 42 })
        const outcome = await hooks.done
        assert.equal(outcome.status, 'completed')
        assert.match(outcome.result, /42/)
      }
      assert.equal(registrations, 1)
      assert.equal(starts, 1)
      assert.equal(disposals, 1)
      assert.deepEqual(records, [
        ['tool-workflow/run-start', 'original'],
        ['tool-workflow/run-end', 'original'],
      ])
    }
  )
}
