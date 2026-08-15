# dsh-bench

[English](./README.md) · **中文**

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 里把同一个任务跑在多个模型/配置变体上，并排对比它们的轨迹。

插件只注册一个工具 `bench_run`。每次试验都是一个全新的一次性 `spawn` 子 agent，它**只**看得到任务文本、看不到父会话历史——这是各个 arm 可比的前提。

## 为什么做这个

插件生态里*观察*单条会话的工具很多——用量面板、上下文构成、轨迹诊断——但没有一个能*对比*两条。没有对比，就没法回答"换个便宜模型、砍掉一半工具、压低输出预算，结果到底会不会变差"，只能凭感觉。

这里的每一个数字 harness 本来就有，插件做的只是驱动矩阵、折叠结果：

| 指标 | 来源 |
| --- | --- |
| 步数、模型墙钟时间 | `sessionStats` session-projection 单元 |
| token | `ctx.tokenMeter.measure(session)` |
| 工具调用次数与构成 | 子会话持久日志里的 `tool/call` 事件 |
| 终止原因 | `SubagentResult.stopReason` |

## 挂载

不用改 `$DSH_HOME` 里的任何东西——插件自带覆盖层。复制模板，把路径指向你 clone 的位置：

```bash
cp bench.patch.yml.example bench.patch.yml
# 然后把 `name:` 那行改成你自己的绝对路径
dsh --profile web --patch /path/to/ds-bench/bench.patch.yml
```

先验证装配，这一步不启动任何东西、零成本：

```bash
dsh --profile web --patch /path/to/ds-bench/bench.patch.yml --dump-config
```

> **路径坑。** `--patch` 覆盖层里的相对 `name:` 是按 **profile 目录**（`$DSH_HOME/profiles/<name>`）解析的，不是按 patch 文件所在目录——这和 agent preset 的行为相反（preset 里是按 preset 目录解析）。所以 profile 之外的插件必须写绝对路径，而 Windows 上 Node 的 ESM loader 只接受 `file://` URL 形式的绝对路径。

插件从 profile 之外加载，因此不在 HMR 的监视根目录内：**改动需要重启**，热重载不会生效。

## 使用

`bench_run` **默认是 dry run**，只返回计划、不发送任何请求。传 `confirm: true` 才会真正消耗 token。

```jsonc
{
  "task": "读一下 package.json，列出所有 script",
  "variants": [
    { "label": "pro" },                                       // 继承调用者的路由
    { "label": "flash", "model": "deepseek-v4-flash" },
    { "label": "no-shell", "model": "deepseek-v4-flash", "deny": ["bash", "pwsh"] }
  ],
  "repeat": 3,
  "check": ["node", "verify-scripts.mjs"],
  "confirm": true
}
```

```
Ran 9/9 trials.

| variant  | provider/model             | runs | pass | completed | outcome | steps | tool calls | tokens | llm ms | tool mix /run |
| ---      | ---                        | ---: | ---: | ---:      | ---     | ---:  | ---:       | ---:   | ---:   | ---           |
| pro      | deepseek/deepseek-v4-pro   | 3    | 3/3  | 3/3       | ok      | 7     | 8          | 24448  | 8124   | glob×3, read×2, grep×1 |
| flash    | deepseek/deepseek-v4-flash | 3    | 3/3  | 3/3       | ok      | 4     | 4          | 11047  | 3011   | read×3, glob×1 |
| no-shell | deepseek/deepseek-v4-flash | 3    | 1/3  | 3/3       | ok      | 6     | 7          | 15220  | 5340   | read×5, glob×2 |
```

没有界面：`bench_run` 是给模型调的工具，在输入框里用自然语言让 agent 调它即可。

### 成本不等于质量

`completed` 只表示子 agent 把这一轮跑完了，**不表示它把任务做对了**。`check` 命令是这里唯一的质量信号：一个 argv（不经 shell 解释，需要 shell 就自己传），每次试验结束后在工作区执行，退出码 0 记为通过。它能从 `$DSH_BENCH_OUTPUT` 拿到该次试验的最终文本，另有 `$DSH_BENCH_LABEL`、`$DSH_BENCH_RUN`、`$DSH_BENCH_STOP_REASON`。

不传它，这一轮就只测了成本，报告里会明说。一个便宜三倍但 check 不过的 arm 不是更便宜的那个，是错的那个。

### 工具面也是一条轴

每个变体都支持 `allow`（只保留这些）和 `deny`（去掉这些），于是"这个模型没有 shell 还能不能做成"变成表里的一行，而不是靠猜。

提问类工具（默认 `ask_user_question`，由 `denyTools` 配置）在**所有**试验里都被禁用：一次性的 bench 子 agent 背后没有人，提问只会把试验挂住、把墙钟时间灌水——而且一个跑去提问的 arm 根本没尝试任务，却会和一个老老实实做完的 arm 并排出现在同样的列里。

