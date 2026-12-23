# orca-running-thread-board

> **English quickstart** — `orca-running-thread-board` is an Orca sidebar plugin that shows a live, hierarchical board of running Orca bots, sessions, and workers (including nested workers), with agent and model labels. It only reads local Orca data and makes no network requests. Zero npm dependencies; requires Orca >= 1.4.248 (plugin API 1). Install with `orca plugin install iamroma/orca-running-thread-board@v0.1.0` (or without the version for the latest `vX.Y.Z` tag), then approve the trusted-worker plugin. Open it from the right sidebar as「运行线程」. Licensed under MIT.

![运行线程看板预览](docs/screenshot.png)

Orca 侧栏插件「运行线程看板」：实时、分层展示本机正在运行的 Orca 任务，看清每个任务从哪里发起、又派生了什么。高保真原型见 `docs/prototype.html`。

> 插件 id 为 `running-thread-board`（本机安装后的插件键：`local.running-thread-board`）。Orca 保留了 `orca-` 前缀的插件 id 给官方插件，所以 manifest id 不含该前缀；仓库名保持 `orca-running-thread-board`。

## 安装

要求 Orca `>= 1.4.248`（pluginApi 1），无外部 npm 依赖、无网络请求。

```sh
orca plugin install iamroma/orca-running-thread-board@v0.1.0   # 固定到 v0.1.0 tag 对应的确切提交
orca plugin install iamroma/orca-running-thread-board          # 安装最新 vX.Y.Z tag，同样钉到确切 commit
```

插件以 `execution: "trusted-worker"` 运行独立 Node 进程，安装时会先要求审批：不带审批时命令返回 `approval_required`（exit code 3）并列出将授予的权限与指纹，按提示用 `orca plugin install iamroma/orca-running-thread-board@v0.1.0 --approve <fingerprint>` 重跑即可。

声明权限仅 `storage:own`（保存看板自身状态）与 `workspace:write`（只用于「查看」时打开/聚焦对象）；数据只读本机 Orca，无网络请求。安装后在 Orca 右侧栏插件里打开「运行线程」面板。

## 它显示什么

树形结构固定为四类节点：

- **Bot**（根）：只显示当前有被跟踪会话或 Worker 的 Bot；头像取名称首字，使用统一的靛紫类型色。
- **会话**（第二层）：Bot 的 chat 线程 / `orcaSessionId`，或直接工作区里的普通 agent 会话；行副标题显示会话的 agent 与模型，例如 `会话 · pi · easyrouter-agent/deepseek-v4.1-flash`（位置作为尾部信息保留，通用空位置会省略）。
- **Worker**（第三层，可递归）：该会话派生的 Orca orchestration Worker；Worker 再派生的子 Worker 继续嵌套；行副标题为 `Worker · <provider> · <model>`。
- **直接工作区（非 Bot）**：不属于任何可证明 Bot 的会话收在一个默认折叠的伪根 `pseudo:workspaces` 下。

不包含：agent 内部子代理（例如 Claude Code Task 工具）、其他机器 / 配对服务器、远程主机。

只跟踪**活跃节点**：agent 状态为 `working` / `blocked` / `waiting` 的会话、关联到开放 `needs_you` / `waiting` / `in_progress` 待办的会话（即使 agent 已 `done`），以及处于排队、启动、运行、等待状态的 Worker。空会话不显示。任务结束后不会消失，而是留在板上变为「已完成」，直到用户点「关闭」。

三类层级节点使用固定的不同类型色（深/浅主题自适应）：**Bot 靛紫**、**会话 青绿**、**Worker 玫瑰/洋红**；直接工作区伪根保持中性 slate。类型色体现在图标底色/图标墨色、Bot 头像、副标题的类型词（`Bot` / `会话` / `Worker`）、子级连接细线和很淡的行类型底色（浅色主题约 6%、深色约 12%，悬停略加深）；等你处理行以琥珀底色覆盖，等待中（外部等待）行使用更克制的蓝灰 hold 底色，已完成行只保留约 3% / 5.5% 的极淡底色并淡化文字图标。状态标签仍保持独立语义：运行中蓝、等待中蓝灰、等你处理琥珀、排队中 slate、已完成 muted + 绿点，不与类型色混淆。

