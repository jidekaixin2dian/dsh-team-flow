# Foreground PowerShell Steer on Windows

A user can promote a queued message to Steer while the lead is waiting on a foreground command. On Desktop 0.3.0-rc.5 this places the message in `next-step`. The agent cannot claim it until the tool batch yields. The stock [PowerShell waiter](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/shell/tool-pwsh/src/index.ts#L355-L417) kills the process if its caller aborts, so merely aborting the tool cannot implement “keep running”.

## Opt in on a separate test profile

The two choices require a cooperating PowerShell tool. Stock profiles keep native behavior. The settings page stores a preference even if the adapter is absent. **Installing or enabling Team Flow alone does not replace PowerShell.**

1. Use an idle DSH Desktop 0.3.0-rc.5 test profile with Agent Teams, local Windows PowerShell, Jobs and the standard preset. Leave `enableRunInBackground` and `promoteOnTimeout` enabled. Use Team Flow 0.2.4 or later; for a local checkout, build and pack it with `npm ci --ignore-scripts` and `npm run pack:local`.
2. From this checkout, point the following command at the release copy of `@deepseek-ai/dsh-tool-pwsh/lib/index.js`. For Desktop, that file is inside `resources/app.asar`, under `dsh/node_modules/`. Use an extracted copy. Choose a new output file in the profile's `vendor` directory so that DSH can resolve the installed host dependencies.

   ```powershell
   node scripts/prepare-pwsh.mjs <extracted-index.js> <test-profile>/vendor/pwsh-steer.mjs
   ```

   The optional development helper checks both file hashes and refuses unknown builds and existing destinations. It writes only the new module and prints its file URL. It is not an install hook or part of the npm package.
3. In the test profile's `cordis.patch.yml`, locate the standard preset's existing `tool-pwsh` entry. Change only its `name` from `'@deepseek-ai/dsh-tool-pwsh'` to the quoted file URL. Keep the id, platform condition and other options. Do not add a second tool. Start a new session under this preset.
4. Open **Team Flow → PowerShell Steer** on the plugin detail page or **Settings → PowerShell Steer**. The field is `foregroundPwsh` on `dsh-team-flow-continuous`. Both controls use the same live config revision. On hosts without live forms the existing Team Tools configuration remains available.
5. To roll back, restore the original tool name and reload the test profile when idle. Remove the generated copy only after no session uses it. Restore the stock entry before upgrading DSH. A new release needs a fresh compatibility check.

## Behavior

- **Continue in background** (`background`, default with the adapter) releases only the foreground waiter and gives the model the original job ID. Output is still readable and the existing completion notification remains available. Downloads and writes can continue while the model decides. An explicit request to stop is handled by the model with `job_kill`.
- **Stop the command** (`stop`) asks the host to stop that command and reports its status before continuing the turn. This does not undo partial effects.
- The host asks for the policy through `team-flow/pwsh-policy` at the point of use. The plugin answers only for a pending user Steer on the same lead. Queue, plain injection, unrelated sessions, nested calls, teammates and explicit background starts retain their behavior. A stale foreground command may be deferred before launch.
- A silent blocking re-wait on the promoted job may receive one reminder after a delivered Steer. A visible answer clears that obligation. Only the Steer that actually interrupted a job is linked to it, so an earlier Steer does not gate a later-started job. The reminder shares one per-Steer record with background workflow waits, so one Steer prompts at most once across both paths. It does not consume job output or gate cancellation.
- This handles local, registry-backed `pwsh` waits only. It does not preempt model generation, an approval prompt, unrelated tools or a foreground workflow. Delivery still happens at a native step boundary.

For a separate experiment covering model streams, cooperative tools and foreground workflow handoff, see the [opt-in rc.5 lead example](../examples/lead-steer/README.md).

## Reproduction

Start a fresh session for each case. Use a harmless foreground command and confirm the tool name is `pwsh` with `run_in_background` absent or false.

```powershell
Write-Output START; Start-Sleep -Seconds 24; Write-Output OLD_DONE
```

While it runs, queue a question asking for 37 × 23, then promote it to Steer. Queue a second question asking for 12 × 13 and promote that too. In the API the two actions are `session/prompt` with `mode: "queue"` and `session/updateQueue` with `action.kind: "steer"` on the same item. Do not use the global Stop button. Try the stock tool, both preferences and a request to stop after choosing background mode.

Check the job ID, registration count, wait result, both claimed user messages, assistant answers, final job status and turn end reason. In background mode ask the lead to keep the timer running and report the final output. Both answers should come before `OLD_DONE`. In stop mode change the question without explicitly asking to cancel. Verify that the job stops and both questions are still answered in the same turn.
