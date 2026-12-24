// Optional adapter for a disposable Desktop 0.3.0-rc.5 test profile.
// Keep a single run. Its owner is either the foreground caller or Jobs.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const stockHash = 'f1a09e276c62e0527127e2f7b27994a461ca91624813e04aced1616f7b81bb5d'
const adapterHash = '734c86569f589ae29ba6418a05bf14cd7b898b1c1791438909bda8f14d157cbb'
const sha256 = text => createHash('sha256').update(text).digest('hex')

export function prepare(input) {
  if (sha256(input) !== stockHash)
    throw new Error('Expected the exact @deepseek-ai/dsh-tool-workflow 0.3.0-rc.5 release JS.')
  let output = input
  function edit(before, after) {
    if (output.split(before).length !== 2) throw new Error('Expected one workflow patch site.')
    output = output.replace(before, () => after)
  }

  // Reuse the stock job producer, cancellation and completion paths. Do not
  // start a second run or send a second run-start event on handoff.
  edit(
    'function startBackgroundRun(ctx, args, parent, toolCall, recordsRun, deps) {',
    'function startBackgroundRun(ctx, args, parent, toolCall, recordsRun, deps, existing) {'
  )
  edit(
    'run = ctx.workflowEngine.start({\n\t\t\t\t\tscript:',
    'run = existing ?? ctx.workflowEngine.start({\n\t\t\t\t\tscript:'
  )
  edit(
    'if (recordsRun) deps.recorder.start(parent.session, run);',
    'if (recordsRun && !existing) deps.recorder.start(parent.session, run);'
  )
  edit(
    'const run = ctx.workflowEngine.start({',
    `// Only an admitted, top-level foreground run may be transferred.
      let subscribe, release
      const pulse = Promise.withResolvers()
      if (exec.parent === undefined && enableRunInBackground && ctx.get('jobs')) {
        ctx.emit('lead-steer/workflow', parent, (watch) => { subscribe = watch })
      }
      const caller = exec.signal
      const run = ctx.workflowEngine.start({`
  )
  edit('parent,\n\t\t\t\tsignal: exec.signal', 'parent,\n        ...(subscribe ? {} : { signal: caller })')
  edit(
    'let result;\n\t\t\ttry {\n\t\t\t\tresult = await run.result;',
    `let result, transferred = false
      try {
        if (caller.aborted) onAbort()
        release = subscribe?.(() => pulse.resolve(null))
        result = release ? await Promise.race([run.result, pulse.promise]) : await run.result
        if (result === null) {
          if (!caller.aborted) {
            try {
              const value = startBackgroundRun(ctx, args, parent,
                { callId: exec.callId, rootCallId: exec.rootCallId }, recordsRun,
                { recorder, mirror, maxResultChars }, run)
              transferred = true
              return value
            } catch {
              // Owner's job limit: keep the only copy of the run in the foreground.
            }
          }
          result = await run.result
        }`
  )
  edit(
    'exec.signal.removeEventListener("abort", onAbort);\n\t\t\t\ttry {',
    `caller.removeEventListener("abort", onAbort)
        release?.()
        if (!transferred) try {`
  )

  if (sha256(output) !== adapterHash) throw new Error('Unexpected adapter output. No output written.')
  return output
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, target] = process.argv
  if (!source || !target?.endsWith('.mjs') || process.argv.length !== 4) {
    throw new Error('Usage: node scripts/prepare-workflow.mjs <stock lib/index.js> <new adapter.mjs>')
  }
  const output = prepare(readFileSync(source, 'utf8'))
  writeFileSync(target, output, { flag: 'wx' })
  console.log(pathToFileURL(resolve(target)).href)
}