副标题里的 agent / 模型（如 `pi · easyrouter-agent/deepseek-v4.1-flash`）单独用 `.agent-model` 加粗展示，类型词、位置和等待说明保持原样。行尾「查看」「关闭」按钮用语义色区分：**查看**为蓝色软填充 + 蓝边蓝字，**关闭**为红色软填充 + 红边红字（深浅主题各自取更清晰的基色，悬停/键盘聚焦时加深填充与边框）；已完成行始终显示两者，活跃行仍在悬停/聚焦时显示。

首次运行**不回填历史**：只把当时仍活跃的节点放进看板；已完成节点只来自运行期间观察到的活跃节点（或之前持久化下来的记录）。

## 展示顺序

- 每一级兄弟节点（根 / Bot 下会话 / 会话下 Worker / Worker 下嵌套 Worker）都严格按任务真实创建时间（`createdAt`）**正序**：老的在上、新的在下，新任务追加在末尾。
- 排序只看创建时间，不按运行中 / 等待中 / 等你处理 / 排队中 / 已完成状态重排；状态切换、过滤或折叠都不会让已有节点跳来跳去。
- Bot / 直接工作区伪根按最早后代任务的创建时间排序（已完成或已关闭任务保留根节点锚点，避免跳位）；「直接工作区（非 Bot）」伪根遵循同一规则，不强制置底。创建时间缺失时稳定回退到 `startedAt` / `firstSeenAt`。

## 状态规则

- **运行中**：working 的会话 / Worker。
- **等你处理**：
  - 会话：agent 状态 `blocked` 或 `waiting`，**或**该会话 chat 有至少 1 个 `needs_you` 开放待办。待办场景即使 agent 已 `done` 也保持活跃并显示 `等你处理 Item #218`（多项时为 `等你处理 Item #218 等 2 项`）；`chat.id` 匹配 `orcaSessionId` 的普通 Bot 会话与直接工作区会话都适用，不在 `agent list` 里的待办 chat 也会按 item 的 chat id/标题在对应 Bot 下合成等待会话。待办关闭/不再是 `needs_you` 且无其他活跃状态后，会话正常转入「已完成」。之前已持久化为 done 或被关闭的会话/祖先，会因待办重新出现而复活为等待。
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
- 每个活跃的会话 / Worker 显示从 `startedAt` 开始跳动的耗时（`mm:ss` / `h:mm:ss`）；已完成节点显示 `耗时 …`。
- 会话的 agent 优先取 `agent list` 的 `agent`（缺失时回退本地会话记录里的 `provider`），模型取本地会话记录的 `options.model`；两者都有时显示 `<agent> · <model>`，只有其一时只显示已知项，不会出现空分隔符或 `undefined`。

## 按钮

- **查看**：在 Orca 中聚焦真实对象。
  - Bot：`orca bot chats open <homeChatId> --bot <name> --focus`。
  - Bot 会话：打开对应 bot chat；失败时回退到工作区。
  - Worker / 直接工作区会话：优先 `terminal.focus` / `workspace.open` 宿主 API，再回退 `orca worktree activate --worktree id:<worktreeId>`；失败会以 toast 给出可读原因，不会崩溃。
  - 活跃行悬停 / 聚焦时显示，已完成行常显；点击成功会闪烁该行。
