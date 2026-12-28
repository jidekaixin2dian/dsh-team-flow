# Changelog

## 0.2.4 — 2026-12-29

### 中文

- 新增前台 PowerShell 插话设置（DSH Desktop 0.3.0-rc.5 的可选配套适配器）：可在插件详情或「设置 → 前台插话」选择「转到后台继续」（默认）或「停止当前命令」。单独安装插件不会替换 PowerShell 工具，未配置适配器时保持原生行为；详见 `docs/pwsh-steer.md`。
- 修复后台工作流 `job_output(wait: true)` 被用户插话释放后，主代理未输出可见答复就再次等待的提醒：同一次插话影响的多个后台任务不再只记住最后一个，重等任一仍在运行的任务都会在首次有效等待时提示一次；只有实际打断某任务的插话会关联该任务，旧插话不继承之后启动的新任务；前台 PowerShell 与工作流两条路径共用同一条插话记录，每次插话合计最多提醒一次。已完成任务、已有可见答复、普通 Queue/inject、显式 Stop 和不相关任务保持原有行为。

### English

- Add the opt-in foreground PowerShell Steer setting for DSH Desktop 0.3.0-rc.5 with a companion adapter: choose **Continue in background** (default) or **Stop the command** from the plugin detail page or Settings → PowerShell Steer. Installing the plugin alone does not replace the PowerShell tool, and stock profiles keep the native behavior; see `docs/pwsh-steer.md`.
- Fix the reminder when a user Steer releases background workflow `job_output(wait: true)` calls and the Lead waits again without a visible reply. One Steer may affect several background jobs; only the Steer that actually interrupted a job is linked to it, so an earlier Steer never gates a later-started job. The first valid re-wait of any still-running affected job prompts once, and the foreground PowerShell and workflow paths share one record so each Steer prompts at most once in total. Completed jobs, existing visible answers, ordinary Queue/inject, explicit Stop and unrelated jobs retain their behavior.

## 0.2.3 — 2026-12-02

### 中文

- 支持 DSH 0.2.3-alpha.3 的工具注册表。保留原生插话唤醒和 PTC 内的等待。
- 支持自定义名称的 Workflow。将插件的 workflowToolName 设为同名后，已有插话排队时会暂缓下一次前台 Workflow。正在运行的 Workflow 继续执行。

### English

- Support the new tool registry in DSH 0.2.3-alpha.3, including native Steer wakeup and waits inside PTC.
- Set the plugin's workflowToolName to match a renamed Workflow tool. A pending Steer defers the next foreground workflow and leaves already running workflows active.

## 0.2.2 — 2026-11-21

### 中文

- 支持 **DSH 0.2.2-rc.5**（`9c2670d3`），并将 `rc5` 纳入兼容矩阵与 CI 检查。
- 修复在 DSH 0.2.2-rc.3+ / 0.2.2-rc.5 上加载失败与旧配置报错的问题：宿主已将 Agent Teams 迁出实验目录并重命名为 `@deepseek-ai/dsh-tool-agent-team` / `@deepseek-ai/dsh-agent-team`，插件现按宿主版本动态加载对应 Team 工具包，并过滤从旧版本升级时残留的 `interrupt` / `freshProvider` / `forkProvider` 配置键。
- 适配 DSH 0.2.2-rc.5 的原生 `wait_agent`（已迁入 `tool-subagent-control` 并原生支持用户插话唤醒），同时在新宿主上继续保留「待处理用户 Steer 期间暂缓直接前台 `workflow`」能力。

### English

- Support **DSH 0.2.2-rc.5** (`9c2670d3`) and add `rc5` to the compatibility matrix and CI checks.
- Fix startup and upgraded-profile failures on DSH 0.2.2-rc.3+ / 0.2.2-rc.5: Agent Teams graduated from experimental packages to `@deepseek-ai/dsh-tool-agent-team` / `@deepseek-ai/dsh-agent-team`, so the plugin now resolves the matching Team tool package at runtime and strips legacy `interrupt` / `freshProvider` / `forkProvider` keys carried over from older profiles.
- Respect native `wait_agent` Steer wakeup in `tool-subagent-control` on DSH 0.2.2-rc.5 while continuing to defer direct foreground `workflow` calls when a user Steer is pending.

## 0.2.1 — 2026-11-10

- Lead 有待处理的用户 Steer 时，延后尚未启动的前台 `workflow`，让宿主先处理插话。已运行的工作流和后台工作流继续执行。
- Defer foreground `workflow` calls that have yet to start when the Lead has a pending user Steer. Running and background workflows continue.

## 0.2.0 — 2026-11-06

