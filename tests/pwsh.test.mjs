import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { installPwshPolicy } from '../lib/pwsh.js'
import { prepare } from '../scripts/prepare-pwsh.mjs'

function fixture() {
  const events = new Map()
  const lead = { id: 'lead', session: {}, inbox: { nextStep: [] } }
  const job = { owner: lead.id, kind: 'pwsh', status: 'running' }
  const pending = new Set()
  const setting = { value: 'background', get() { return this.value } }
  const ctx = {
    on: (name, fn) => events.set(name, fn),
    get: key => key === 'jobs' ? { get: () => job } : undefined,
  }
  installPwshPolicy(ctx, setting, (agent, id) => agent === lead && (id ? pending.has(id) : !!pending.size))
  const exec = { name: 'pwsh', signal: new AbortController().signal, arguments: {}, agent: lead }
  const emit = (name, ...args) => events.get(name)(...args)
  const policy = (agent = lead) => {
    let selected
    emit('team-flow/pwsh-policy', agent, mode => { selected = mode })
    return selected
  }
  function steer(id) {
    pending.add(id)
    const message = { id }
    lead.inbox.nextStep.push(message)
    emit('agent/inbox/inserted', { agent: lead, message })
  }
  const session = (type, data) => emit('session/event', lead.session, { type, data })
  function deliver(id) {
    pending.delete(id)
    lead.inbox.nextStep = lead.inbox.nextStep.filter(m => m.id !== id)
    session('user/message', { id })
  }
  function promote() {
    steer('first')
    assert.equal(policy(), 'background')
    emit('tools/result', exec, { value: { kind: 'background', jobId: 'same' } })
    deliver('first')
  }
  const wait = (args = {}, call = {}) => emit('tools/execute', {
    ...exec, name: 'job_output', arguments: { wait: true, job_id: 'same', ...args }, ...call,
  }, async () => 'native')
  return { lead, job, policy, setting, steer, promote, deliver, wait, session, emit }
}

test('select policy at Steer time only for the affected lead', () => {
  const f = fixture()
  f.lead.inbox.nextStep.push({ id: 'inject' })
  f.lead.inbox.nextTurn = [{ id: 'queue' }]
  assert.equal(f.policy(), undefined)
  f.steer('first')
  assert.equal(f.policy(), 'background')
  assert.equal(f.policy({ ...f.lead, id: 'other' }), undefined)
  f.setting.value = 'stop'
  assert.equal(f.policy(), 'stop')
  f.setting.value = 'unknown'
  assert.equal(f.policy(), undefined)
  f.deliver('first')
  f.setting.value = 'stop'
  assert.equal(f.policy(), undefined)
})

test('two messages get independent reply opportunities without a retry loop', async () => {
  const f = fixture()
  f.promote()
  f.session('assistant/message', { message: { content: [{ type: 'text', text: '851' }] } })
  assert.equal(await f.wait(), 'native')
  f.steer('second')
  assert.equal(await f.wait(), 'native')
  f.deliver('second')
  assert.equal((await f.wait()).error.info.code, 'TEAM_FLOW_PWSH_REPLY_REQUIRED')
  assert.equal(await f.wait(), 'native')
})

test('leave reads, stops, nested calls, unrelated jobs and completed results alone', async () => {
  const f = fixture()
  f.promote()
  for (const args of [{ wait: false }, { job_id: 'other' }, { timeout_ms: 0 }]) assert.equal(await f.wait(args), 'native')
  for (const call of [{ name: 'job_kill' }, { parent: {} }, { signal: AbortSignal.abort() }]) {
    assert.equal(await f.wait({}, call), 'native')
  }
  f.job.kind = 'workflow'
  assert.equal(await f.wait(), 'native')
  f.job.kind = 'pwsh'
  f.job.owner = 'other'
  assert.equal(await f.wait(), 'native')
  f.job.owner = 'lead'
  f.job.status = 'completed'
  assert.equal(await f.wait(), 'native')
})

test('do not treat a discarded message or a later turn as a new Steer', async () => {
  const f = fixture()
  f.promote()
  f.session('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } })
  f.steer('discarded')
  f.emit('agent/inbox/discarded', { agent: f.lead, message: { id: 'discarded' } })
  f.deliver('discarded')
  assert.equal(await f.wait(), 'native')
  f.session('turn/end', {})
  f.steer('another')
  f.deliver('another')
  assert.equal(await f.wait(), 'native')
})

test('reject unknown PowerShell builds before generating a file', () => {
  assert.throws(() => prepare('different build'), /Expected the exact/)
})

test('settings and bundle detail use the same field and optimistic revision', async () => {
  let plugin
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  runInNewContext(source, { window: { __ModuleLoader__: { load: spec => { plugin = spec } } } })
  const rows = new Map(), writes = []
  const form = { mutate: (ops, rev) => { writes.push(JSON.stringify([ops, rev])); return Promise.resolve(true) } }
  const run = (_name, apply) => apply()
  plugin.factory(() => ({})).apply({
    effect: apply => apply(),
    slots: { inject: run, register: options => rows.set(options.name, options) },
    configForms: { get: id => { assert.equal(id, plugin.id); return form }, whileServed: run },
  })
  assert.equal(rows.get('plugins.bundle.config').key, plugin.id)
  for (const [name, mode] of [['settings.section', 'stop'], ['plugins.bundle.config', 'background']]) {
    await rows.get(name).inject().changeMode(mode, 7)
    assert.equal(writes.at(-1), JSON.stringify([[{ op: 'set', path: ['foregroundPwsh'], value: mode }], 7]))
  }
})
