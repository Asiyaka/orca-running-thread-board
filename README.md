# orca-running-thread-board

> **English quickstart** — `orca-running-thread-board` is an Orca sidebar plugin that shows a live, hierarchical board of Orca bots, sessions, and workers (including nested workers), with agent and model labels. The board is rebuilt from Orca on every refresh, so finished tasks appear even if nobody was watching; they stay for 7 days or until you close them. It only reads local Orca data and makes no network requests. Zero npm dependencies; requires Orca >= 1.4.248 (plugin API 1). Install with `orca plugin install iamroma/orca-running-thread-board@v0.2.1` (or without the version for the latest `vX.Y.Z` tag), then approve the trusted-worker plugin. Open it from the right sidebar as「运行线程」. Licensed under MIT.

![运行线程看板预览](docs/screenshot.png)

Orca 侧栏插件「运行线程看板」：实时、分层展示本机正在运行和最近 7 天内结束的 Orca 任务，看清每个任务从哪里发起、又派生了什么。高保真原型见 `docs/prototype.html`。

> 插件 id 为 `running-thread-board`（本机安装后的插件键：`local.running-thread-board`）。Orca 保留了 `orca-` 前缀的插件 id 给官方插件，所以 manifest id 不含该前缀；仓库名保持 `orca-running-thread-board`。

## 安装

要求 Orca `>= 1.4.248`（pluginApi 1），无外部 npm 依赖、无网络请求。

```sh
orca plugin install iamroma/orca-running-thread-board@v0.2.1   # 固定到 v0.2.1 tag 对应的确切提交
orca plugin install iamroma/orca-running-thread-board          # 安装最新 vX.Y.Z tag，同样钉到确切 commit
```

插件以 `execution: "trusted-worker"` 运行独立 Node 进程，安装时会先要求审批：不带审批时命令返回 `approval_required`（exit code 3）并列出将授予的权限与指纹，按提示用 `orca plugin install iamroma/orca-running-thread-board@v0.2.1 --approve <fingerprint>` 重跑即可。

声明权限仅 `storage:own`（保存用户的关闭记录）与 `workspace:write`（只用于「查看」时打开/聚焦对象）；数据只读本机 Orca，无网络请求。安装后在 Orca 右侧栏插件里打开「运行线程」面板。

## 它显示什么

树形结构固定为四类节点：

- **Bot**（根）：只显示当前有会话或 Worker 可展示的 Bot；头像取名称首字，使用统一的靛紫类型色。
- **会话**（第二层）：Bot 的 chat 线程 / `orcaSessionId`，或直接工作区里的普通 agent 会话；行副标题显示会话的 agent 与模型，例如 `会话 · pi · easyrouter-agent/deepseek-v4.1-flash`（位置作为尾部信息保留，通用空位置会省略）。
- **Worker**（第三层，可递归）：该会话派生的 Orca orchestration Worker；Worker 再派生的子 Worker 继续嵌套；行副标题为 `Worker · <provider> · <model>`。
- **直接工作区（非 Bot）**：会话收在默认折叠的「直接工作区」下。同一 Git 项目的工作区归在项目名下，例如 `jira-bug-extension → main → 会话`。项目只有一个同名工作区时省去重复的项目层。

不包含：agent 内部子代理（例如 Claude Code Task 工具）、其他机器 / 配对服务器、远程主机。

看板内容每次刷新都从 Orca 重建，不依赖「之前看到过它在运行」：

- **未结束的任务**一直显示：agent 状态为 `working` / `blocked` / `waiting` 的会话、关联到开放 `needs_you` / `waiting` / `in_progress` 待办的会话（即使 agent 已 `done`），以及处于排队、启动、运行、等待状态的 Worker。
- **已完成的任务**从最近一次活动起保留 7 天，或直到用户点「关闭」。会话的最近活动取 `max(agent.updatedAt, chat.lastActivityAt)`，Worker 取完成时间。面板没打开、插件没运行时跑完的任务同样会出现。
- 从 0.1.1 及更早版本升级时，旧看板第一次记录任务之前就已结束的任务不显示，之后有新活动才出现；这个起点满 7 天后自动失效。全新安装直接显示完整 7 天。
- 超期的会话如果还挂着 7 天内的 Worker，会作为父节点保留。从未使用过的空会话不显示。