- **Item #N 跳转**：等待备注里的 `Item #N`（「等你处理 Item #199」/「等待中 Item #199」）是可点击链接；点击后先跳转到对应会话，再通过 Orca 深链 `orca://bot/<botId>?botItem=<N>` 在右侧栏打开对应 Item 事项。Bot 侧会话同时保留「查看」按钮。
- **关闭**：Bot 根、会话、Worker 无论处于运行中 / 等你处理 / 等待中 / 排队中 / 已完成，都显示关闭按钮（活跃 / 等待行悬停或聚焦时显示，已完成行常显）；点击立即把该节点整棵子树从看板隐藏，**不影响 Orca 真实任务**；隐藏状态持久化。「直接工作区（非 Bot）」伪根是容器，仍不可关闭。
  - 隐藏节点仍保留在内部状态并随数据刷新更新状态 / 等待原因 / 创建时间 / 活动时间，只是不出现在快照里；重复相同的活跃刷新不会弹回。对已跟踪且被隐藏（或祖先被关闭）的会话，即使当前 `agent list` 里已是 `done` 或缺失，收集器仍只为这些 id 附带轻量 done-only 活动元数据（`activityAt = max(agent.updatedAt, chat.lastActivityAt)`，缺失 agent 时尽力回退已加载 chat 的 `lastActivityAt`），用于更新已有隐藏节点的活动时间 / agent / 模型等元数据；这类 done 观测不会被当成运行中、不会新建节点，也不会回填从未跟踪过的历史会话。
  - 关闭时会把当前状态与活动时间写入 dismissal baseline（`{ at, status, activityAt }`），整棵隐藏子树各自保留基线；会话活动时间 `activityAt = max(agent.updatedAt, chat.lastActivityAt)`。
  - 重新出现（清除该节点及祖先路径的隐藏记录，重新按创建时间正序展示；子树中各自有隐藏墓碑的旧节点仍保持隐藏）：
    - 已完成 → 任意活跃状态（运行中 / 等你处理 / 等待中 / 排队中）；
    - 隐藏节点恢复运行：等你处理 / 等待中 / 排队中 → 运行中；
    - 隐藏的等你处理 / 等待中节点出现新的等待原因或 item（备注变化，例如新 Item # 或 waiting_external ↔ needs_you）；
    - 关闭时处于非运行状态（等你处理 / 等待中 / 已完成）的会话，观察到新的 `activityAt` 严格晚于关闭时基线（例如关闭后收到新消息/agent 新回复）；即使重新对话后任务已经结束、没有任何轮询抓到 `working`，后续 done-only 观测携带更晚 `activityAt` 也会让它以「已完成」复活；隐藏等待会话在 Bot 根被关闭时也会带回整条祖先路径；
    - 被隐藏的父节点子树里新出现活跃任务节点（新 session id 或新 Worker dispatch id）。
  - 不应弹回：仍是相同状态/相同等待备注/相同活动的重复刷新；关闭时正在运行的任务即使 `updatedAt` 持续前进也不弹回，运行中 → 已完成、运行中 → 等你处理 / 等待中保持隐藏（完成/转等待时会把基线状态和活动时间更新到该停止点，包括 done-only 完成观测本身不会复活；之后的新活动或后续真正新的一轮才可复活）；等你处理 / 等待中 / 排队中 → 已完成。
  - 隐藏状态跨 worker 重启有效（保留隐藏节点的上一条状态用于判断转换；兼容旧版仅时间戳的 `dismissed` 记录：按当前节点状态推断 baseline 状态、把 dismissed 时间戳作为 baseline 活动时间，因此旧关闭的等待/等待中会话若之后有新活动会立即复活，而旧关闭的运行中/已完成节点不会被误判）；空快照不显示空 Bot / 伪根；隐藏墓碑 30 天后连同隐藏节点清理；已完成节点有数量上限。状态以紧凑格式持久化（省略默认/null/false 字段与可推导 id），并强制 UTF-8 字节预算 ≤ 200,000 字节（Orca 存储值上限 262,144 的安全余量）；超限时按完成时间从旧到新淘汰已完成会话子树/Worker 与陈旧墓碑，绝不淘汰活跃 / 等你处理 / 等待中 / 排队中节点及其祖先和隐藏记录，恢复/重启后内存与持久化一致。
- **过滤按钮**（头部，紧邻全部折叠按钮左侧）：漏斗图标；关闭时 `title` 为 `只看运行中、等待中与等你处理`，点击开启后只显示 `working` / `waiting`（含 blocked）/ `waiting_external` 节点并保留可见节点的祖先链、剪掉空分支，同时清除折叠状态让匹配节点直接可见，按钮高亮并显示 `aria-pressed="true"`；再次点击恢复完整树（包含未关闭的已完成节点）并恢复之前的折叠状态。过滤为空时显示「没有运行中、等待中或等你处理的任务 / 关掉过滤可查看其他节点」。过滤是面板本地状态，头部计数仍为全量统计。
- 头部还有：实时计数 `X 会话 · Y Worker 在跑 [· Z 排队] [· W 等待中]`、`N 个等你处理` 琥珀 chip（仅 >0 时显示，只统计等你处理不含等待中）、过滤按钮、全部折叠 / 展开按钮、图例（运行中 / 等待中 / 等你处理 / 排队中 / 已完成）。底部为只读与关闭语义说明。

## 数据来源（全部只读）

除「查看」和「关闭」的看板行为外，数据收集只读取本机 Orca CLI（`--environment local --json`，`spawn`/`execFile` 且 `shell:false`，清掉继承的 `ORCA_*` 会话变量，只保留 `ORCA_USER_DATA_PATH`）与本地只读会话记录 DB：

