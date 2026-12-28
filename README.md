# Team Flow · 团队插话助手

**主代理等队友时，你仍然可以插话。队友继续工作。**

[English](README.en.md) · [npm · 0.2.4](https://www.npmjs.com/package/dsh-team-flow-continuous/v/0.2.4) · [插件市场](https://awesome-dsh-plugin.com/p/jidekaixin2dian/dsh-team-flow/) · [下载](https://github.com/jidekaixin2dian/dsh-team-flow/releases) · [更新记录](https://github.com/jidekaixin2dian/dsh-team-flow/blob/main/CHANGELOG.md)

Team Flow 是 DeepSeek Harness（DSH）的 Agent Teams 插话插件。主代理等待队友、停在 `wait_agent` 时，同会话的用户可以用 **Steer / 插话** 结束当前这一次等待，让原生 AgentLoop 继续领取原消息；队友不会被停止，Queue 仍按原语义排队。

## 团队继续做，你也能补充要求

多代理并行工作、Lead 正在等待结果时，使用 **Steer / 插话** 补充要求或调整方向。主代理继续接收你的消息，队友手头的任务继续运行；Queue 和普通发送保持原有行为。

![Steer 结束主代理等待，队友继续工作的流程示意](https://raw.githubusercontent.com/jidekaixin2dian/dsh-team-flow/main/docs/team-flow.svg)

| 输入 | 结果 |
|---|---|
| 同一 Lead 的用户 Steer | 结束本次等待，让原生循环继续领取消息 |
| Queue、普通 send、inject | 保留各自语义，不当作 Steer |
| 其他会话或队友输入 | 不直接结束这里的 Lead 等待 |
| Stop、guard、Team 变化、timeout | 保留原有结果 |

## 前台 PowerShell 插话（可选）

在 Windows 的 DSH Desktop 0.3.0-rc.5 上，配好[配套的 PowerShell 模块](docs/pwsh-steer.md)后，可在插件详情或「设置 → 前台插话」中选择 **转到后台继续**（默认）或 **停止当前命令**。前者允许原任务继续下载、写入，主代理读完消息再决定是否停止。后者可能留下未完成的文件。普通排队消息不触发这个开关。

单独安装插件不会替换宿主工具。原版 PowerShell 工具仍按原方式等待。升级 DSH 前请还原工具配置。

## 安装与更新

需要 **DSH >=0.2.0-rc.2、Node >=24**，并先启用官方 **Agent Teams**。当前持续验证 DSH 0.2.1-alpha.1 / alpha.2 / rc.2 / rc.3 / rc.4 / 0.2.2-rc.1 / 0.2.2-rc.5 / 0.2.3-alpha.2 / 0.2.3-alpha.3；详细范围见[验证记录](https://github.com/jidekaixin2dian/dsh-team-flow/blob/main/docs/verification.md)。

在市场搜索 **dsh-team-flow**，确认来源 **jidekaixin2dian/dsh-team-flow**。npm 包与 GitHub 源都包含预构建文件，无需批准安装脚本。市场识别 npm 包后会优先使用 npm；已有源安装也可检查版本更新。npm 默认通道为正式版本。

1. 等所有 Agent 空闲，备份自己的 profile；建议使用测试 profile。
2. 启用官方 Agent Teams，然后安装本插件：

```powershell
dsh plugin --profile <test-profile> add dsh-team-flow-continuous --registry=https://registry.npmjs.org
```

3. 确认本插件排在 Agent Teams bundle **之后**。按宿主要求重启，再开新会话，使用 Steer / 插话。

再次执行安装命令可更新。之前安装旧版 `.tgz` 的用户可用同一 profile 执行此命令切换到 npm 源，之后再由市场检查更新。Enter 是否执行 Steer 取决于 DSH 发送设置。

<details>
<summary>安装顺序、停用与卸载</summary>

插件声明了 bundle 顺序，但不会替你启用 Agent Teams。它停用原 `tool-agent-team` entry，加载宿主自身的官方工具，避免重复注册。自定义过 `freshProvider` / `forkProvider` 的用户应在本插件配置里保留相同值。

请使用市场的**包级开关**或卸载，恢复完整补丁层；不要只停用 loader entry，否则可能留下对官方工具的停用。

```powershell
dsh plugin --profile <test-profile> remove dsh-team-flow-continuous
```

等待 Agent 空闲后再停用或卸载。活动 wait 被停用时会返回 `TEAM_FLOW_RC2_DISABLED`；未捕获它的 PTC 程序可能停止后续语句。

</details>

更新由市场检查并在你点击后安装，不会静默后台升级；需要时按提示重启 DSH。

## 兼容边界

- 在 DSH 0.2.2-rc.1 与 0.2.2-rc.5 中，已有用户插话排队时，主代理直接发起的前台 `workflow` 会暂缓启动。主代理在下一步处理插话后，可以重新决定是否运行。在 0.2.2-rc.5 中，`wait_agent` 已随 `tool-subagent-control` 原生支持用户插话唤醒，插件动态加载正式版 `tool-agent-team` 并继续提供 `workflow` 暂缓保护。
- Steer 可以提前结束 `wait_agent`。已经启动的前台 `workflow`、`run_code` 内的 `workflow` 和其他长工具期间，插话在当前 step 结束后领取。宿主提供 `run_in_background` 时，可以用 `workflow` 的 `run_in_background: true` 在后台执行长任务，让主代理继续处理插话。
- 如果 Steer 唤醒了后台工作流的 `job_output(wait: true)`，主代理读到插话后还没输出可见文字就再次等待同一任务，Team Flow 会暂缓这次等待，提示主代理先答复。只有实际打断某任务的插话会关联该任务，旧插话不会影响之后启动的新任务；同一次插话影响多个后台任务时，重等其中任一仍在运行的任务的首次有效等待都会得到提示，随后不再重复。前台 PowerShell 与工作流两条路径共用这条记录，每次插话合计最多提示一次。原任务继续运行，已完成的结果仍可直接领取。实际答复由模型生成。
- 使用可恢复的运行时方法装饰，复用宿主 Team 工具；没有修改宿主源码或安装文件。
- 不取消 Agent、不消费或重发 Inbox 消息。成功值为 `{timedOut:false, reason:'user-steer'}`，不是伪造 timeout。
- 方法装饰不是专用官方扩展 hook；其他装饰器、缓存方法或 ABI 变化可能冲突。不支持的契约在可检测时保留原等待并告警，模块不兼容也可能加载失败。
- `user Steer` 表示经 `Agent.steer()` 投递的 user 消息，不认证第三方调用是否来自真人。
- 不保证未经测试的新版本始终兼容，也不代表上游已合并修复。隔离 Mock 测试不等于真实模型效果或生产延迟。

## 下载情况

| GitHub 安装包 | npm | 合计 |
|---:|---:|---:|
| [794](https://api.github.com/repos/jidekaixin2dian/dsh-team-flow/releases?per_page=100) | [379](https://api.npmjs.org/downloads/point/2026-10-28:2026-11-04/dsh-team-flow-continuous) | **1,173 次** |

统计于 2026-11-06；npm 数据截至 2026-11-04。GitHub 仅计安装包，npm 排除 `0.0.0-stage`。下载包含重复安装与自动化请求，不是独立用户数。

[开发与复现](https://github.com/jidekaixin2dian/dsh-team-flow/blob/main/docs/development.md) · [验证矩阵](https://github.com/jidekaixin2dian/dsh-team-flow/blob/main/docs/verification.md) · [安全说明](SECURITY.md) · [问题反馈](https://github.com/jidekaixin2dian/dsh-team-flow/issues)

反馈请附 DSH / Node / OS 版本、Native 或 PTC、Steer / Queue 设置与最小复现，隐藏凭据、认证链接和私人会话内容。

MIT · 独立社区插件，与 DeepSeek 官方无隶属关系。