三类层级节点使用固定的不同类型色（深/浅主题自适应）：**Bot 靛紫**、**会话 青绿**、**Worker 玫瑰/洋红**；直接工作区伪根保持中性 slate。类型色体现在图标底色/图标墨色、Bot 头像、副标题的类型词（`Bot` / `会话` / `Worker`）、子级连接细线和很淡的行类型底色（浅色主题约 6%、深色约 12%，悬停略加深）；等你处理行以琥珀底色覆盖，等待中（外部等待）行使用更克制的蓝灰 hold 底色，已完成行只保留约 3% / 5.5% 的极淡底色并淡化文字图标。状态标签仍保持独立语义：运行中蓝、等待中蓝灰、等你处理琥珀、排队中 slate、已完成 muted + 绿点，不与类型色混淆。

副标题里的 agent / 模型（如 `pi · easyrouter-agent/deepseek-v4.1-flash`）单独用 `.agent-model` 加粗展示，类型词、位置和等待说明保持原样。行尾「查看」「关闭」按钮用语义色区分：**查看**为蓝色软填充 + 蓝边蓝字，**关闭**为红色软填充 + 红边红字（深浅主题各自取更清晰的基色，悬停/键盘聚焦时加深填充与边框）；已完成行始终显示两者，活跃行仍在悬停/聚焦时显示。

## 展示顺序

- 每一级兄弟节点（根 / Bot 下会话 / 会话下 Worker / Worker 下嵌套 Worker）都严格按任务真实创建时间（`createdAt`）**正序**：老的在上、新的在下，新任务追加在末尾。
- 排序只看创建时间，不按运行中 / 等待中 / 等你处理 / 排队中 / 已完成状态重排；状态切换、过滤或折叠都不会让已有节点跳来跳去。
- Bot / 直接工作区伪根按最早后代任务的创建时间排序（仍在 7 天内的已完成或已关闭任务也参与计算，避免跳位）；「直接工作区（非 Bot）」伪根遵循同一规则，不强制置底。创建时间缺失时，会话回退到最早的 Worker 创建时间或活动时间，并在本次运行期间保持不变。

## 状态规则

- **运行中**：working 的会话 / Worker。
- **等你处理**：
  - 会话：agent 状态 `blocked` 或 `waiting`，**或**该会话 chat 有至少 1 个 `needs_you` 开放待办。待办场景即使 agent 已 `done` 也保持活跃并显示 `等你处理 Item #218`（多项时为 `等你处理 Item #218 等 2 项`）；`chat.id` 匹配 `orcaSessionId` 的普通 Bot 会话与直接工作区会话都适用，不在 `agent list` 里的待办 chat 也会按 item 的 chat id/标题在对应 Bot 下合成等待会话。待办关闭/不再是 `needs_you` 且无其他活跃状态后，会话正常转入「已完成」。已完成或被关闭的会话/祖先，会因待办重新出现而恢复为等待。
  - Worker：`worker-show` 的 `observation.agentWait` 报告在等人回答的提示（短 TTL 缓存、不拖慢轮询），或 `projection.attention` 要求 `input`/`approval`/`guidance`，或 stage 直接报告 waiting/blocked。
  - 仅当检测到等待时显示等待备注；`agentWait: null` 表示已检查且不等待。`waiting` item 不会触发「等你处理」，而是归入下面的「等待中」。
