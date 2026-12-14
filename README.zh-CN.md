<div align="center">

<img src="assets/logo.png" width="120" alt="Agent Baton 图标" />

# Agent Baton

**让 Claude、Codex 和 Antigravity 互相派活，结果自动送回发起的对话。**

[![Tests](https://github.com/SmileYangzy/agent-baton/actions/workflows/test.yml/badge.svg)](https://github.com/SmileYangzy/agent-baton/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Windows 10 | 11](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D6?logo=windows&logoColor=white)
![Node.js 20+](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

[English](README.md) · **简体中文**

</div>

Agent Baton 把三个原本互不相通的 AI 桌面应用连起来：**Claude Desktop**（Claude Code）、**Google Antigravity** 和 **OpenAI Codex**（桌面端与 CLI）。在其中任意一端，都可以给另一端新建任务、发送追问、读取对话记录；对方结束后，最终答复会自动送回发起任务的那个对话。不用在窗口之间复制提示词，也不用隔几分钟切过去看对方是否完成。

全部在本机运行：一个小型 Broker 进程监听当前用户的命名管道，三端各通过自己的插件与它通信。没有 npm 依赖，不收集任何遥测数据。

名字取自接力棒（baton）：把活交给另一个智能体，做完再交回来。

> **在 Claude 里说：**「让 Antigravity 里的 Gemini 审一下 `docs/design.md`，再让 Codex 检查最近一次提交，两边不要看到对方的意见。」
>
> 两个任务分别在各自的应用里开成正常的侧边栏对话。两边都结束后，一份合并的报告回到这个 Claude 标签页。

## 目录

- [为什么需要它](#为什么需要它)
- [功能](#功能)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [安装](#安装)
- [使用](#使用)
- [开出侧边栏对话](#开出侧边栏对话)
- [配置](#配置)
- [安全与隐私](#安全与隐私)
- [故障排查](#故障排查)
- [已知限制](#已知限制)
- [开发](#开发)
- [参与贡献](#参与贡献) · [许可证](#许可证)

## 为什么需要它

同时使用多个 AI 编程助手时，常见的情况有：

- 请另一个模型独立复核一遍，因为不同家族的模型容易发现不同的问题；
- 一个应用的额度用完，换到另一个应用继续，却要把上下文重新讲一遍；
- 把提示词粘到另一个窗口，然后反复切回去看它做完没有。

Agent Baton 把这些都变成一次工具调用：当前对话里的助手负责派活，另一端在自己的原生对话里完成，答复自动回到原处。

## 功能

| | |
|---|---|
| **六个方向** | Claude ⇄ Antigravity ⇄ Codex。每一端都能给另外两端新建任务、追问、查看状态、读取对话记录。 |
| **答复自动送回** | 三端的 Stop hook 会把最终答复送进发起任务的那个对话。标签页休眠或关闭时，答复先排队，标签页回来后补投；超过 48 小时仍未送达的会提醒。 |
| **原生对话** | 派给 Antigravity 的任务直接开成侧边栏对话。Claude 和 Codex 通过[中转标签](#开出侧边栏对话)开出侧边栏会话；没有中转标签时，以后台会话或 `codex exec` 线程运行，同样可以追问。 |
| **背靠背评审团** | 把同一个问题并行发给两到三个模型家族。成员之间互相看不到草稿，全部完成后合并成一份报告。 |
| **主控交接** | 一次调用把主控角色交给另一端。新主控会拿到交接文件、最近几轮对话、上一任的原始日志和整段对话的骨架，进行中的任务也会转给它。 |
| **内置浏览器与 Computer Use** | Broker 将需要这些能力的任务派给 Codex 桌面端，不限制线程内的 shell 或浏览器工具。 |
| **核实实际服务的模型** | Codex 和 Claude 的回报会对照派单模型、自报模型及 [Magpie](#配置) 网关记录。Antigravity 原生任务读取客户端元数据，实际模型与派单不同时提示。见[模型核对](#模型核对)。 |
| **共享项目记忆** | 任意一端都能读取项目的 `HANDOFF*.md` 和 Claude 的 `MEMORY.md`。 |
| **通知** | 长任务完成、对方提问或出错时，发送 Windows 通知和飞书消息。可选。 |
| **统一清理** | 在一个列表里查看并归档三端已结束的对话。 |

## 工作原理

```mermaid
flowchart LR
    subgraph C["Claude Desktop"]
        CP["claude-plugin<br/>MCP server · hooks"]
    end
    subgraph A["Antigravity Desktop"]
        AP["antigravity-plugin<br/>adapter · MCP server · Stop hook"]
    end
    subgraph X["Codex Desktop / CLI"]
        XP["codex-plugin<br/>MCP server · Stop hook · relay skill"]
    end
    B(["Broker<br/>命名管道 · 任务台账 · 回报队列"])
    CP <--> B
    AP <--> B
    XP <--> B
```

- **Broker**（`broker/`）：独立运行的 Node.js 进程，持有命名管道 `\\.\pipe\LOCAL\agent-baton-v1`、任务台账（`~/.agent-baton/tasks.json`）和未送达的回报队列。安装脚本会启动它；它没在运行时，任意一端的插件都会重新拉起。它经 WMI 启动，所以关掉拉起它的那个应用也不会跟着退出。
- **插件**：每一端都有一个 MCP server（助手调用的工具）和一个 Stop hook（在一轮结束时通知 Broker）。Antigravity 的插件还在 Antigravity 内部运行一个轻量适配器，因为 Antigravity 的对话要通过它的本地 agent API 创建。
- **送达方式**：送到 Claude 走 Claude Code 的本地会话通道，送到 Antigravity 走它的 agent API，送到 Codex 走 [Codex 中转标签](#开出侧边栏对话)（或由线程自己调用 `bridge_peek_pending` 查收）。

从 Claude 派活给 Antigravity 再收到答复的完整过程：

```mermaid
sequenceDiagram
    participant You as 用户
    participant Claude as Claude 标签页
    participant Broker
    participant Agy as Antigravity
    You->>Claude: 「让 Gemini 审一下方案」
    Claude->>Broker: agy_new_task
    Broker->>Agy: 新建对话并发送任务书
    Note over Agy: 在自己的侧边栏对话里工作
    Agy-->>Broker: Stop hook：本轮结束
    Broker-->>Claude: 带最终答复的回报
    Claude->>You: 总结
```

## 环境要求

- **Windows 10 或 11**。安装脚本、Broker 启动方式和系统通知都依赖 Windows。
- **Node.js 20 及以上**，并在 `PATH` 中（开发环境为 Node 24）。
- **PowerShell 7**（`pwsh`），用于运行安装脚本。
- **三个应用中至少两个**：
  - Claude Desktop（含 Claude Code，已在 Claude Code 2.1.335 上测试）；
  - Google Antigravity Desktop，需支持插件和 sidecar；
  - OpenAI Codex Desktop 或 Codex CLI（已在 26.1201 上测试）。

Antigravity 关闭时，Claude ⇄ Codex 照常可用；派给 Antigravity 的任务需要 Antigravity Desktop 处于打开状态。

## 安装

```powershell
git clone https://github.com/SmileYangzy/agent-baton.git
cd agent-baton
pwsh -File .\install.ps1
```

安装脚本依次完成：

1. 把 `shared/` 复制到三个插件目录；
2. 把 Antigravity 插件装到 `~/.gemini/config/plugins/agent-baton`，Antigravity 会在几秒内热加载；
3. 启动 Broker 并确认它能响应；
4. 用官方 `claude plugin` 命令安装 Claude Code 插件；
5. 用 `codex plugin` 安装 Codex 插件，并在 `~/.codex/hooks.json` 中加入 Agent Baton 的 Stop hook，不改动该文件里的其他内容。

用 `-SkipAntigravity`、`-SkipClaude` 或 `-SkipCodex` 可以跳过某一端。仍有桥接任务在运行时，安装脚本不会重启 Broker；等任务结束，或加 `-ForceRestart` 强制重启。

安装完成后：

- **Claude Desktop**：新开一个标签页（或运行 `/reload-plugins`）加载新工具。
- **Codex Desktop**：在首次提示时信任 `codex-stop.mjs` 这个 hook。
- **Antigravity**：无需操作。

要确认连接正常，可以让任意一端的助手「检查一下 Agent Baton 的状态」。

升级时先 `git pull`，再运行 `install.ps1`。克隆下来的目录不要移动：Claude Desktop 直接从其中的 `claude-plugin/` 运行插件，Broker 和 Codex 的 Stop hook 也从这个目录运行。卸载时运行 `pwsh -File .\uninstall.ps1`，`~/.agent-baton` 中的历史记录会保留。

## 使用

一般不需要直接写工具名，用自然语言提出要求即可。每个插件都附带技能说明，助手会据此判断何时调用哪个工具：Claude 里是 `/agy-dispatch`、`/codex-dispatch`、`/council-dispatch`；Antigravity 里是 `/claude-dispatch`、`/codex-dispatch`、`/council-dispatch`；Codex 里是 `$baton-dispatch` 和 `$baton-relay`。

| 发起端 ↓ · 目标端 → | Claude | Antigravity | Codex |
|---|---|---|---|
| **Claude** | — | `agy_new_task`、`agy_send_message` | `codex_new_task`、`codex_send_message` |
| **Antigravity** | `claude_new_task`、`claude_send_message` | — | `codex_new_task`、`codex_send_message` |
| **Codex** | `claude_new_task`、`claude_send_message` | `agy_new_task`、`agy_send_message` | — |

可以这样说：

```text
让 Antigravity 里的 Gemini 审一下 docs/design.md，审完回报。
让 Codex 修好 D:\Work\MyApp 里失败的测试，再告诉我它改了什么。
在 D:\Work\MyApp 新开一个 Claude 会话，给 parser.ts 写单元测试。
就这个方案开一次背靠背评审，Gemini 和 Codex 各审一份。
我的额度快用完了，把主控交给 Antigravity。
还有哪些 Agent Baton 回报没送到我这里？
```

答复以一条新消息的形式出现在发起任务的对话里：

```text
[Codex 任务回报] 本轮结束
✅ 模型核对：一致 — 派单指定 gpt-… / high，自报 gpt-… / high，网关记录 gpt-… / high
- 标题: 修复 parser 测试失败
- 请求模型: gpt-… (high)
- 实际服务: gpt-… / high（本轮 12 次请求全部如此）
### Codex 最终回复
测试失败的原因是……
```

全部工具见 [docs/tools.md](docs/tools.md)。

### 模型核对

子代理实际跑的不是指定的模型，这种情况很容易漏看：网关可能把请求转到别处，模型短名可能映射错，定时任务也可能开在默认模型上。所以经 `codex_new_task`、`codex_send_message`、`claude_new_task`、`claude_send_message` 派出的任务书，末尾都会自动加一句：

```text
回复第一句请如实写出你实际运行的模型名和推理等级。
```

任务书里已经有同样的要求时不再重复加。主控交接、评审团成员和不等回复的消息（`wait_for_reply: false`、`auto_notify: false`）不加这句。

对方回复后，回报标题下面一行把三处信息放在一起比：

- **派单指定**：派单时要求的模型和推理等级；
- **自报**：回复第一句写出的模型和推理等级（前面有「收到。」这类短句也能识别）。只保留模型名，前后的路径、路由前缀都去掉。只复述派单要求的句子不算自报；先复述要求、再说实际运行哪个模型时（「派单指定 X，但实际运行 Y」），以 Y 为准；
- **网关记录**：配合 Magpie 网关时，网关为这一轮记下的模型和推理等级。按会话号和这一轮的时间窗找请求，只算带目标端客户端标签（`codex`、`claude-desktop`、`claude`）或没有标签的请求。

```text
[Codex 任务回报] 本轮结束
⚠️ 模型核对：不一致（模型 网关≠派单、自报≠网关） — 派单指定 gpt-6.2-astra / xhigh，自报 gpt-6.2-astra / xhigh，网关记录 gpt-6-astra / xhigh
```

| 这一行开头 | 含义 |
|---|---|
| `✅ 模型核对：一致` | 能比的几项都一致 |
| `⚠️ 模型核对：不一致（…）` | 有不一致的地方，括号里写明是哪两项，比如 `网关≠派单`（网关实际服务的模型不是你指定的）或 `自报≠网关`，或者写明网关这一轮用了不止一个模型或推理等级 |
| `❔ 模型核对：未核到网关记录` | 这一轮没有网关记录：本机没有 Magpie 网关日志，或者这一端没走网关。派单指定和自报照样比 |
| `ℹ️ 模型核对：无从比对` | 网关有记录，但没有可以对照的：派单没指定能识别的模型，回复里也没写 |

模型名按词比对：`GPT-6.2 Sol`、`gpt-6.2-sol` 和 `provider/gpt-6.2-sol` 视为一致，短名 `opus` 与 `claude-opus-5-5` 一致，`gpt-6-astra` 与 `gpt-6.2-astra` 不一致。模型往往只知道自己属于哪个系列、说不准具体版本，所以自报 `GPT-6` 与 `gpt-6.2-sol` 视为一致；两者冲突时以网关记录为准。核对不会卡住或丢掉回报。`codex_task_status`、`claude_task_status` 和两端对应的记录读取工具也在 `modelCheck` 字段里返回同样的结果（只含模型和推理等级，不含回复原文）；网关在回报发出后才记下这一轮时，`codex_task_status` 会重新核对一次。

**Antigravity 原生任务**不要求自报，也不查网关。回报从 Antigravity 元数据读取实际模型，仅在与派单模型不同时提示。

**关闭方法**：单次派单传 `model_check: false`，比如要求回复第一行必须是机器可读格式时。要全部关闭，在用户环境变量里设 `AGENT_BATON_MODEL_CHECK=0`，再运行一次 `install.ps1`，让 Broker 带着这个设置重启。单次传 `model_check: true` 仍会为这一次打开。

### 标签页休眠或关闭时的回报

Claude Desktop 会让空闲的标签页休眠。发给休眠标签页的回报先在 Broker 中排队，标签页醒来后大约一分钟内送达。标签页已归档或不会再打开时，可以在任意一个 Claude 标签页里查看排队中的回报（`bridge_pending_replies`），并认领到当前标签页。超过 48 小时仍未送达的回报会触发通知。

### 背靠背评审团

三端都可以用 `council_start` 把同一个问题同时发给多个成员，每个成员在各自隔离的对话里作答。所有成员都答完后，一份合并报告送回发起的对话，同时保存到磁盘。不传 `members` 时使用默认阵容，阵容里的模型可以用环境变量修改（见 [docs/configuration.md](docs/configuration.md#review-council-models)）。

### 主控交接

`agy_handoff`（Claude → Antigravity）和 `handoff_to_claude`（Antigravity 或 Codex → Claude）会新开一个主控对话，新主控直接与用户对话，不再向发起方回报。任务书给出当前交接文档的绝对路径。接手时用本地工具完整读取，必要时分段读到文件末尾。最近轮次预览、原始日志、对话骨架和交接清单只作补充。[共享项目记忆](docs/tools.md#project-memory-and-handoffs)也只返回有长度上限的预览。

## 开出侧边栏对话

| 目标端 | 有中转标签时 | 没有中转标签时 |
|---|---|---|
| **Antigravity** | 原生的侧边栏对话（不需要中转标签） | — |
| **Codex** | Codex Desktop 原生线程 | 可以追问的持久 `codex exec` 线程，记录在 Codex CLI 历史里，不出现在桌面端侧边栏 |
| **Claude** | 确认并绑定后创建原生侧边栏会话 | 后台会话（`claude --bg`），可以导入侧边栏，导入后回报照常送达 |

上表描述普通任务的默认行为。主控可以按任务选择 `visibility`，追问已有任务时优先用原会话 ID。

- `required`：重要任务、主控交接或需要人工接管时使用。Codex 中转离线时排队；Claude 没有可用的专用或指定中转时不启动任务。两者都不会改走后台。
- `preferred`：普通 Claude 任务优先使用侧边栏。中转不可用时允许后台执行，返回 `fallbackReason`。
- `background`：日志检查、批量整理等不需要交互的任务直接在后台执行。若任务依赖 Codex 桌面能力，不能选此项。

如果只想准备一条消息，可以说「在 Codex 里打开草稿，先别发送」。`bridge_desktop_draft` 默认只返回链接。明确要求打开时，传 `open: true`，再由用户确认目录并发送。草稿不绑定任务，也不自动回报。链接包含正文和可选目录，不要写入敏感信息。已排队或等待确认的任务不要再开草稿。

**Codex 中转标签**：在 Codex Desktop 新开一个聊天标签页，在底部输入框输入 `$baton-relay` 并发送，然后保持这个标签页打开。它会等待任务，并为每个任务开出一个原生线程。需要内置浏览器、Chrome 或 Computer Use 的任务（`requires: ["iab" | "chrome" | "desktop_control" | "human_takeover"]`）走桌面端派发；中转标签离线时留在队列。`requires` 声明最低所需能力，并不限制线程内的工具。工作目录是子目录时，Relay 会用已登记的最近上级本地项目创建线程。中转标签还负责把回报推送给在别处发起任务的 Codex 线程。

**Claude 中转标签**：在专用标签页调用 `bridge_relay_tab`，设置 `action: "set"`。同一标签可以反复使用，不需要轮询。标签休眠时，先重新打开它。插件不会借用其他空闲会话。若出现提议卡片，请在该标签确认。10 分钟内没有绑定新会话，Broker 会在下一轮检查时通知发起端。确认没有启动过原任务后再考虑重派。

## 配置

大多数情况下不需要任何配置。最常改的几项：

| 变量 | 作用 |
|---|---|
| `AGENT_BATON_STATE_DIR` | 台账、日志和队列所在目录（默认 `~/.agent-baton`） |
| `AGENT_BATON_CLAUDE_EXE`、`AGENT_BATON_CODEX_EXE` | 指定使用的 `claude` 或 `codex` 可执行文件 |
| `CODEX_HOME` | Codex 主目录（默认 `~/.codex`） |
| `AGENT_BATON_MAGPIE_USAGE_PATH` | Magpie 模型网关的用量日志，用于「实际服务」一行和[模型核对](#模型核对)（默认 `~/.config/magpie/usage.jsonl`）；文件不存在时不显示「实际服务」，模型核对写明未核到网关记录 |
| `AGENT_BATON_MODEL_CHECK=0` | 关闭[模型核对](#模型核对)：任务书不再请对方报模型，回报里也没有核对行（单次传的 `model_check` 优先） |
| `AGENT_BATON_LARK_CLI` | 飞书通知使用的 `lark-cli` 路径 |
| `AGENT_BATON_NO_AUTOSTART=1` | 禁止插件自动拉起 Broker |
| `AGENT_BATON_COUNCIL_CODEX_MODEL`、`AGENT_BATON_COUNCIL_CLAUDE_MODEL`、`AGENT_BATON_DEFAULT_CODEX_MODEL` | 默认评审团使用的模型（默认分别为 `gpt-6.3-astra`、`claude-opus-5-5`、`gpt-6.2-sol`）；模型网关要求使用自己的路由名时设置 |

全部环境变量、通知设置和状态目录中的文件说明见 [docs/configuration.md](docs/configuration.md)。

**Codex 速度档**：Codex Desktop、VS Code 插件和 Codex CLI 共用 `~/.codex/config.toml`，在界面里打开 Fast 会写入 `service_tier = "priority"`。Agent Baton 用 `codex exec` 运行的任务会显式使用标准档，除非明确要求 `service_tier: "priority"`。经 Codex 中转标签开出的线程沿用 Codex Desktop 自己的设置。

## 安全与隐私

- **只在本机通信**：Broker 只监听当前 Windows 会话本地命名空间中的命名管道，不开放任何网络端口。Antigravity 适配器使用一个随机生成的 32 字节令牌认证，令牌保存在状态目录中。
- **没有遥测**：唯一的对外流量是自行开启的飞书通知。
- **子进程环境干净**：Broker 启动的程序（`claude --bg`、`codex exec`）使用正常的用户环境，不继承恰好拉起 Broker 的那个应用的会话变量和凭据。
- **沿用各应用自身的权限**：派出的任务在目标应用的权限设置和沙箱下运行。派活前请像检查自己输入的内容一样检查任务书。

安全问题的报告方式见 [SECURITY.md](SECURITY.md)。

## 故障排查

<details>
<summary><b>回报一直没有送到</b></summary>

目标标签页多半处于休眠或已关闭。在任意一个 Claude 标签页里查看排队中的 Agent Baton 回报（`bridge_pending_replies`）。休眠的标签页醒来后会自动收到；已经不在的标签页，可以把回报认领到当前标签页。Broker 日志位于 `~/.agent-baton/broker.log`。
</details>

<details>
<summary><b>安装脚本拒绝重启 Broker</b></summary>

还有桥接任务在运行。等任务结束，或运行 `install.ps1 -ForceRestart`；正在运行的任务随后会回报出错。
</details>

<details>
<summary><b>安装时出现 <code>failed to remove existing plugin cache entry … (os error 32)</code></b></summary>

Codex Desktop 正在使用该插件。安装脚本会就地更新已加载的副本；重启 Codex Desktop 后才会显示新的版本号。
</details>

<details>
<summary><b>新的 Claude 会话没有出现在侧边栏</b></summary>

先查 `claude_task_status`。`awaiting_confirmation` 表示请求已到中转标签，还未绑定新会话；`expired` 表示未按时绑定。后台任务可以从侧边栏导入。
</details>

<details>
<summary><b>Codex 任务跑在 Fast 档</b></summary>

只有经 Codex 中转标签开出的线程沿用 Codex Desktop 的 Fast 设置。`codex exec` 任务默认使用标准档，除非明确要求 priority。
</details>

## 已知限制

- **目前只支持 Windows**。管道协议本身可以移植，但安装脚本、WMI 启动方式和系统通知不能。
- **回报标题和部分工具提示是中文**。欢迎提交翻译。
- **Claude 可能需要本人确认**中转提议或工作区目录。
- **Antigravity 一端依赖它的本地插件、sidecar 和 agent API**，这些接口可能随 Antigravity 版本变化。

## 开发

```powershell
npm test          # 等同于 node --test tests/bridge.test.mjs
```

测试套件共 48 项，用模拟的应用客户端和临时状态目录驱动 Broker。

```text
broker/              Broker 进程，以及实现全部操作的 controller
shared/              各部分共用的代码，install.ps1 会把它复制到每个插件
claude-plugin/       Claude Code 插件：MCP server、hooks、技能
codex-plugin/        Codex 插件：MCP server、Stop hook、技能（含中转技能）
antigravity-plugin/  Antigravity 插件：适配器 sidecar、MCP server、Stop hook、技能
tests/               node:test 测试
install.ps1          安装与升级
uninstall.ps1        卸载（保留历史记录）
```

共用代码请改 `shared/` 里的版本，不要改插件目录里的副本；在应用里试用改动前先运行 `install.ps1`。

## 参与贡献

欢迎提交问题报告、想法和 Pull Request，开始前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。各版本的变化见[更新日志](CHANGELOG.md)。

## 许可证

[MIT](LICENSE) © SmileYangzy

Claude、Codex 和 Antigravity 分别是 Anthropic、OpenAI 和 Google 的产品及商标。项目图标中使用它们的标志，仅用于表明 Agent Baton 连接的是哪三个应用。Agent Baton 是独立项目，与上述公司没有关联，也未获得其认可。
