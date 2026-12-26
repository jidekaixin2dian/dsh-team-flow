/**
 * Opt-in rc.5 adapter for a TEST profile. No install script, profile edits,
 * global Jobs override or replacement of the installed PowerShell module.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const inputHash = 'f993dd07252de4ef348ec9940b826159bcc5bd615a69802766332eb9889f646d'
const outputHash = '1442d3b4b1248e6971a0cb029e645ddc7444f98cc13997b85857ca89a3bbd9ba'
const sha256 = text => createHash('sha256').update(text).digest('hex')

const policy = `		// Ask the companion for an explicit pending Steer. No companion = native behavior.
		const steerPolicy = (exec) => {
			if (!exec.agent || exec.parent !== void 0 || exec.host != null || exec.signal.aborted) return;
			let mode;
			try {
				ctx.emit("team-flow/pwsh-policy", exec.agent, value => { mode = value; });
			} catch { return; }
			return mode === "background" || mode === "stop" ? mode : void 0;
		};
		const deferStaleCall = (exec) => {
			if (steerPolicy(exec)) throw new HarnessError("PowerShell command deferred before launch. Read all pending user messages before deciding whether to start it.", "STEER_PWSH_DEFERRED");
		};`

const originalWait = `			let view;
			try {
				view = await registry.wait(attached.id, timeoutMs, owner, exec.signal);
			} catch {
				await stop("tool call aborted");
				throw toolAborted();
			}`

const steerWait = `			let view;
			// Abort ONLY the registry waiter on Steer. The shell job has its own
			// producer signal. A native caller abort retains its original semantics.
			const input = new AbortController();
			let mode;
			const check = () => {
				if (input.signal.aborted || exec.signal.aborted) return;
				mode = steerPolicy(exec);
				if (mode) input.abort();
			};
			const unsubscribe = !exec.agent || exec.parent !== void 0 || exec.host != null
				? () => {} : ctx.on("agent/inbox/inserted", ({agent}) => {
					if (agent === exec.agent || agent?.id === owner) check();
				});
			try {
				check();
				view = await registry.wait(attached.id, timeoutMs, owner, AbortSignal.any([exec.signal, input.signal]));
			} catch (error) {
				if (!exec.signal.aborted && input.signal.aborted && error?.name === "AbortError") {
					if (mode === "background") {
						// Keep the original handle, read cursor and completion notification.
						return { kind: "background", cwd: spec.workdir, jobId: attached.id };
					}
					if (mode === "stop") {
						const settled = await stop("user steered");
						if (settled.status === "running" || settled.status === "stopping")
							throw new HarnessError("Stop requested for job " + attached.id + ". Confirm its status with job_output before retrying.", "STEER_PWSH_STOPPING");
						throw new HarnessError("User steered. Foreground job ended with status " + settled.status + ". Partial effects may remain. Read all user updates before proceeding. Do not automatically retry.", "STEER_PWSH_STOPPED");
					}
				}
				await stop("tool call aborted");
				throw toolAborted();
			} finally {
				unsubscribe();
			}`

export function prepare(input) {
  if (sha256(input) !== inputHash) throw new Error('Expected the exact @deepseek-ai/dsh-tool-pwsh 0.3.0-rc.5 release JS. No output written.')
  const render = '`started background job ${value.jobId}`'
  const notice = '`User steered. The original command is now background job ${value.jobId}. Read all user updates and respond promptly. Keep this job unless the user wants it stopped or replaced, then call job_kill with this exact ID. Never relaunch it. Use job_output if needed.`'
  const result = input
    .replace('\t\t/** Wait on a registered foreground command', () => policy + '\n\t\t/** Wait on a registered foreground command')
    .replace(originalWait, () => steerWait)
    .replace(render, () => '(_args.run_in_background === true ? ' + render + ' : ' + notice + ')')
    .replace('const standingPolicy = resolveSandboxPolicy(exec);',
      'if (args.run_in_background !== true && promote) deferStaleCall(exec);\n\t\t\t\tconst standingPolicy = resolveSandboxPolicy(exec);')
    .replace('if (jobs !== void 0 && promote) {', 'if (jobs !== void 0 && promote) {\n\t\t\t\t\tdeferStaleCall(exec);')
    .replace('const isPromoted = result.value?.kind === "promoted";',
      'const isPromoted = result.value?.kind === "promoted" || result.value?.kind === "background";')
  if (sha256(result) !== outputHash) throw new Error('Unexpected adapter output. No output written.')
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, target] = process.argv
  if (!source || !target?.endsWith('.mjs') || process.argv.length !== 4) {
    throw new Error('Usage: node scripts/prepare-pwsh.mjs <stock lib/index.js> <new adapter.mjs>')
  }
  const output = prepare(readFileSync(source, 'utf8'))
  writeFileSync(target, output, { flag: 'wx' })
  console.log(pathToFileURL(resolve(target)).href)
}