- **等待中**（`waiting_external`）：
  - 会话自身 agent 已结束或缺失、没有任何活跃 Worker 后代、也没有 `needs_you` 待办，但该会话 chat 有至少 1 个开放 `waiting` 或 `in_progress` item（Orca 的外部等待：租约、定时重试、QA/其他 Bot 等，不是等待 owner）。`in_progress` 会话正在推进或等外部条件时也可能保持该状态（例如等共享 SIT 部署租约释放后定时重试）。
  - 保持活跃并撑着 Bot 根节点，不进入已完成；备注：`waiting` item 有 `wait.text` 时显示 `等待中 Item #222 · <wait.text>`（空白折叠、截断在约 78 字内），否则 `in_progress` 或无原因时显示 `等待中 Item #227`；多项时附 `等 N 项`。同一 chat 同时有 `waiting` 与 `in_progress` 时优先使用 `waiting` item 的 `wait.text`/原因，若无原因则取确定性的 `in_progress` item；用蓝灰 hold 样式而不是琥珀的「等你处理」。
  - 优先级：`needs_you` → 等你处理；活跃 agent / 活跃或排队 Worker / agent `blocked|waiting` 保持原状态，**不会**被降级为等待中；仅当会话本会落入已完成且还有 `waiting`/`in_progress` item 时才是等待中。同一 chat 同时有 `needs_you` 与 `waiting`/`in_progress` 时显示等你处理。
  - 不在 `agent list` 里的 waiting/needs_you chat 也会按 item 的 chat id/标题在对应 Bot 下合成等待会话；`in_progress` item 可能是旧的非会话 chat，因此仅当 chat 能映射到真实会话或已知非群聊 Bot chat 时才合成，避免为失效的群聊/不存在 chat id 生成幽灵会话。`waiting`/`in_progress` item 解决/状态改变且没有其他活跃状态后正常转入已完成；之前被关闭的会话/祖先会因 waiting/in_progress item 重新出现而复活。`planned` 等其他状态仍不纳入。
- **排队中**：Worker 处于 queued / pending / starting 等尚未真正运行的状态。
- **已完成**：
  - Worker 进入终态（succeeded / failed / stopped / cancelled 等）；
  - 会话自身 agent 已结束、没有任何开放的 `needs_you` / `waiting` / `in_progress` 待办 **且**没有任何活跃的 Worker 后代；
  - Bot / 伪根的会话全部完成。
- 每个活跃的会话 / Worker 显示从 `startedAt` 开始跳动的耗时（`mm:ss` / `h:mm:ss`）；已完成的 Worker 显示 `耗时 …`，已完成的会话只在本次插件运行期间看到过它运行时才显示耗时（Orca 不提供已结束轮次的开始时间）。
- 会话的 agent 优先取 `agent list` 的 `agent`（缺失时回退本地会话记录里的 `provider`），模型取本地会话记录的 `options.model`；两者都有时显示 `<agent> · <model>`，只有其一时只显示已知项，不会出现空分隔符或 `undefined`。

## 按钮

- **查看**：在 Orca 中聚焦真实对象。
  - Bot：`orca bot chats open <homeChatId> --bot <name> --focus`。
  - Bot 会话：打开对应 bot chat；失败时回退到工作区。
  - 直接工作区会话：先显示项目，再通过本机 IPC 的 `agentSession.reveal` 恢复会话标签页；查询匹配会话 ID 的标签页并调用 `session.tabs.activate`，同项目内也会切换到指定会话。仅连接本机命名管道 / Unix socket，不发送消息或启动 Agent。此处使用 Orca 内部协议；版本不支持或会话已删除时明确报错，不将打开项目当成定位成功。
  - Worker：优先 `terminal.focus` / `workspace.open` 宿主 API，再回退 `orca worktree activate --worktree id:<worktreeId>`；无自身目标时定位父会话，失败会以 toast 给出可读原因。
  - 活跃行悬停 / 聚焦时显示，已完成行常显；点击成功会闪烁该行。