- `orca bot list --json`：Bot 名称、id、agent。
- `orca bot chats --bot <name> --all --json`：chat 标题、Home Chat、群聊、`lastActivityAt` 等（只为有活跃工作或带开放 `needs_you`/`waiting` item 的 Bot 按需拉取并缓存）。
- `orca bot item list --bot <name> --status needs_you,waiting,in_progress --limit 100 [--cursor <c>] --json`：每个 Bot 的开放 `needs_you` / `waiting` / `in_progress` item（读取 `number` / `status` / `title` / `chat.id` / `chat.title` / `wait.text` / `wait.at` / `updatedAt`，分页安全最多 5 页/500 条）。启动时先对全部 Bot 做一次初始扫描；之后有活跃会话/Worker 或缓存中带开放 `needs_you`/`waiting`/`in_progress` item 的「热」Bot 约每 15 秒刷新，其余空闲 Bot 约每 2 分钟刷新，单 Bot 请求 single-flight；失败时记一次日志/警告并保留上次缓存，不阻塞其他数据。`planned` / closed 等其他状态不纳入。
- `orca agent list --json`：活跃 agent 会话（含 `updatedAt` 用于计算会话 `activityAt = max(agent.updatedAt, chat.lastActivityAt)`）；对已跟踪且被隐藏/祖先被关闭的会话 id，另收集其 done/缺失 agent 的轻量活动元数据并只更新已有隐藏节点；从不跟踪的 done 会话不会进入看板。worker 的 assignee 会话（来自 `resource.endpointIncarnation` / dispatch）不会误显示为普通会话。
- `orca worktree ps --limit 300 --json`：通过 worktree 的 `bot` / `botHome` 字段辅助映射 Bot 与工作区。
- `orca orchestration worker-list --limit 100 --full [--cursor] --json`：分页最多检查最近 400 个 Worker，只保留活跃 Worker。
- `orca orchestration dispatch-show --task <taskId> --json --full`：只为新出现的活跃 Worker 取一次，并随节点持久化；得到 `creator_orca_session_id` / `creator_dispatch_id` / `assignee_orca_session_id` / 派发时间。
- `orca orchestration task-list --run <runId> --json --brief`：按 run 缓存任务标题。
- `orca orchestration worker-show --dispatch <id> --json --full`：有界、带缓存地检查活跃 Worker 的 `observation.agentWait`。
- 本地 Orca 会话记录数据库（只读）：`$ORCA_USER_DATA_PATH/agent-session-domain.db`（macOS 为 `~/Library/Application Support/Orca/agent-session-domain.db`）中的 `agent_session_records(session_id, record_json)`。使用 Node 26 内置 `node:sqlite` 的 `DatabaseSync(..., { readOnly: true })`，通过 SQL `json_extract` 读取 `$.provider` 与 `$.options.model`（含 `$.model` 兜底），供活跃会话和由 Worker 反推出来的父会话显示 agent/model。按 sessionId 缓存，命中 TTL 20 秒、缺失 10 秒；不会在每 2 秒轮询里反复打开或扫描数据库。找不到 DB / `node:sqlite` 不可用 / 数据库忙或锁住 / JSON 损坏时只记一次日志并降级为只显示 agent，绝不影响看板其他数据。

不会调用 `orchestration check` / `send` / `worker-start` / `worker-stop` 等任何写操作；数据收集路径只读，也从不写入 Orca 数据库。

## 权限

`orca-plugin.json` 声明：

- `storage:own`：保存自己看板的状态（跟踪节点、耗时、隐藏墓碑）；写入紧凑格式且单值不超过 200,000 UTF-8 字节。读写失败会记日志并退回内存状态；失败或加载到旧版/超限冗余状态时，下一次成功刷新会自动重试紧凑保存，不会因 `reconcile` 无变化而跳过错峰修复。
- `workspace:write`：仅用于「查看」时调用宿主 `workspace.open` / `terminal.focus`。

`execution: "trusted-worker"`：插件 worker 以当前用户账号权限运行独立 Node 进程，因此能以只读方式执行本机 Orca CLI，并只读打开本地 Orca 会话记录数据库读取会话的 provider/model（`node:sqlite` read-only 连接，只执行 `SELECT`，不写入、不修改 Orca 数据）；没有申请未使用的 `workspace:read` / `agent:read` 等。没有外部 npm 依赖、网络请求、图片或字体资源。

## 已知限制与口径

