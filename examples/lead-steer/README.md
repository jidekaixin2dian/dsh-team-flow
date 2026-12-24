# Lead Steer on Windows Desktop 0.3.0-rc.5

This opt-in example lets the lead read a user Steer during a model stream, a cooperative tool call or a foreground workflow. It uses private rc.5 agent methods. The package does not load it or distribute it. The [PowerShell preference](../../docs/pwsh-steer.md) is independent.

Use a disposable profile with harmless inputs. A real Steer can cancel pending approvals and signal top-level tools, including tools capable of writing. Partial effects remain. Tools that ignore cancellation may keep the lead waiting. Never use a working session for this experiment.

## Set up an isolated host

1. Use Node 24 and the Windows Desktop 0.3.0-rc.5 runtime with its standard preset, Jobs and workflow background support enabled. Give the test process its own `DSH_HOME`, `DSH_AGENTS_HOME`, profile, session store and workspace. Disable hot reload. Keep the installed runtime and active profile untouched.
2. Extract a copy of `dsh/node_modules/@deepseek-ai/dsh-tool-workflow/lib/index.js` from the release's `resources/app.asar`. In the repository root, substitute your test paths below. The generator checks the input and output hashes and requires a new output file.

   ```powershell
   node scripts/prepare-workflow.mjs D:/test/stock/index.js D:/test/profile/vendor/workflow.mjs
   Copy-Item -LiteralPath examples/lead-steer/lead.mjs -Destination D:/test/profile/vendor/lead.mjs
   ```

3. Add this top-level entry to the test profile's `cordis.patch.yml`, adjusting the URL to point to the copy.

   ```yaml
   - insert:
       - id: dsh-lead-steer
         name: 'file:///D:/test/profile/vendor/lead.mjs'
         config: {}
   ```

4. In the standard preset's `config.plugins`, locate `delegation` → `tool-workflow`. Replace its package name with the quoted file URL printed by the generator. Preserve the id, options, other entries and `workflow-ptc`. If overriding the preset, keep its full list of plugins. Do not register a second workflow tool.
5. Start the isolated host and check that both modules loaded. To revert, stop it when idle, remove the lead entry and restore the original workflow name before removing the two copies.

## Reproduce

Use a fresh session per case. For a baseline, try the same inputs with both modules absent. Select DeepSeek V4.1 Flash at Max. During the indicated event, queue a question with `session/prompt` in `queue` mode, then promote that same item with `session/updateQueue` and `action.kind = "steer"`. Keep the turn running. Queue alone should leave the current operation alone. Use the host trace or the module's transient `inspect(agent)` to verify the operation was still active at promotion.

1. **Reasoning** — Ask for a detailed derivation of the number of domino tilings of a 3 × 12 board without tools. After the first `reasoning-delta`, ask the model to drop the original question and answer 37 × 23 without tools.
2. **Read** — In the empty test workspace, create a 60,000,000-byte fixture with the command below. Ask for one native `read` of `sample.txt` with `offset=5000000`, `limit=1` and no other tools. Promote the same follow-up as above while `read` is active. Discard the fixture with the workspace.

   ```powershell
   node -e "require('node:fs').writeFileSync('sample.txt', 'fixture-abc\n'.repeat(5000000), {flag:'wx'})"
   ```

3. **Workflow** — With read-only workspace access, request exactly one foreground `workflow` with `run_in_background=false`, no subagents and the following script. After `tool-workflow/run-start`, ask for 37 × 23 immediately and the timer result when ready. Explicitly ask to keep the original run and avoid restarting it.

   ```js
   const a = new Int32Array(new SharedArrayBuffer(4))
   const start = Date.now()
   for (let i = 0; i < 18; i++) {
     await Atomics.waitAsync(a, 0, 0, 2000).value
     log(String(i + 1))
   }
   return { marker: 'FINAL-36', n: 18, ms: Date.now() - start }
   ```

Measure from promotion to the old `assistant/attempt` or `tool/result`, the matching `user/message` and the first answer text. Check for **851** in the same turn. For the workflow, expect a single start, the original run ID on handoff, one job, an answer before completion, and both `tool-workflow/run-end` and `job/settled` completed. Check the final marker and that the host remains responsive after settlement. If Jobs cannot accept the handoff, the foreground caller keeps waiting on the same run.

## Offline regression checks

Run `node --unhandled-rejections=strict --test tests/lead-steer.test.mjs`. To include both generated-module tests, first set `$env:DSH_TEST_WORKFLOW_ADAPTER` to the absolute path of the generated file with its rc.5 dependencies resolvable by Node. These cases use a fake registry and a controlled completion promise to check handoff and the job limit.

An earlier prototype tried to restore `exec.signal` after the host had frozen the execution object. This can terminate the host. The example sets a local signal only if the field is writable, awaits tool cleanup and never writes back after settlement. The tests freeze the execution during cancellation and before job completion.