- **Item #N 跳转**：等待备注里的 `Item #N`（「等你处理 Item #199」/「等待中 Item #199」）是可点击链接；点击后先跳转到对应会话，再通过 Orca 深链 `orca://bot/<botId>?botItem=<N>` 在右侧栏打开对应 Item 事项。Bot 侧会话同时保留「查看」按钮。
- **关闭**：Bot 根、会话、Worker 无论处于运行中 / 等你处理 / 等待中 / 排队中 / 已完成，都显示关闭按钮（活跃 / 等待行悬停或聚焦时显示，已完成行常显）；点击立即把该节点整棵子树从看板隐藏，**不影响 Orca 真实任务**；关闭记录持久化，重启后仍有效。「直接工作区（非 Bot）」伪根是容器，仍不可关闭。
  - 关闭时为子树里每个节点各记一条关闭记录：关闭时间、当时的状态，以及（仅等待类状态）等待备注的摘要。之后每次刷新都拿任务的现状与这条记录比较，不依赖是否捕捉到某次状态变化。
  - 重新出现（清除该节点及祖先路径的关闭记录；子树中其他已关闭的旧节点仍保持隐藏）：
    - 关闭时未在运行（等你处理 / 等待中 / 已完成）的会话，活动时间晚于关闭时间，例如关闭后收到新消息；即使新的一轮已经跑完也会以「已完成」出现；
    - 关闭时已完成，现在处于任意未结束状态；关闭时在等待或排队，现在在运行；
    - 关闭时在等待，等待原因或 item 变了（例如新 Item #，或等待中 ↔ 等你处理）；
    - 关闭时在运行，而 Orca 报告的本轮开始时间晚于关闭时间（被关闭前就已派出的 Worker 唤醒的不算）；
    - 已关闭的父节点下出现新任务：没有关闭记录的未结束节点，或关闭之后才创建/活动的已完成节点。
  - 不会重新出现：关闭时在运行的任务自己跑完或转入等待。第一次看到它停下时，把那一刻的状态和活动时间并入关闭记录，之后再有更晚的活动才算新活动。等待的 item 被解决而会话没有新活动，也保持隐藏。
  - 关闭记录在对应任务过了 7 天展示期后清理（从关闭时间或并入的活动时间算起）；任务仍在运行、等待或有未关闭 Item 时一直保留。数据读取不完整的那次刷新不清理。
- **过滤按钮**（头部，紧邻全部折叠按钮左侧）：漏斗图标；关闭时 `title` 为 `只看运行中、等待中与等你处理`，点击开启后只显示 `working` / `waiting`（含 blocked）/ `waiting_external` 节点并保留可见节点的祖先链、剪掉空分支，同时清除折叠状态让匹配节点直接可见，按钮高亮并显示 `aria-pressed="true"`；再次点击恢复完整树（包含未关闭的已完成节点）并恢复之前的折叠状态。过滤为空时显示「没有运行中、等待中或等你处理的任务 / 关掉过滤可查看其他节点」。过滤是面板本地状态，头部计数仍为全量统计。
- 头部还有：实时计数 `X 会话 · Y Worker 在跑 [· Z 排队] [· W 等待中]`、`N 个等你处理` 琥珀 chip（仅 >0 时显示，只统计等你处理不含等待中）、过滤按钮、全部折叠 / 展开按钮、图例（运行中 / 等待中 / 等你处理 / 排队中 / 已完成）。底部为只读与关闭语义说明。

## 数据来源（全部只读）

除「查看」和「关闭」的看板行为外，数据收集只读取本机 Orca CLI（`--environment local --json`，`spawn`/`execFile` 且 `shell:false`，清掉继承的 `ORCA_*` 会话变量，只保留 `ORCA_USER_DATA_PATH`）与本地只读会话记录 DB：