- 版本命名转正：不再使用 `-alpha.N` 后缀，与 File Actions / Toolgate 一致采用纯 semver 版本号；0.2.0 高于 0.2.0-alpha.9，旧预览版用户可正常收到更新提示。
- npm 默认通道与 GitHub Release 从预览版转为正式版本；运行时代码与 0.2.0-alpha.9 完全一致，本轮只改版本元数据与相关说明。

- 兼容验证扩展到 DSH **0.2.2-rc.1**（`66491b05`）：严格 TypeScript 检查与 18 项
  隔离矩阵全部通过（`--host rc1`，CI 矩阵同步加入该 pin）。0.2.2 将
  `tools.execute` 改为原始调用批量、执行器按 Agent 作用域拆分——测试驱动以
  `tools.executable` 探测双代际并适配，生产代码不直接调用 `tools.execute`，
  wait_agent 装饰、Steer 唤醒、Node PTC 续跑与卸载还原行为不变。
- Extend verified host coverage to DSH **0.2.2-rc.1**: the strict TypeScript
  check and the full 18-item isolated matrix pass (`--host rc1`; the CI matrix
  gains the pin). 0.2.2 reshaped `tools.execute` into raw call batches and
  split executors per Agent scope — the test driver probes `tools.executable`
  and speaks both generations, production code never calls `tools.execute`
  directly, and wait_agent decoration, Steer wake, Node PTC continuation and
  unload restoration are unchanged.
- `tests/rc2.spec.ts` 的 interrupt 检查宿主名单加入 rc1：`interrupt=false`
  选项延续到 0.2.2，此前该检查在新 pin 上被跳过。
- The interrupt check in `tests/rc2.spec.ts` now also runs on the rc1 pin:
  the `interrupt=false` option carries into 0.2.2, where it was previously
  skipped.

## 0.2.0-alpha.9 — 2026-10-28

- 发布与更新维护：明确 npm 安装、GitHub 来源迁移、市场检测与重启步骤；保留既有运行时行为。
- 固定并验证 DSH 0.2.1-rc.4，同时保留较旧宿主回归。
- 新增 npm 公开发布配置、tag/main/CI/归档门槛与 Trusted Publishing 工作流；继续复用宿主运行时，不安装第二份 DSH。
- 保留 alpha 版本；npm 默认安装仍是预览版，先在测试 profile 验证。


## 0.2.0-alpha.8 — 2026-10-26

- 重整中英文 README：安装更新优先，保留兼容与权限边界，开发说明移入独立文档。
- Refresh Chinese/English documentation and installation guidance; runtime behavior is unchanged.
- 新增流程示意，保留 alpha 标识；GitHub 源安装支持市场版本检查。


## 0.2.0-alpha.7 — 2026-10-24

Verify official DSH 0.2.1-rc.3 (`1f81c047`) and make it the default pinned host: strict TypeScript check and the full 18/18 isolated matrix pass, with the `interrupt=false` check now also running on rc.3 (rc.2 re-verified 18/18). rc.2 → rc.3 ships UI features and version bumps only — none of the packages this plugin binds to changed source, so the runtime adapter is unchanged. CI matrix grows to four hosts (alpha1/alpha2/rc2/rc3); evidence and the rc.3 compatibility report are added under docs/ and verification/.

## 0.2.0-alpha.6 — 2026-10-24

Bind the `presentResult` wake detection to the serialized `{"timedOut":false,"reason":"user-steer"}` value instead of matching the Chinese presentation copy by prefix, so future copy or locale changes cannot break result routing; Steer wake behavior is unchanged and the 18/18 rc.2 isolated matrix re-runs green. Also carries the earlier non-runtime commits: the unified public host verification matrix and the typecheck output directory for reused host checkouts.

## 0.2.0-alpha.5

Verify latest official DSH 0.2.1-rc.2 (687f282e8625c6b8d11ff58211a90524be2e4317). Add it as the default pinned host and third Windows CI target, adapt the isolated harness to the host's lifecycle-owned JSONL persistence plugin, and test Steer with the new `interrupt=false` configuration. Runtime capability adapter and package identity remain unchanged. Chinese display name: 团队插话助手.

## 0.2.0-alpha.4

DSH Market packaging: declare Agent Teams bundle ordering and the minimum DSH version, ship an icon and exported manifest/patch paths, and track generated runtime files so the market's GitHub-source fallback installs without build scripts. Add isolated marketplace source/toggle/order checks, package installation checks and official patch composition regression coverage. The Steer runtime implementation is unchanged.

## 0.2.0-alpha.3

First public preview of the plugin-only capability adapter. Packages the same runtime implementation tested locally across rc.2, alpha.1 and alpha.2, with a standalone source tree, reproducible test harness and public installation guide. No host source patch.
