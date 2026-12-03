# Snow Code：VPS 自建中转（计划）

## 改什么

新增一个能部署在 VPS 上的中转（Node 进程 + Docker）：

- 数据通路：一条从 Mac mini 主动拨出到 VPS 的隧道，VPS 用自己的 HTTPS 证书对外提供“公网 URL”路由；客户端用现有的“URL + 配对码”连进来（docs/user/remote-access.md:28-30），不依赖 Clerk。
- 暂存：只暂存发送方无法重试的入站 webhook。逻辑移植自 infra/relay/src/hooks/HookInboxStore.ts（纯 SQL，上限 1000 条 / 每 hook 100 条 / 50 MiB / 24 h），不存任何 T3 对话消息。
- 认证：照 Cindy 自建中转（packages/device-link-relay）。Mac mini 生成凭证，中转只存 SHA-256；请求头用专用 scheme，不接受 Bearer。

不在本计划内：小雪身份注入、Telegram gateway（另一份计划）；网页发件箱（暂缓，见文末）。

## 基线与分支

- 所有 PR 从 `main` 开分支，用 `git worktree add` 建在当前 worktree 旁边。
- 不加 statev2 迁移。中转自己的 SQLite 文件放在中转的数据目录。

## PR 顺序与依赖

```
R0 ──► R1 ──► R2 ──► R3 ──► R4
```

| PR  | 内容                                                                                                        | 依赖 | 允许改动的文件                                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------- |
| R0  | 原型：隧道方案二选一（见下），只产出结论和测量数字，不合并                                                  | 无   | 仓库外的临时目录                                                                                                            |
| R1  | 中转骨架：`infra/vps-relay`，Node + SQLite，Mac mini 用凭证连接，隧道转发 HTTP 和 WebSocket，ACME 证书      | R0   | infra/vps-relay/**（新）、pnpm-workspace.yaml                                                                               |
| R2  | webhook 暂存：移植 HookInboxStore 的 SQL 和重试节奏，用进程内调度器加单写者代替 Durable Object 的 alarm     | R1   | infra/vps-relay/src/hooks/**、可抽出的共享 SQL 放到 infra/relay/src/hooks/HookInboxStore.ts 的同名纯函数                    |
| R3  | 服务端接入：新增 vps 中转设置；连上后作为“公网 URL”路由登记；重连时唤醒暂存的 webhook；webhook 地址指向 VPS | R2   | apps/server/src/relay/**、apps/server/src/cloud/publicConfig.ts、packages/contracts/src/settings.ts、apps/web 设置页与 i18n |
| R4  | 部署：Dockerfile、docker-compose、docs/user 一页“自建中转”                                                  | R3   | infra/vps-relay/Dockerfile、docker-compose.yml、docs/user/self-hosted-relay.md                                              |

## R0 要回答的问题（先原型，再写 R1）

- 方案 A：中转内置 WebSocket 反向隧道，Mac mini 上的 Snow Code 服务端主动拨出（照 Cindy，用户不用另装工具）。
- 方案 B：现成隧道工具（例如 frp 或 WireGuard）加 Caddy，中转进程只管认证和 webhook。
- 判定标准：一轮聊天的端到端延迟（对比直连）、长时间运行的流式 WebSocket 能否正确转发、断网后恢复的秒数、用户要装的东西数量。

## 各 PR 的勾选项

### R1 中转骨架

- [ ] 依赖：R0 结论
- [ ] 改动：infra/vps-relay，Mac mini 凭证认证，HTTP/WS 转发，ACME
- [ ] 结果：手机通过 VPS 的 HTTPS 地址加配对码连上 Mac mini
- [ ] 单元：凭证只存哈希；错误凭证被拒；Bearer 头被拒
- [ ] 实测：在本机用两个进程模拟 VPS 和 Mac mini，web 客户端经中转完成一次聊天
- [ ] 性能：一轮聊天端到端延迟，与直连对比，超过直连 +100 ms 判失败

### R2 webhook 暂存

- [ ] 依赖：R1
- [ ] 改动：移植 HookInboxStore；进程内每个 endpoint 一个调度器
- [ ] 结果：Mac mini 离线时 webhook 返回 202 queued；上线后按顺序送达
- [ ] 单元：上限、24 h 过期、重试节奏、按 seq 顺序、送达后删除；进程重启后继续投递
- [ ] 实测：停掉模拟的 Mac mini，发 5 个 webhook，再启动，5 个按序到达且各一次（服务端用 relay:<deliveryId> 去重，webhookRoute.ts:113）
- [ ] 性能：1000 条暂存的写入和清空耗时

### R3 服务端接入

- [ ] 依赖：R2
- [ ] 改动：vps 中转设置、路由登记、重连唤醒（参考 apps/server/src/relay/HeldHooksWaker.ts）
- [ ] 结果：设置里填中转地址和凭证后，环境多出一条“公网 URL”路由，webhook 地址变成 VPS 地址
- [ ] 单元：设置的解析和校验；唤醒在重连时触发一次
- [ ] 实测：test-t3-app 完成设置流程；断开再重连后暂存的 webhook 送达
- [ ] 交互改动，合并前等你看过

### R4 部署

- [ ] 依赖：R3
- [ ] 改动：Docker 镜像、compose、用户文档
- [ ] 实测：在一台干净的 Linux 主机上按文档从零部署，手机连上，webhook 暂存可用

## 尚未证明

- R0 的隧道方案。
- 自建中转换掉 T3 Connect 后，环境信任的签发方要不要重新关联：本计划不用 T3 Connect 的签发方，走“公网 URL + 配对码”，所以预期不涉及，R1 实测时确认。

## 暂缓：网页发件箱

网页和桌面端断线时，发出的消息直接丢弃，只提示“Not connected: message not sent”（apps/web/src/components/chat/useComposerSend.ts）。手机端已有发件箱（apps/mobile/src/state/thread-outbox*.ts、threadOutboxDelivery.ts）。

暂缓的原因：

- 桌面端连本机服务端，几乎不断线。真正会断线的是浏览器远程连接，这要等中转建好、实际使用后再判断是否痛点。
- 手机端投递逻辑（threadOutboxDelivery.ts，约 1600 行）依赖手机的对话框、i18n、atom 和附件上传，整体搬进 client-runtime 是大重构。

重启时缩小范围：只把纯逻辑的模型（thread-outbox-model.ts）和存储接口搬进 client-runtime，投递逻辑留在各端。网页附件在发送时才上传 dataUrl（packages/client-runtime/src/operations/commands.ts），届时先决定离线时是否允许带附件。