- `orca bot list --json`：Bot 名称、id、agent。
- `orca bot chats --bot <name> --all --json`：chat 标题、Home Chat、群聊、`lastActivityAt` 等。`agent list` 不含已休眠或已关闭的 chat，这些会话靠这里补齐，因此会读取全部 Bot；有活跃工作或开放 item 的 Bot 缓存约 1 分钟，其余约 5 分钟。
- `orca bot item list --bot <name> --status needs_you,waiting,in_progress --limit 100 [--cursor <c>] --json`：每个 Bot 的开放 `needs_you` / `waiting` / `in_progress` item（读取 `number` / `status` / `title` / `chat.id` / `chat.title` / `wait.text` / `wait.at` / `updatedAt`，分页安全最多 5 页/500 条）。启动时先对全部 Bot 做一次初始扫描；之后有活跃会话/Worker 或缓存中带开放 `needs_you`/`waiting`/`in_progress` item 的「热」Bot 约每 15 秒刷新，其余空闲 Bot 约每 2 分钟刷新，单 Bot 请求 single-flight；失败时记一次日志/警告并保留上次缓存，不阻塞其他数据。`planned` / closed 等其他状态不纳入。
- `orca agent list --json`：全部打开着的 agent 会话，包括已结束的。worker 的 assignee 会话（来自 `resource.endpointIncarnation` / dispatch）不会误显示为普通会话。
- `orca worktree ps --limit 1000 --json`：通过 worktree 的 `bot` / `botHome` 字段辅助映射 Bot 与工作区，并取会话当前状态的开始时间（`stateStartedAt`）。缓存约 15 秒。
- `orca orchestration worker-list --limit 100 --full [--cursor] --json`：按创建时间从新到旧分页。启动时及之后每 10 分钟翻到展示起点（7 天边界或升级起点）再往前 3 天为止；其余刷新只读最新一页（与已知记录接不上时继续翻，直到接上），并用 `--terminal-state active` 单独读仍在运行的 Worker。
- `orca orchestration dispatch-show --task <taskId> --json --full`：每个 Worker 的归属会话与派发/完成时间，`worker-list` 不提供这些。只读展示起点前 1 天之后派发的（更早的仅在仍运行或其会话近期有活动时才读）。每个 Worker 在运行时和结束后各读一次，结束后的结果不再变化，可长期缓存；单次刷新最多花约 6 秒，读不完的下次继续并在面板提示剩余数量。
- `orca orchestration task-list --run <runId> --json --brief`：任务标题，按 run 缓存；没有活跃 Worker 的 run 约 1 小时才重读。
- `orca orchestration worker-show --dispatch <id> --json --full`：有界、带缓存地检查活跃 Worker 的 `observation.agentWait`。
- 本地 Orca 会话记录数据库（只读）：`$ORCA_USER_DATA_PATH/agent-session-domain.db`（macOS 为 `~/Library/Application Support/Orca/agent-session-domain.db`）中的 `agent_session_records(session_id, record_json)`。使用 Node 26 内置 `node:sqlite` 的 `DatabaseSync(..., { readOnly: true })`，通过 SQL `json_extract` 读取 `$.provider` 与 `$.options.model`（含 `$.model` 兜底），供看板上的会话和已结束的 Worker 显示 agent/model。按 sessionId 缓存，命中 TTL 20 秒、缺失 10 秒；不会在每 2 秒轮询里反复打开或扫描数据库。找不到 DB / `node:sqlite` 不可用 / 数据库忙或锁住 / JSON 损坏时只记一次日志并降级为只显示 agent，绝不影响看板其他数据。

不会调用 `orchestration check` / `send` / `worker-start` / `worker-stop` 等任何写操作；数据收集路径只读，也从不写入 Orca 数据库。

## 权限

`orca-plugin.json` 声明：

- `storage:own`：只保存两个 key，互不影响：
  - `board.dismissed.v1`：关闭记录（以及升级时的展示起点），唯一的权威数据。读取失败时不会覆盖原值，下次刷新重试；保存失败时在内存中继续生效、在面板提示并于下次刷新重试。
  - `board.cache.workers.v1`：已结束 Worker 的归属缓存，只为省去重启后的逐个读取，上限 128 KiB，超出时舍弃最旧的。丢失、损坏或写入失败都不影响看板内容和关闭记录。
- `workspace:write`：仅用于「查看」时调用宿主 `workspace.open` / `terminal.focus`。

`execution: "trusted-worker"`：插件 worker 以当前用户账号权限运行独立 Node 进程，因此能以只读方式执行本机 Orca CLI，并只读打开本地 Orca 会话记录数据库读取会话的 provider/model（`node:sqlite` read-only 连接，只执行 `SELECT`，不写入、不修改 Orca 数据）；没有申请未使用的 `workspace:read` / `agent:read` 等。没有外部 npm 依赖、网络请求、图片或字体资源。

顶部的「已关闭」按工作区列出本机 Orca 中没有标签页、没有后台运行且确认未归档的 Codex 会话。插件通过 Orca 会话的 `providerHandleChain` 和 `accountHome` 查对应账户的 Codex 线程，通过 `threads.archived = 0` 确认未归档，两套数据库均为只读。无法确认归档状态的条目不会显示。存量会话显示最后活动时间，读取期间观察到标签页消失时显示检测时间。点击「打开」会复核当前状态，再按原 Orca 会话 ID 定位标签页。看板行上的「关闭」按钮只隐藏看板节点，普通关闭请用 Orca 标签页上的 ×。