汇总口径是**中位数 + 计数，不用均值**。轨迹结果的分布更接近伯努利而不是高斯，对双峰样本取均值会报出一个任何一次运行都没产生过的数。`repeat` 小于 3 时，报告会明确提示那几列"中位数"只是单个样本、不构成趋势。

## 配置

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `providerName` | `spawn` | 子 agent provider。用 `fork` 会继承调用者的对话历史，破坏可比性。 |
| `maxTrials` | `24` | 单次调用 `variants × repeat` 的硬上限。 |
| `trialTimeoutMs` | `300000` | 单次试验的截止时间。没有它，一条卡死的路由能把整个矩阵一直挂着——曾经有一条坏路由，在总共 6 分钟的运行里独占了 5 分钟的重试退避。 |
| `checkTimeoutMs` | `60000` | 单次 check 的截止时间。 |
| `denyTools` | `["ask_user_question"]` | 无视变体设置，在所有试验里一律禁用。 |

## 有意为之的限制

- **试验串行执行。** 并发会让排队延迟污染 `llmMs`，使墙钟时间列失去可比性。
- **没有 preset 轴。** `SubagentStartRequest` 不带 preset 覆盖——子 agent 会 join 父 agent 的 preset——所以这条轴得绕开 subagent seam，改用 `ctx.agents.create()`。
- **还没有 context 消融轴**（按 arm 抑制 `agent/pre-step` 注入）。钩子的可行性已被 `$DSH_HOME/.agent-presets/anchored-standard/tool-bootstrap.mjs` 证明。
- **首个试验失败即致命。** provider 名字写错、模型路由不存在、递归深度超限属于装配问题，直接让整次调用失败，而不是拿同一个错误把整个矩阵烧完。之后的失败记为 note 并继续跑。
- **超时的试验照样计入成本。** token 已经花掉了，只有 `completed` 和 `outcome` 会把它标成没做完。

## 状态

P0，已于 2026-08-15 用一次真实的 4 试验运行（2 个 arm × repeat 2）验证。

那次运行确认了：

- 装配、模块加载、工具注册、prompt assembly 的 JSON Schema 校验、output 校验、报告渲染，全链路通。
- **没有审批死锁。** 子 agent 执行了 12 次工具调用（`glob`、`read`、`grep`），没有任何审批门卡住父会话——委派策略确实像 `child-agent.ts` 暗示的那样往下传递。
- **一个真 bug，已修：** cordis 门禁管的是服务**访问**，不只是插件激活。没声明依赖就读 `ctx.tokenMeter` 会抛 `cannot get property "tokenMeter" without inject`，于是防御性 try/catch 把所有指标列降级成了 `0`。现在可选 seam 统一走 `ctx.inject(…)` 获取；缺失时仍然能报出工具构成和完成计数，并明确写出缺了什么。
- **路由一旦损坏，重试退避会主导墙钟时间。** 一个失败的 arm 吃掉了整轮 6 分钟里的约 5 分钟：2 次 repeat × 每次 2 轮 `llm/retry`，中间还有退避。单试验超时应该进 P1。

那次运行同时产出了这个工具的第一个真实发现，也正是它存在的意义：某个 arm 拿到 `0/2` 完成、零工具调用，其子会话全部以 `turn/end → error, "Stream ended without finish_reason" (TRANSPORT)` 结束。坏掉的 provider 路由在日常聊天里是隐形的——只让人觉得"今天有点慢"——但摆在一个正常 arm 旁边就无所遁形。

P1 补上的，正是第二次真实运行暴露出来的缺口：

- **默认禁用提问类工具。** 那次两个 arm 都调了 `ask_user_question`——一次性子 agent 背后没有人，这纯粹是墙钟时间的污染，也让 5.8× 的延迟差距变得无法归因。
- **`check` 命令。** 那次运行只能得出"flash 更便宜"，永远得不出"flash 更好"，因为没有任何东西验证过两边的答案。
- **单试验超时**，起因是更早那次 6 分钟的运行里有 5 分钟耗在一条坏路由的重试退避上。
- **报表口径修正。** 工具混用那列原本是多次运行的**总和**，却和旁边**单次**的工具调用中位数并排——一张表里两种单位。现在统一成每次运行。`repeat` 小于 3 时，报告也会声明那个"中位数"只是单个样本。

## 路线图

- **P2** —— context 消融轴：按 arm 抑制 `agent/pre-step` 注入，量化每一段注入上下文到底值不值它占的 token。
- **P3** —— 轨迹 diff、经由 `ctx.agents.create()` 的 preset 轴、并发执行。

## 许可

MIT
