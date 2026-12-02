import { resolve } from 'node:path'

export const hosts = {
  '0.2.3-alpha.3': { tag: 'dsh-v0.2.3-alpha.3', sha: '841f76d3c51966375ebed9b25512ebce4ac02079' },
  '0.2.3-alpha.2': { tag: 'dsh-v0.2.3-alpha.2', sha: '4b399c39a6d1479cd84ca591b4d7c88e24d38a96' },
  alpha1: { tag: 'dsh-v0.2.1-alpha.1', sha: '5badb15009ae1756c3afe0ae0cef1faafc290ccc' },
  alpha2: { tag: 'dsh-v0.2.1-alpha.2', sha: 'd743267388641bc76f17c45ce8b4c231aed1d32c' },
  rc2: { tag: 'dsh-v0.2.1-rc.2', sha: '687f282e8625c6b8d11ff58211a90524be2e4317' },
  rc3: { tag: 'dsh-v0.2.1-rc.3', sha: '1f81c047fc48fa190a683e469daa699857e9afe8' },
  rc4: { tag: 'dsh-v0.2.1-rc.4', sha: '504a01a9578abc2c6f1fb896b1dc322c9fe24f66' },
  // 0.2.2-rc.1 restructures tool execution per Agent scope — the surface this
  // plugin decorates — so it is verified explicitly before becoming default.
  rc1: { tag: 'dsh-v0.2.2-rc.1', sha: '66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db' },
  // 0.2.2-rc.5 graduates Agent Teams out of experimental and moves wait_agent
  // into tool-subagent-control with native Steer wakeup.
  rc5: { tag: 'dsh-v0.2.2-rc.5', sha: '9c2670d3bce5275e0d1610272958121af87787bb' },
}

/** Shared version selection keeps setup, semantic checks and runtime tests aligned. */
export function selectHost(argv = process.argv.slice(2)) {
  let key = 'rc4', directory
  const forwarded = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--alpha1') key = 'alpha1'
    else if (argv[i] === '--host' || argv[i] === '--host-path') {
      const option = argv[i], value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`)
      if (option === '--host') key = value
      else directory = value
    } else forwarded.push(argv[i])
  }
  // Full versions are unambiguous; keep legacy short keys for existing commands.
  key = Object.entries(hosts).find(([, host]) => host.tag === `dsh-v${key}`)?.[0] ?? key
  if (!Object.hasOwn(hosts, key)) throw new Error(`Unknown host ${key}; choose ${Object.keys(hosts).join(', ')}`)
  return { key, ...hosts[key], directory: resolve(directory ?? `work/${key}`), forwarded }
}