## 已知限制与口径

- 仅本地：`--environment local`，不包含其他机器 / 配对服务器。
- 7 天的覆盖范围取决于 Orca 还能列出什么：`agent list` 和 `bot chats` 都不再返回的会话无法显示，例如已关闭标签的非 Bot 会话、Orca 内部的自动整理会话。
- 展示起点之前派发、运行超过 1 天、起点之后才结束的 Worker，如果插件从未见过它运行、Orca 也不再列出它的会话，可能不会出现。
- 已完成的会话通常没有耗时，见「状态规则」。
- 关闭一个运行中的会话后，如果它跑完、又完成了新的一轮，而这期间看板一次都没有刷新，这两次活动无法区分，会话会保持隐藏，直到再有新活动。
- Worker 标题依赖 `task-list`，失败时回退为工作区名 + dispatch 短 id 或 taskId；Worker 等待检测有约 8 秒缓存，可能略有延迟。
- 开放 `needs_you` / `waiting` / `in_progress` item 发现存在缓存延迟（热 Bot 约 15 秒、空闲 Bot 约 2 分钟；item 被回答/关闭/状态改变后同理），且只检查每个 Bot 最近 5 页（最多 500 条）；`bot item list` 失败时保留上次 item 并最多降级为缺少该等待信号。`in_progress` item 若指向不在 `agent list` 且无法对应已知 Bot chat 的旧 chat，不会合成会话。
- 群聊成员会话：普通 Bot chat 的 `chat.id` 通常等于 `orcaSessionId`；群聊 / 特殊 chat id（`bot-group-member-…`）的数据没有稳定的一一对应字段，只能尽力按 chat id、标题或 worktree 的 `bot` 字段映射。无法证明 Bot 归属的会话仍会显示在「直接工作区（非 Bot）」下而不是被丢弃。
- Bot 根节点「查看」优先用该 Bot 的 Home Chat；如果拿不到 Home Chat id 会回退到它当前会话的 chat，再不行给出提示。
- 会话的起始时间（耗时/timer）取 Orca 报告的当前状态开始时间，缺失时取本次运行首次看到它活跃的时刻或其活跃 Worker 的派发时间；Worker 起始时间取 dispatch 的派发时间。用于排序的创建时间优先取真实值：会话取本地会话 DB 的 `record_json.createdAt`；Worker 优先取 dispatch 的 `created_at`/`createdAt`，再回退 `dispatched_at` / worker-list 时间。
- 会话模型来自本地会话记录 DB：pi / claude / codex 等通常有 `options.model`；当前部分 opencode / opencode2 / antigravity 记录没有 `options.model`，此时只显示 agent（如 `opencode`）。模型支持会话中 `/model` 切换，但最多有约 20 秒缓存延迟；DB 暂时不可用时沿用本次运行中已读到的值，否则只显示 agent。
- 从 0.1.1 及更早版本升级时，旧的 `board.state.v1` 只用于迁移关闭记录，不改写也不删除，可以回滚；回滚期间新关闭的任务在再次升级时会补充迁移。旧版因容量上限已经淘汰掉的关闭记录无法恢复，对应的已完成任务若仍在 7 天内会重新出现。

## 开发

```sh
orca plugin types .      # 生成 .orca/types（已 gitignore）
orca plugin validate .   # 校验 manifest 与页面入口
orca plugin test .       # 运行 src/*.test.ts（纯 Node，无真实 Orca 依赖）
orca plugin check .      # 只覆盖 components 面板 / custom editor；HTML 面板不在此检查范围内
orca plugin dev watch .  # 加载到本机 Orca 开发调试（会请求审批）
```

无构建步骤：Orca 加载时直接转译 `src/*.ts`；面板是零依赖的 `panel/index.html` + `styles.css` + `app.js`，通过 `window.orca.plugin.request('board.get' | 'board.view' | 'board.dismiss', input)` 与 worker 通信，仅在 `document.visibilityState === 'visible'` 时约每 2 秒轮询，隐藏即停、恢复可见立即刷新。`npx tsc -p .` 为可选类型检查（本仓库不附带 `node_modules` / TypeScript 依赖）。
