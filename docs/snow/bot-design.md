# Snow Code bot 设计

> [!NOTE]
> **历史设计归档（已落地实现）：** 本文为 Snow Code 个人 Bot 系统的初始设计方案。核心能力（`apps/server/src/bots/`、身份注入、记忆与自动整理、多端 Web/Mobile Inspector、群聊、Telegram 渠道、定时任务与跨机迁移等）均已合入 `main` 并持续演进；具体接口与行为请以源码及契约（`packages/contracts`、`apps/server/src/bots/`）为准。

历史状态：设计已定，尚未实现（撰文时）。

## 目标

用户自己创建并命名的个人 bot，有人格、记忆和自己的工具，能主动按事件工作：

- 可以有多个 bot，名字和头像由用户定，可以改。
- 先在 App 里使用：侧边栏直接和 bot 聊天，任意线程可以选一个 bot 来工作。之后接聊天渠道。
- 身份不绑定 harness 和模型。线程选了某个 bot 以后，用户可以随时在线程里切换模型和 harness，人格和记忆跟着线程走。每个 bot 另有一条默认模型链。
- 事件驱动：cron、webhook、GitHub/GitLab 事件到来时，bot 自己醒来处理。
- 对标对象：[Cindy](https://github.com/makecindy/cindy) 的伙伴和 Grok Bot。两者都有的 bot 能力，这里都要有，取舍写在各节。

## 核心模型：身份属于线程，harness 只是线程的属性

伙伴资料存在应用自己的数据里，和会话绑定；所有 harness 共用一个拼装函数，各家 adapter 只负责选择注入位置。这一点和 Cindy 相同（`apps/desktop/src/main/maker-ipc/botSystemPrompt.ts`）。不同点是绑定方式：Cindy 用数据库表 `bot_session_links`，我们用线程标签，不加迁移。

- 身份：每个 bot 有稳定的内部 id 和可改的显示名、头像。改名不影响绑定。
- 存储：服务端数据目录 `bots/<id>/` 下存资料文件、人格、长期规矩、记忆和技能。不进主数据库，不加迁移。
- 工作目录：每个 bot 有自己的 `bots/<id>/workspace/`，主线程在这里工作。T3 线程如何挂在这个目录上（项目，或者线程自己的工作目录）要在实现前验证；做不到时，主线程放在用户指定的一个现有项目里。不注册"隐藏项目"：`Project` 没有隐藏字段，加字段要迁移。
- 绑定：线程标签 `bot:<id>` 表示该线程以这个 bot 的身份运行（一个线程最多一个 `bot:` 标签）。服务端提供原子操作"把线程的 bot 设为 X 或无"，不用两次 `thread.tag.set` 拼。由 bot 派发出去的独立项目线程则只打 `bot-dispatched:<id>` 追踪归属，不携带 `bot:` 身份。
- 切换 harness：换 provider 时线程 id 不变（provider handoff 以同一线程为源和目标），标签也不变，新会话按标签拿到同一段身份文本。

### 默认模型链

bot 资料里有一条有序的"provider + 模型"列表，在设置页编辑。

- bot 的新线程（主线程、定时任务新开的线程、bot 派出的子任务）按这条链选模型：第一个不可用就用下一个，并在线程里说明换成了哪个。
- 线程里手动切换照旧，手动选择优先于默认链。
- 没有配置时用全局默认。

### 身份文本

服务端新增 `apps/server/src/bots/`，用一个拼装函数生成一段身份文本：人格、长期规矩、记忆索引、检索规则。

- 身份文本只在用户改资料或记忆时变化。近期线程标题、事件内容这类常变的东西不放进去，改由 `appContext` 或 `recall` 提供。原因：Claude 的查询复用键一变就要换进程，有后台任务时下一轮会被直接拒绝（`ClaudeAdapterV2.ts` 的 `ClaudeBackgroundWorkBlocksQueryReplacementError`）。
- 资料改动在下一轮生效。

### 注入

身份文本走每轮输入：`ProviderAdapterV2TurnInput` 加可选字段 `botIdentity`，在 `RunExecutionService.ts` 组装每轮输入的地方填写（`appContext` 也在那里填）。每个 adapter 在放 T3 自己指令的地方多放这一段：

- Claude：`systemPrompt.append`；身份文本的哈希进查询复用键。
- Codex：`additionalContext`。单条超过 4000 字节会被静默截断（`CodexDeveloperInstructions.ts`），所以按上限拆成多条。
- ACP 系（含 Devin、Antigravity、Kiro、fx）：`t3AcpPromptWithInstructions` 的指令块，身份文本加入状态比较，变化时重发。以 `/` 开头的消息不注入，下一条普通消息补上。
- OpenCode：v2 用 `session.instructions.entry.put`，v1 用 `system` 字段。
- Cursor：跟运行时说明（`<runtime_info>`）放在一起，不经过 `t3OrchestrationPrompt`，所以 T3 MCP 被屏蔽时照样送达。
- Pi：扩展命令 `t3-bot-identity <base64>` 设值，`before_agent_start` 钩子注册在 MCP 早退之前，没有 T3 MCP 也生效。新会话、fork、切换会重跑扩展、丢掉这个值，所以 adapter 每轮都发；解绑时发一次空命令；continuation 不发。
- Muse：协议没有系统提示字段。身份拼进每轮 `turn/start` 的隐藏首段（和运行时说明同一段），模型看到的是 user 角色文本。设置页要标明这一点。
- 插话（steer）不重发身份：各家都把插话并进已经带着身份的那一轮。

### 标签继承与派发归属

- 本地委派的子线程和 fork 复制父线程对象，自动保留来源标签（`packages/provider-core/src/server/subagentProjection.ts`、`apps/server/src/orchestration-v2/ThreadForkService.ts`）。
- `thread.create` 加可选 `tags`（线程存在 `payload_json` 里，不需要迁移）。bot 主线程、请教线程、群聊成员线程以及归属该 bot 的定时任务新开线程打上 `bot:<id>`，继续以该 bot 的身份运行。
- 由 bot（或其派发线程）经 `t3_thread_launch`、`create_threads` 开出的独立项目线程改打 `bot-dispatched:<id>`，不再继承 `bot:<id>`：这类线程是纯粹的项目工作线程，不注入 bot 人格/长期规矩/记忆索引，不套用 bot 工具/技能白名单和 bot 专属 MCP 工具，前端会话内也不显示 bot 头像、座位和标牌。
- `bot-dispatched:<id>` 仍保留完整的归属闭环：服务端兜底回报（`BotReportReactor`）、侧栏活跃态、`recall`、7 天闲置归档（`BotTidy`）、私密 bot 隔离与运行模式上限，以及删除 bot 时的标签清理都同时识别 `bot-dispatched:<id>` 和历史 `bot:<id>` 派发线程。
- 项目里的线程完全平等：无论用户手动新建还是 bot 派出的，都是普通项目线程，界面不加来源标、不留派发抽屉（已移除 `BotThreadsPanel` / `BotAwaitingRepliesBanner` / `ThreadBotBadge`）。
- 历史兼容与自检清理：`BotService.maintain` 在启动和每日维护时做幂等自检，把历史上由 bot 主线程经 `t3_thread_launch` 创建、仍挂着 `bot:<id>` 的普通项目线程（严格排除主线程、群聊线程、定时任务线程、`bot_consult` 请教线程和子代理线程）通过正常命令迁移为 `bot-dispatched:<id>`；`BotStore` 读取老 `bot.json` 时宽容忽略并原子剥离废弃的 `workStyle` 字段。
- 远程委派和跨机 handoff 不继承：bot 存储只在本机。
- 子任务和新开线程的运行模式不超过调用方。

### 为什么不用 MCP server 承载身份

- MCP 是工具通道，人格属于系统提示。
- 各 harness 是否读取 MCP server 的 `instructions`、放在什么位置，都不受我们控制。
- 每个会话要多维护一个进程。

### 为什么身份不放 appContext

`appContext` 按轮注入，Claude、Codex 和 ACP 系读取，Cursor、OpenCode、Pi 不读。身份必须覆盖所有 harness，所以走单独的字段。常变的上下文（近期线程、事件）可以放 `appContext`。

## App 内入口

- 侧边栏：列出用户的 bot（名字、头像），点开就是它的主线程；主线程顶栏只显示头像+名字和右侧 Inspector 按钮。
- 聊天内 **Bot Inspector**：编辑单个 bot 的身份、人设、长期规矩、默认模型链、记忆（含身份文本与 `MEMORY.md` 索引大小估算及自动整理记忆开关/触发）、技能与工具权限、用户自建定时任务、渠道状态。
- 设置页 Bots：只保留全局与列表级管理（新建、删除、跳转打开 Inspector、Telegram 渠道 token、Bot 群聊、导入），不重复放完整编辑表单。
- 桌面、网页、手机三端都要有入口，共用 `packages/client-runtime`，文案进 i18n。

### 头像

- 三种头像：emoji（默认）、用户上传的图片、角色（造型 + 颜色）。
- 图片由服务端认领到 bot 自己的目录，按文件头检查格式（PNG、JPEG、WebP、GIF，最大 2 MiB）。客户端通过签名的 `bot-avatar` 资源地址读取；每次请求都会重新核对这张图是否仍是 bot 的当前头像。换头像或删除 bot 时，旧文件随之删除。
- 角色由插槽模块 `@t3tools/bot-character` 绘制。网页端由 vite 插件解析这个模块，手机端由 Metro resolver 解析：存在 `private/character` 时用其中的私有渲染器，否则用返回 null 的 stub。私有渲染器不进公开仓库，所以 worktree 和公开构建里的角色头像显示为颜色底上的首字母。测试一律走 stub，测试结果不随本机是否存在 `private/` 而变化。
- 活动状态来自线程：`packages/client-runtime` 的 `botActivity` 按线程状态和正在运行的工具推出状态；开始工作时播一下“到达”，结束时显示 1.6 秒的“完成”勾。
- 尺寸规则：28px 以下的角色保持静止，和图片、emoji 一样只用角标表示状态（侧栏、标题、输入框）。角色只在 bot 线程的大头像（网页默认 56px、手机 40px）和设置页的预览里做动作。这样侧栏里同时工作的多个 bot 不会一起持续重绘。
- 网页端和手机端的 bot 线程里，bot 一直在场：平时站在输入框左上沿；“Working for …”那一行在屏幕上时，它飞进那一行，行滚出屏幕或回合结束时飞回输入框。飞行画在输入框那一层，因为时间线在输入框底下，从时间线里起飞会被遮住。两个端共用 `packages/client-runtime` 的座位状态机（composer → flying → row），网页端在 `ThreadBotSeats.tsx` 里接入，手机端在同名移动端组件里接入。
- 两个座位的大小由本机设置 `threadBotSize` 决定（设置 → 外观，以及 Bot Inspector 身份页头像区，32–80；网页默认 56px，手机默认 40pt）。下限 32px 让角色一直在动。48px 以下，引擎空闲时只播一种动作，48px 及以上会轮换几种；其他状态在各尺寸下都一样。思考时出现的三个点，是「思考」状态自带的变形，任何尺寸都会出现。输入框座位的高度按脚的位置算（尺寸的 46/56），所以 bot 的身体总是站在输入框上沿。这个设置只存在本机，不同步：手机和电脑屏幕不同，各自调。

## 主线程

- 每个 bot 有一条主线程，在自己的工作目录里，运行模式 `auto`。Pi、Muse、Kiro 不支持 `auto`，会被降为 `approval-required`，设置页要提示。
- 不定期轮换，依靠原生的上下文压缩；需要清空时用 `t3_thread_send` 的 `freshContext`。
- 统一工作模式（已移除 `workStyle` 三选一）：主线程只负责聊天、规划、查记忆（`memory_*`）和 `recall`；无论做什么实际工作（读写文件、跑命令、查代码、调研、改仓库、构建测试等），一律用 `t3_thread_launch` 单独开线程去做，只有用户明确要求「就在这里做」时才例外。规则写成文字放进主线程的 `<work_style>` 块，宿主代码不替 bot 路由。
- `t3_thread_launch` 回执附带实际落点信息（`projectName`、`cwd`、`worktreePath`、`branch`），方便主线程准确告知用户新线程落在哪个目录和分支。
- 这段规则只放进主线程的身份文本。bot 经 `t3_thread_launch` / `create_threads` 开出的独立项目线程只带 `bot-dispatched:<id>`，不注入 bot 身份，直接按普通项目线程干活；其他带 `bot:<id>` 的非主线程同样拿不到这段规则，不会一层层往下开线程。
- 同一个 PR、issue 或任务，先找原来的线程续上。交代末尾要求线程在做完、卡住、失败或需要用户决定时，用 `t3_thread_send` 的 `mode: "queue"` 把结论、改动、验证方式和剩下的事发回主线程。排队回报在自己的一轮里处理，不插进用户正在和 bot 说话的那一轮。
- `t3_thread_launch` 开的线程不会自动叫醒发起方，所以回报要求写在交代里。服务端再做一层兜底：由主线程的消息启动的一轮在做完、失败、被打断或取消结束时，如果这个线程在这一轮里没有给主线程发过消息，服务端把线程链接、结束状态和最后一条 assistant 回复（截断后）排进主线程。这个消息标明是系统报告，不是用户在说话；模型主动回报和服务端兜底不会重复。`delegate_task` 的子任务完成时，T3 会叫醒主线程。
- 主线程开出的线程不能无限堆积：同一时刻已有 4 个它开头的线程在跑时，`t3_thread_launch` 和 `create_threads` 都会失败，提示它等一个回报，或用 `t3_thread_send` 续上已有线程。数量按线程的第一条消息是否来自主线程认定，只限制 bot 的主线程。
- 长任务开始前先回一句"收到，开始做"，再派发。

## 工具和技能

- 每个 bot 的技能、MCP、工具集各有一个模式：继承全局，或只开白名单（参考 Cindy 的 `skillMode`、`mcpMode`、`toolsetMode`）。落到 T3 线程已有的 `toolOverrides` 上。
- 技能存在 `bots/<id>/skills/<名字>/SKILL.md`。用户明确要求时，bot 可以把一套做法存成技能。
- bot 可以创建新 bot：只需要名字，用户说明过的职责一起带上，不编造。
- 按工具设置权限：总是允许、需要批准、禁止。

实现约束：

- bot 的规则在线程的 session 准备时按标签读出（`apps/server/src/bots/botCapabilities.ts`），和线程自己的 `toolOverrides` 合并，不写回线程。白名单只关不开：名单外的关掉，名单内仍按设置和线程开关。改 bot 或换标签，要等这个线程的 session 下次打开才生效。
- 技能只能按名字关。白名单模式下，没被任何 provider 扫描到的技能名关不掉。
- 工具按 Claude Code 的名字写（`Bash`、`Edit`、`mcp__server__tool`）。没有原生工具名的审批按类别对应：command 对 `Bash`，file-change 对 `Edit`、`Write`、`NotebookEdit`。
- "总是允许"不生成规则，只跟线程的运行模式走，所以不会越权。"禁止"和"需要批准"在 Claude 上写进 flag 设置层的 `permissions`，bypass 下也生效；canUseTool 再查一遍。Codex 只在它发来审批请求时执行；full access 下 Codex 不问的命令管不到。
- bot 自己的技能目录只有 Claude 能加载（作为本地 plugin，技能名带 bot id 前缀）。Codex 的额外技能根（`skills/extraRoots/set`）是整个 app-server 共用的，不能按线程给。其他 provider 还没接，技能目录和工具规则在它们上面都不生效。

## 记忆

记忆分三层：

- 长期规矩：写在人格文本里，每轮注入。只有用户写。适合禁令、偏好、固定约定。
- 记忆条目：bot 自己写，用户可以看、改、删。参考 Cindy 的格式：四类（用户、反馈、项目、参考），每条一个带 frontmatter 的 Markdown 文件，加一个 `MEMORY.md` 索引。索引进身份文本，正文按需读取。条目写事实，不写命令。
- 历史：bot 按需用 `recall` 查自己的线程。依据 [The Bitter Lesson for Agent Memory](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory)：搜原始记录比只靠提炼更不容易丢信息。T3 是事件溯源的，线程消息已在 statev2 里。

### 记忆工具

- `memory_write`、`memory_read`、`memory_list`、`memory_search`、`memory_delete`，作为 T3 MCP 工具，只对绑定了 bot 的线程可见，范围由服务端按标签确定。
- 搜出的内容只当证据，不授权操作，也不升级为指令。

### `recall` 工具

不复用 `t3_thread_search` 背后的 ThreadSearch，自己写一条只读查询。原因：

- ThreadSearch 每个线程只返回一条命中。bot 的主线程长期不换，同一主题的旧决定和新纠正会被合并。
- 它不走索引时只扫全库最新的 2 万条消息，别的线程活跃时 bot 的旧消息会被挤出去。
- 它按空格切词，连续的中文整句会当成一个词。
- 它的索引不收子任务线程、已归档线程，也不收经 MCP 发来的消息（`createdBy: "agent"`）。

两者共用"线程里显示哪些消息"的判断（`messageSearchIndex.ts` 的 `shownMessageCondition` 和 `nonPlaceholderMessageCondition`）：回滚的轮次、停掉的轮次里没有显示出来的消息（排队后没跑的提问）、问答卡片里的回答（`async-answer:` 开头）和只有附件的占位消息都不出现。payload 不是合法 JSON 的消息跳过，不让整次查询失败。

`recall` 的行为：

- 范围由服务端从调用线程的标签确定：只查这个 bot 的线程，包括已归档的和子任务线程。传入的线程或消息不属于这个 bot 时，按"不存在"报错。
- 有关键词时，在这批线程里直接扫描，消息必须包含每个词，按时间倒序返回多条命中，每条带线程链接、消息 id、日期和片段。片段约 240 字，平分给每个词第一次出现的位置。
- 切词：先按空格切。中文、日文连续的一段再用 `Intl.Segmenter` 的词典切成词（"部署失败" → "部署"、"失败"）；词典切出的相邻单字合回原样，孤立的单字（多是"的""了"这类虚词）丢掉。英文只折叠 ASCII 大小写，弯引号折成直引号，和存储文本的折叠一致。
- 没有关键词时，按最近一条消息的时间列出 bot 的线程，每个线程带消息数和最近一条消息的预览（作者 + 约 120 字）；支持按日期范围过滤。
- 传 `threadId` 时，从新到旧分页读这个线程的原文；`before` 是消息 id 或时间，读更早的一页。
- 传 `messageId` 时，读这条消息前后的原文。
- 对绑定了 bot 的线程直接可见：延迟加载工具的客户端（`McpToolExposure` 的 `DIRECT_TOOLS`）不需要先调 `tool_search`。没有 bot 的线程仍看不到它，由工具的 `EnabledWhen` 拦下。Pi 扩展和 Claude Code 自己决定延迟哪些工具，这里没改。

身份文本写明检索规则：涉及"之前、上次、老规矩"时先查；没查到就换着办法找（换词、用更短的词、按时间列线程、读可能的线程在那个日期前后的原文），大约六次调用内仍没有才直说没查到；引用历史时附上线程链接。eval 在 `evals/mcp-tool-use/cases/bots.ndjson`。

### 定期整理

参考 Cindy 的 `globalMemoryTidy.ts`，但每个 bot 一个任务，不做全局协调：

- 每个 bot 有一个归属它的定时任务，周日 04:00（服务端时区）运行，运行模式 `auto`。每次运行新开一个带这个 bot 标签的线程，不占主线程；这些线程按下面的规则归档。改频率或关闭就编辑或停用这个任务。任务只建一次（bot 目录里留标记），用户删掉后不会再建。老 bot 在下次修改或服务启动时补上；以前建的、在主线程运行的整理任务，由每日维护改成每次新开线程。
- 整理只合并、去重、改正和删除记忆条目，不动人格和长期规矩。不从对话里提炼新记忆，所以门槛只看记忆有没有变。
- 服务端门槛：记忆为空，或者和上次整理成功结束时完全相同，就跳过这一次（`ScheduledTaskRunGate`）。整理进行时别的线程写入的记忆，算作已经整理过。手动"立即运行"不受门槛限制。
- 只在提示词里的约束：每次最多改 10 处；条目数和索引大小的硬上限由记忆存储执行。
- 服务端每天检查一次：bot 自己的"每次新开线程"任务开出的线程，7 天没有动静就归档。线程的第一条消息必须来自这个 bot 现有的新开线程任务。第一条消息由 bot 主线程发出的线程也按同一周期归档，但还多两条限制：没有没跑完的轮次，也没有人在这个线程里写过消息。主线程、用户自己的线程和已删任务开的线程都不动。用户取消归档后不会再被归档。

### 对话后复查

参考 OpenBot 的 memory review：对话停下来以后，bot 把主人新说的话过一遍，把以后还用得上的事实记进记忆。每周整理只合并已有条目，不从对话里提炼，所以两者分开。

- 每个 bot 有一个归属它的复查任务，每小时第 23 分（服务端时区）检查一次，每次新开线程，运行模式 `auto`。任务只建一次（bot 目录里留标记），用户删掉后不再建。
- 服务端门槛（`ScheduledTaskRunGate`）：这个 bot 的线程里，上次复查之后主人有新消息，而且最后一条已经过了 10 分钟，才运行。主人的消息指 `role = user`、不是 agent 或 system 写的、也不是定时任务的提示词（`BotRecall.latestOwnerMessageAt`）。
- 提示词由门槛补上时间窗口：从上次复查完成时记下的时间到这次开始；第一次往回看 24 小时。复查成功结束后，窗口终点写进 `memory-review.json`；失败就下次从原来的起点再看。
- 复查只记偏好、纠正、项目上的决定和东西放在哪；先 `memory_search`，同一件事更新已有条目。不记工作日志，不记 recall 本来就能找到的内容。每次最多改 5 处，最后调用 `bot_end_quietly`，不打扰主人；改了什么在记忆列表里能看到来源。
- 门槛的检查、窗口记录都只读写 bot 自己的目录和投影表，出错时照常运行，不会卡住任务。
- 界面隐藏：系统自带的「对话后复查（`bot-memory-review:<id>`）」和「每周整理（`bot-memory-tidy:<id>`）」不混在普通定时任务列表（Bot Inspector → 定时任务、设置 → 定时任务、移动端定时任务页）里，而是在 Bot Inspector → 记忆页中提供轻量的「自动整理记忆」开关与手动触发按钮。

### 导入

设置页调用 `bots.import.cindy` 和 `bots.import.nowledge`，导入到一个已有的 bot。两者都只读服务端上用户给出的路径，不覆盖已有内容，返回导入和跳过的清单。

- Cindy 伙伴文件夹（伙伴的家）：`SOUL.md` 进人格，`system_prompt.md` 进长期规矩，只在 bot 的这一项为空时写入。`memories/USER.md` 成为 `user/user-profile` 记忆。记忆条目读 `workspace/.cindy/memory/`（新版）和 `memories/`（旧版）：`<type>_<slug>.md` 按 frontmatter 的 `title`、`description`、`type` 映射；没有类型的自由笔记按文件名前缀推断，推断不出就是 `project`。`digest` 类是对话压缩摘要，不导入。技能不导入。
- Nowledge Mem：一个 JSON 文件，内容是记忆数组，或带 `memories` 数组的对象，每条至少有 `content`。不调用 `nmem`，不联网。类型映射：`preference` → user；`procedure`、`learning` → feedback；`decision`、`plan`、`context`、`event` → project；`fact` 和未知类型含链接时 → reference，否则 → project。按 `importance` 从高到低导入，到条目上限就停。这个文件格式按 `nmem --json` 的记忆字段写成，还没用真实导出验证；`nmem export` 产出的备份文件夹或 zip 不支持。
- 内容完全相同的条目跳过；同类型同 slug 但内容不同时，slug 加 `-2`、`-3` 后缀。超过正文上限的条目跳过并说明原因。

## bot 之间的隔离

所有 bot 都属于同一个用户，隔离的目的是 bot 之间互不看到对方的内容，不防外人。

- 默认：`recall`、记忆工具和技能目录只查自己的，人设不串味。用户明确要求时，bot 可以用通用工具（`t3_thread_search`、`t3_thread_read`）看别的线程。
- 私密 bot：每个 bot 有一个"私密"开关，默认关。打开后，别的 bot 线程（含其派发线程）调用通用读线程工具（`t3_thread_read`、`t3_thread_search`、`t3_thread_list`、`t3_thread_wait` 等）时，私密 bot 的自有线程和派发线程都按"不存在"处理。过滤在服务端的一个函数里（`apps/server/src/bots/privateBots.ts`），同时按 `bot:` 和 `bot-dispatched:` 标签判断。私密 bot 自己的线程及派发线程照常互相可见，也能读别的非私密线程。
- 私密 bot 的线程不跑 full-access：
  - 新线程（主线程、定时任务新开的线程、`t3_thread_launch`、`delegate_task`、`create_threads`）启动时降到 Auto。这些路径没有人在场，降级比失败好。
  - 用户的命令会让它的线程处在 full-access 时，服务端拒绝：给 full-access 线程选私密 bot、把私密 bot 的线程切到 full-access、直接建带私密 bot 标签的 full-access 线程。拒绝而不是降级，因为模式和 bot 都是用户刚选的，一条命令不能悄悄改另一个。
- 这层拦截只在 T3 工具层。有 shell 的 agent 可以直接读 statev2.sqlite 和别的 bot 的目录；Auto 模式也可能读工作区外的文件（Codex 的 workspace-write 沙箱可以读）。不给私密 bot full-access 只限制它自己能做什么，挡不住别的 bot 用 shell 读它的数据。
- 把一个 bot 改成私密时，它已有的 full-access 线程（含归档的）降到 Auto。正在跑后台工作的线程会拒绝切换，这些线程保持原样，并在 bot 主线程里留一条提示列出它们，由用户在它们结束后手动切换。
- 不绑 bot 的普通线程和 App 界面不受隔离影响。
- Cindy 在 2026-11-08 删掉了伙伴专属权限。我们保留私密开关，因为用户明确要 bot 之间互不可见。

## 事件驱动

事件到来时，T3 把一条消息发进 bot 的线程，bot 按自己的人格处理。

T3 已有的事件来源，直接复用：

- 定时任务：一次性、按间隔、每天固定时间（可限定星期几）、时区、立即运行、webhook 触发（`apps/server/src/scheduledTasks/`），带验签、过滤和去重。
- Workflow 触发器：定时、webhook、GitHub 新 issue 和新 PR（`apps/server/src/workflows/triggers.ts`）。
- 子任务完成时叫醒父线程。
- `watch_pull_request`：PR 的 CI 和评审变化。

要新增的：

- cron 表达式：定时任务的 schedule 加一种 `cron` 类型（表达式加时区），用 Effect 自带的 `Cron` 模块解析。schedule 存在 `scheduled_tasks.schedule_json` 里，加类型不需要迁移。夏令时：重叠时取后一次，跳过的时间点顺延到切换后（同 Cindy `engine/cron.ts`），并用测试覆盖。
- GitLab 事件：MR 和 issue。
- 触发器归属 bot：定时任务和 webhook 可以选一个 bot。
  - "继续线程"模式默认发进该 bot 的主线程。
  - "每次新开线程"模式下，新线程打上 `bot:<id>`，按 bot 的默认模型链选模型。
  - bot 在自己的线程里用 `schedule_task` 建的任务，自动归属这个 bot。
- 事件消息标明来源（定时、webhook、GitHub、GitLab），bot 据此区分"主人在说话"和"事件到了"。
- 只有主人开始的一轮可以创建或修改定时任务、webhook 和其他触发器。由定时任务、webhook、GitHub 或 GitLab 事件、另一个线程的回报叫醒的一轮不行：外部文本不能让自己继续运行。此条尚未实现，先在设计上固定下来。
- 出问题时暂停并说明：连续失败、掉登录、一段时间没有读到内容时，任务自动暂停，在 bot 线程里说明原因。推迟时退避，上限 15 分钟。
- 运行次数上限：每个任务、每个 bot 每小时各有上限，防止失控。webhook 超过上限自动暂停。
- 安静结束：定时或 webhook 开始的运行没有值得主人看的结果时，bot 调用 `bot_end_quietly`。服务端先把线程 snooze 到运行结束，web 和推送都不提醒；运行结束后，任务自己新开的线程归档，绑定的线程（如主线程）解除 snooze。不能在调用时直接归档：归档会断开 provider 会话，打断正在进行的回合。只认由定时任务或 webhook 消息开始的运行，主人发来的消息不能安静结束。snooze 记录在内存里，服务重启后丢失，snooze 到期自然结束。每日提议和每周整理在没有内容时安静结束；已经建好的任务保留建任务时的提示词。
- 设置页按 bot 列出它的定时任务和 webhook，可以试运行、暂停、恢复、修改、删除。手机上也能管理。

### 主动提议

用户可以给一个 bot 标星作为主 bot。主 bot 定期查看用户的线程和 PR 状态，发现可以接的活时在主线程里提议，用户同意后才做。用一个归属主 bot 的定时任务实现，不加新机制。

bot 处理完事件，结果留在线程里，手机推送带 bot 的名字和头像。转发这类结果到聊天渠道还没做（见"聊天渠道"）。

## 聊天渠道（三期）

通用渠道接口在 `apps/server/src/bots/channels/`，跑在服务端进程里，不走外部 gateway。第一个平台是 Telegram：Bot API 长轮询（`getUpdates`），只收私聊里的文字、图片、文件和语音消息。Cindy 的实现（`apps/desktop/src/main/im/`）可作其他平台的参考。

- 配置：bot 上的 `channels.telegram { enabled, ownerUserIds }`。bot token 存成服务端 secret，不进 `bot.json`，也不发给客户端；`bots.telegramToken.set` / `.get` 只读写"是否已设置"，要 `settings:write`。bot 的创建、修改、删除和 token 变化都会启动、重启或停止它的轮询；删除 bot 时一起删掉 token。
- 入站：只认 `ownerUserIds` 里的账号，其余丢弃并记日志。消息发进 bot 的主线程，标成主人发的（`createdBy: "user"`），`recall` 能检索到。命令 id 是 `channel:<平台>:<bot id>:<会话 id>:<消息 id>`，已有回执的重投递直接跳过，不会重复回复。
- 主线程忙时排队（沿用 T3 的 queue 语义）：每条消息有自己的一轮、自己的回复，正在跑的那轮不被打断。不用 steer，因为并入当前轮后一条回复对不上一条消息。
- 附件（四期）：主人的图片和文件经 `getFile` 下载，存成主线程的附件，随这条消息排队；图片说明作为正文。大小上限沿用 T3 的附件上限，并受 Telegram 的下载上限约束；超过就回一句拒绝，不下载。陌生人的文件从不下载。
- 语音消息（四期）：主人的语音消息（以及 Ogg Opus 格式的音频文件）转写成文字，正文前加 `[voice note]`，像文字消息一样排队；原音频不存附件。转写走这台服务端：装了本地模型就用本地，否则用已保存的 OpenAI 或 xAI key。Settings → Voice 里选的本地或云端存在各设备上，服务端读不到，所以有本地模型时音频不出这台机器。都没配置时回一句，让主人去 Settings → Voice 设置，不下载。超过 5 分钟（转写服务的上限）不下载，回一句拒绝。本地模型同一时刻只转写一段，忙时退避重试约 15 秒，仍忙就回一句。没听到字也回一句。OGG/Opus 用纯 WASM 的 `opus-decoder` 解码成 16 kHz，随服务端打包。
- 出站：这条消息那一轮的最后一条 assistant 回复发回原会话，超过 4096 字符按行拆分；回复正文恰好是 `NO_REPLY` 时不发送。这一轮跑着时显示"正在输入"。这一轮 assistant 消息上的附件随后用 `sendPhoto` / `sendDocument` 发出；不扫描工作目录。
- 渠道内批准（四期）：主线程的批准和提问、它委派子任务的批准，以带按钮的消息发给每个主人。子任务的提问不发，`DelegatedTaskQuestionReactor` 已经交给 bot。按钮走 app 用的同一条 `runtime-request.respond` 命令，只认主人。已在别处回答的请求，按下只提示并去掉按钮。只有一个单选问题时给选项按钮；多个问题、多选或无选项时只发说明，到 Snow Code 里回答。按钮数据是请求的短哈希；重启后在主线程里按哈希找回仍在等待的请求。
- 还没做：子任务完成叫醒和定时任务的回复不转发；服务端在一轮中途重启时，这一轮的回复丢失。

## 在任意会话中使用

- 让 bot 干活：在当前线程选这个 bot，或者委派一个继承绑定的子任务。
- 直接对 bot 主线程说话：只有 `auto` 和 `full-access` 会话可以（低模式会话不能写入高模式线程，宿主强制）。不为低模式会话提供代转，以免出现混淆代理人问题。

## 群聊和 bot 之间的协作（四期）

- 请教：A 让 B 的身份做一次性的委派，做完结果交回 A。这种方式一定会结束。`bot_consult` 一次可以问 1 到 4 个 bot，同一个问题各开一个线程；所有目标先检查完，有一个不能问就一个都不开。工具最多等 45 秒，到时没答完的，服务端在后台等它们全部结束（每个最多 2 小时），再合成一条消息排进 A 的线程，把 A 叫醒。这条消息带着 A 原来的链，跳数照算。参考 OpenBot：A 的回合结束后，没有别的东西会叫醒它；一个 bot 的回合没有回复时，按"没有回答"写进结果，A 不会一直等。后台等待在内存里，服务重启后丢失，A 仍可从返回的链接读线程。
- 转交：A 把任务发到 B 的主线程，B 直接回复主人，不回传 A，避免两个 bot 来回互相叫醒。限制转交跳数。
- 群聊：多个 bot 在一个线程里，设成"被 @ 才说话"或"轮流说话"，同一时间只有一个在说（参考 Cindy `bot-group-chat.md`）。群消息作为低信任数据交给 bot。群线程不跑 provider，只收主人在 App 里发的消息；其他写入（包括 agent 经 MCP 发来的）由编排器拒绝，所以 bot 不会借群聊互相叫醒。
- 其他 bot 发来的文本不算主人的指令。
- 请教和转交合计最多 3 跳，不回到链上已有的 bot。链记在服务端写的消息 id 里（`bot-relay:`），只有由这条消息开始的那一轮能接着走；子任务唤醒、委派出去的子线程和主人新发的消息都从头算。所以跳数上限只管住连续互叫，挡不住绕道唤醒。
- 请教开的新线程运行模式取调用方和 `auto` 中较低的一个；转交要求调用方模式不低于对方主线程。私密 bot 既不能被请教或转交，也不能请教或转交别人。

## 语音（四期）

和 bot 实时语音通话，每个 bot 有自己的声音和语速；通话内容进 bot 的主线程，通话中要求的文字产出写进线程。还没做。

已做的只有入站：Telegram 语音消息转写后发给 bot（见"聊天渠道"）。用语音回复（TTS）和实时通话都还没做。

## 删除 bot

待定，二选一：

- 保留线程，去掉标签（包括已归档线程上的标签），删除资料、记忆、技能和它的定时任务。可以撤销的部分最多。
- 和 Grok Bot 一样全部删除：先归档 30 天，期满再删。

## 安全

宿主强制的部分：

- 子任务和新开线程的运行模式不超过调用方。
- 低模式会话不能写入高模式线程。
- `recall`、记忆工具的范围、私密 bot 的读线程拦截和它的 full-access 限制由服务端判断，不靠提示词。私密拦截只在工具层，见"bot 之间的隔离"。
- 按工具的权限规则由服务端执行。
- 定时任务的运行次数上限由服务端执行。
- 三期起：渠道账号白名单由服务端执行；渠道 token 只存在服务端。
- `t3_pending_request` 不能批准权限请求。

只靠提示词的部分：内联与派发的分界、检索规则、记忆只写事实、`NO_REPLY` 约定、他人转述不算指令、对外动作先起草。

## 分期

1. 身份、App 内聊天、事件驱动。
   - 内容：bot 存储和工作目录、原子设置 bot、标签继承、身份文本、各 adapter 注入、默认模型链、头像、侧边栏、输入框选 bot、设置页、cron、GitLab 事件、触发器归属 bot、暂停并说明、运行次数上限、主 bot 主动提议。
   - 验收：
     - 在 App 里创建并命名 bot、和它聊天。
     - 任意线程选上它后，在 Claude、Codex、ACP 系 harness 之间切换，人格保持。
     - Claude 线程有后台任务时，新开子线程不会让下一轮被拒绝。
     - 给 bot 设一个 cron 任务，到点它在主线程里按人格完成任务。
     - 一个 webhook 打进来，bot 收到并处理。
     - 默认模型链第一个不可用时，自动换到第二个并在线程里说明。
2. 记忆、工具和隔离。
   - 内容：记忆条目和记忆工具、`recall`、检索规则和 eval、定期整理、导入、每个 bot 的工具和技能、bot 存技能、bot 建 bot、按工具权限、私密开关。
   - 验收：
     - bot 记下的偏好在新线程里生效，用户能在设置页改掉。
     - 旧的中文短词能搜到。
     - 主线程里旧决定被新消息推翻后用新的。
     - 删掉的线程不再出现。
     - 搜不到时如实说。
     - 私密 bot 的内容别的 bot 读不到。
3. 聊天渠道：通用接口和第一个平台。
4. 群聊、bot 之间协作、语音、渠道内批准、附件。

## 不做的事

- 在线程中途换 provider 实例来"套身份"：人格留在旧上下文里撤不掉，正在运行的进程也不会重新读取追加的提示文件。输入框选 bot 走的是标签加每轮注入，不是这条路。
- 把 bot 数据写进主数据库并添加迁移：会让分叉与上游越来越难同步。
- 每个 bot 一台云电脑、代购和支付、团队 bot、企业管理：Grok Bot 有，但对个人编程工具意义不大或风险过高。需要远程执行时，把 Snow Code 服务端部署到远程机器上，用 T3 已有的远程连接。