- 仅本地：`--environment local`，不包含其他机器 / 配对服务器。
- 首次运行不回填历史；已有 Worker 若在插件启动前就结束，不会出现。
- Worker 标题依赖 `task-list`，失败时回退为工作区名 + dispatch 短 id 或 taskId；Worker 等待检测有约 8 秒缓存，可能略有延迟。
- 开放 `needs_you` / `waiting` / `in_progress` item 发现存在缓存延迟（热 Bot 约 15 秒、空闲 Bot 约 2 分钟；item 被回答/关闭/状态改变后同理），且只检查每个 Bot 最近 5 页（最多 500 条）；`bot item list` 失败时保留上次 item 并最多降级为缺少该等待信号。`in_progress` item 若指向不在 `agent list` 且无法对应已知 Bot chat 的旧 chat，不会合成会话。
- 群聊成员会话：普通 Bot chat 的 `chat.id` 通常等于 `orcaSessionId`；群聊 / 特殊 chat id（`bot-group-member-…`）的数据没有稳定的一一对应字段，只能尽力按 chat id、标题或 worktree 的 `bot` 字段映射。无法证明 Bot 归属的会话仍会显示在「直接工作区（非 Bot）」下而不是被丢弃。
- Bot 根节点「查看」优先用该 Bot 的 Home Chat；如果拿不到 Home Chat id 会回退到它当前会话的 chat，再不行给出提示。
- 看板只检查最近的 400 个 Worker（按 CLI 最新优先），非常老但仍活跃的 Worker 可能被截断；已完成节点最多保留 200 个（总存储节点上限 500），超过时淘汰最旧的已完成子树。持久化状态另受 200,000 UTF-8 字节预算约束（Orca 单值上限 262,144 字节）：先用紧凑编码（省略默认/null/false 字段与可从节点 id 推导的字段），仍超限时确定性淘汰最旧已完成子树/Worker、清理过期/孤立墓碑并重算根排序锚点；绝不因预算淘汰活跃/等待/排队节点及其祖先/隐藏墓碑。极端情况下只剩活跃节点仍超限时，会精简展示元数据并保留活跃节点保存，同时记一次警告。旧版冗长 `board.state.v1` 仍可兼容加载，并在下次刷新自动紧凑落盘。
- 会话的起始时间（耗时/timer）取插件首次观察到的活跃时刻（Worker 回退创建的会话取 Worker 派发时间）；Worker 起始时间取 dispatch 的派发时间。用于排序的创建时间优先取真实值：会话取本地会话 DB 的 `record_json.createdAt`（历史已完成会话也会按 tracked session id 回填，旧持久化状态没有 `createdAt` 时也能加载并回退）；Worker 优先取 dispatch 的 `created_at`/`createdAt`，再回退 `dispatched_at` / 已持久化 `startedAt` / worker-list 时间。
- 会话模型来自本地会话记录 DB：pi / claude / codex 等通常有 `options.model`；当前部分 opencode / opencode2 / antigravity 记录没有 `options.model`，此时只显示 agent（如 `opencode`）。模型支持会话中 `/model` 切换，但最多有约 20 秒缓存延迟；DB 暂时不可用时若此前已持久化过同一 provider 的模型会保留旧值，否则只显示 agent。
- 存储里的隐藏墓碑 30 天后清理，并同时删除对应的隐藏节点；旧版 `dismissed` 时间戳格式可直接加载。隐藏节点会在内部继续更新，以便判断重新运行/新活动时复活。旧版冗长持久化状态可直接加载，并在下一次成功刷新时自动写回紧凑格式；若之前保存失败，也会在下次刷新（即使看板状态未变化）重试保存。

## 开发

```sh
orca plugin types .      # 生成 .orca/types（已 gitignore）
orca plugin validate .   # 校验 manifest 与页面入口
orca plugin test .       # 运行 src/*.test.ts（纯 Node，无真实 Orca 依赖）
orca plugin check .      # 只覆盖 components 面板 / custom editor；HTML 面板不在此检查范围内
orca plugin dev watch .  # 加载到本机 Orca 开发调试（会请求审批）
```

无构建步骤：Orca 加载时直接转译 `src/*.ts`；面板是零依赖的 `panel/index.html` + `styles.css` + `app.js`，通过 `window.orca.plugin.request('board.get' | 'board.view' | 'board.dismiss', input)` 与 worker 通信，仅在 `document.visibilityState === 'visible'` 时约每 2 秒轮询，隐藏即停、恢复可见立即刷新。`npx tsc -p .` 为可选类型检查（本仓库不附带 `node_modules` / TypeScript 依赖）。
