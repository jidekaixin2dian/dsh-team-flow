import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'

const require = createRequire(resolve(process.cwd(), 'package.json'))
const yaml = require('js-yaml')
const schema = yaml.DEFAULT_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (value: string) => value })])
const load = (text: string) => yaml.load(text, { schema })
const graduated = !existsSync('packages/experimental/agent-team-profile/cordis.patch.yml')
const official = load(readFileSync(graduated ? 'packages/bundle/base/cordis.patch.yml' : 'packages/experimental/agent-team-profile/cordis.patch.yml', 'utf8'))
const plugin = load(readFileSync(resolve(process.env.TEAM_FLOW_PROJECT!, 'cordis.patch.yml'), 'utf8'))
const base = graduated ? [] : ['tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork'].map(id => ({ id, name: id }))
function compose(enabled: boolean) {
  const result = applyEntryPatches(base, structuredClone([...official, ...(enabled ? plugin : [])]), () => {})
  return Array.isArray(result) ? result : result.data
}

it('bundle activation, disable and re-enable use official patch composition without mutating the stock layer', () => {
  const stock = compose(false)
  const enabled = compose(true)
  expect(enabled.find(row => row.id === 'tool-agent-team')).toMatchObject(
    graduated
      ? { disabled: true, name: '@deepseek-ai/dsh-tool-agent-team' }
      : { disabled: true, name: '@deepseek-ai/dsh-experimental-tool-agent-team', config: { freshProvider: 'spawn', forkProvider: 'fork' } },
  )
  expect(enabled.filter(row => row.id === 'dsh-team-flow-continuous')).toHaveLength(1)
  expect(compose(false)).toEqual(stock)
  expect(stock.find(row => row.id === 'tool-agent-team')?.disabled).not.toBe(true)
  expect(compose(true)).toEqual(enabled)
})
