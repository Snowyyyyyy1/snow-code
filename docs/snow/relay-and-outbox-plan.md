# Snow Code：VPS 自建中转（计划 v3：端到端加密 + 后量子）

> 状态：v3（2026-12-04），替换 v1 和 v2。分支 `feat/vps-relay`。R0 核心原型已跑完，结果见 R0 一节。其余未开始。
> v2 用证书固定认 Mac mini，v3 改用 CA 证书加 CAA 记录。原因：手机端每条网络路径都要挂证书校验，这是 v2 最大的风险；
> 改用 CAA 后客户端不用改代码，浏览器也拿到和 App 一样的保护。

## 改什么

新增一个能部署在 VPS 上的中转。中转只转发 TCP 字节，看不到内容：

```
手机 / 电脑 / 浏览器
   │  https://snow.example.com
   │  TLS 1.3（X25519MLKEM768），用系统 CA 校验证书
   ▼
VPS 443 端口 ── 只转发字节 ──► Mac mini 主动拨出的隧道
                                   │
                                   ▼
                     Mac mini 进程内终止 TLS ──► Snow Code 服务端
```

- TLS 私钥只在 Mac mini 上。VPS 转发的是 TLS 密文。
- 域名的 DNS 里加一条 CAA 记录，只允许 Mac mini 的 Let's Encrypt 账号给这个域名签证书。账号私钥只在 Mac mini 上，所以被入侵的 VPS 签不出证书，也就冒充不了 Mac mini。
- 后量子：TLS 1.3 的混合密钥协商 X25519MLKEM768。Node 26 和桌面端的 Electron 44 都默认启用（R0 实测）。
- Mac mini 主动拨出到 VPS，家里不用开端口，不依赖 Clerk 和 T3 Connect。
- 客户端不改代码：中转地址就是一个普通的 `https://` 公网地址，走现有的“公网 URL + 配对码”流程（`docs/user/remote-access.md`）。

不在本计划内：只用 IP、没有域名的部署（拿不到 CAA 保护）；网页发件箱（暂缓，见文末）。

## 为什么不照搬 Cindy

Cindy 的端到端加密在 agent-net V2：Rust 实现的 Noise IK，跑在 UDP 上（`cindy/packages/agent-net-core/src/noise.rs:1-12`）。它自己实现，是因为它做的是设备网，不是客户端连服务端：

- 任意两台设备都可能打洞直连，两边都没有域名，CA 签不了证书，只能由主人给每台设备签发证书（`cindy/docs/product-rules/agent-net.md`）。
- 它需要 UDP：打洞、Wi-Fi 切蜂窝不断线、大传输不堵交互（`cindy/docs/agent-net-plan.md`）。
- 它自己记录了代价：“打洞、拥塞控制、加密握手、网络切换都要自己实现并长期维护”（`agent-net-plan.md` 第 136 行）。

另外，Cindy 已上线的自建中转（V1）并不是端到端加密的，中转能读内容，只靠签名防伪造（`cindy/docs/self-hosted-relay-plan.md` §16.1）。V2 还在实验开关后面，也没有后量子。

Snow Code 的所有客户端都连同一台 Mac mini，本来就走 HTTPS 和 WebSocket，所以用 TLS。以后要做设备之间直连时再评估。

## 安全模型

| 谁 | 持有什么 |
| --- | --- |
| Mac mini | TLS 私钥（P-256）和 Let's Encrypt 账号私钥，存服务端数据目录，权限 0600 |
| VPS | 中转凭证的 SHA-256；它自己端点的证书。没有能解密客户端流量的钥匙 |
| 客户端 | 不存任何特殊钥匙，用系统 CA 校验证书 |
| 域名 DNS | CAA 记录：`issue "letsencrypt.org; accounturi=<Mac mini 的账号 URI>"` |

- **VPS 被入侵时**：读不到内容，也冒充不了 Mac mini；能断网、能丢包。
- **“现在截获、将来解密”**：密钥协商混入了 ML-KEM-768，挡得住。
- **签名算法暂不换**：证书用 ECDSA P-256。签名只需要在握手当时不可伪造，等 TLS 生态支持 ML-DSA 证书再换。Ed25519 证书在两端都是 Electron 时握手失败（R0 实测），所以不用。
- **剩余的信任**：Let's Encrypt 遵守 CAA；你的域名 DNS 账号不被盗。DNS 账号被盗，CAA 就能被改掉。
- **CAA 生效前不算端到端**：Mac mini 定期查询 DNS 确认 CAA 记录。没查到时，界面写“加密传输”，不写“端到端加密”。
- **webhook 不是端到端的**：GitHub 等第三方发来的本来就是明文，VPS 要暂存就必须能读。
- **端点被入侵**：端到端加密只保护传输。手机或 Mac mini 本身被入侵时，它保护不了。

## 基线与分支

- 本计划在 `feat/vps-relay` 上做，工作树 `../t3code-vps-relay`，基于 `main`（`1328e6856a`）。
- 后续 PR 从 `feat/vps-relay` 开子分支，用 `git worktree add` 建在旁边。
- 不加 statev2 迁移。中转自己的状态放在中转的数据目录。
- 部署环境：你的域名加一台美国 VPS。

## PR 顺序与依赖

```
R0 ──► R0b ──► R1 ──► R2 ──► R3（webhook 暂存）──► R4（部署）
```

全部串行：R2 要用 R1 的中转，R3 要用 R2 的重连唤醒，R4 打包前三者。

| PR | 内容 | 依赖 | 允许改动的文件 |
| --- | --- | --- | --- |
| R0 | 原型：TLS 直通、进程内终止 TLS、后量子组 | 无 | 仓库外 |
| R0b | 真实环境原型：真实 VPS 上的延迟和隧道形态；各平台后量子；经隧道签证书；按 ClientHello 判断后量子 | R0 | 仓库外 |
| R1 | 中转程序 `infra/vps-relay` | R0b | infra/vps-relay/**（新）、pnpm-workspace.yaml |
| R2 | 服务端接入：中转设置、拨出、进程内终止 TLS、签证书和续期、CAA 检查、后量子状态 | R1 | apps/server/src/relay/**、packages/contracts/src/settings.ts、apps/web 设置页与 i18n |
| R3 | webhook 暂存与重连唤醒 | R2 | infra/vps-relay/src/hooks/**、apps/server/src/relay/HeldHooksWaker.ts |
| R4 | 部署：Docker、一条命令的安装脚本、用户文档 | R3 | infra/vps-relay/Dockerfile、docker-compose.yml、docs/user/self-hosted-relay.md |

## R0 原型

### 已完成（2026-12-04）

原型在仓库外 `/Users/snowyy/Code/.snowcode-plans/r0-tls-passthrough/`，三个文件共 73 行：VPS（`relay.mjs`）、Mac mini（`agent.mjs`）、客户端（`client.mjs`），全部跑在本机回环上。

- [x] 进程内终止 TLS：VPS 只转发字节；Mac mini 把隧道里的字节流交给 `tls.TLSSocket`，再交给同一个 HTTP 服务。WebSocket 回显正常。
- [x] 后量子：直连和经中转协商到的都是 `X25519MLKEM768`（Node 26.14.0，两端默认配置）。
- [x] 桌面 App 带的服务端：桌面端用 Electron 自带的 Node 跑服务端（`ELECTRON_RUN_AS_NODE=1`，`apps/desktop/src/backend/DesktopBackendConfiguration.ts:578`），TLS 是 BoringSSL。用 Electron 44.10.1（Node 24.22.1）做服务端，客户端是 Node 26 或 Electron，协商到的都是 `X25519MLKEM768`。
- [x] 证书算法：两端都是 Electron 时，Ed25519 证书握手失败，P-256 正常。
- [x] 冒充：换一把钥匙冒充 Mac mini 会被识破。v3 不做证书固定，这一条改由 CAA 保证，见 R0b。
- [x] 错误凭证：中转返回 401。
- [x] 处理开销（本机回环，3 次）：64 B 往返 p50 直连 0.037–0.039 ms，经中转 0.073–0.074 ms；1 MiB 往返 p50 直连 1.25–1.40 ms，经中转 1.63–1.99 ms。只反映中转进程的开销，不反映真实网络。

### R0b 真实环境原型

- [ ] 依赖：R0；你的 VPS 的 SSH 访问；域名的一条测试子域名
- [ ] 隧道形态：原型让 Mac mini 为每条客户端连接新拨一条 WebSocket，真实网络上每条新连接要多一次 Mac mini 到 VPS 的握手。另一种是一条 WebSocket 上多路复用。在真实 VPS 上测两种的新连接建立时间，再定
- [ ] 经隧道签证书：Mac mini 用 TLS-ALPN-01 经 VPS 的 443 直通拿到 Let's Encrypt 测试环境（staging）的证书，VPS 全程只转发字节
- [ ] CAA：给测试子域名加 `accounturi` 限定的 CAA 记录后，换一个 ACME 账号申请会被拒
- [ ] 各平台后量子：Chromium、iOS 26 的 URLSession、Android 上 React Native 用的 OkHttp 实际协商的组。预期前两者是 X25519MLKEM768（推断，未测），Android 未知。不支持的平台退回经典组，设备列表标出来
- [ ] 后量子状态：Node 服务端和浏览器脚本都拿不到协商组（R0 实测服务端为 null）。验证 Mac mini 能否在交给 TLS 之前解析隧道里的 ClientHello，据此判断这条连接用没用后量子
- [ ] 443 分流：VPS 的 443 同时承接“转给 Mac mini”和“VPS 自己的端点（Mac mini 拨入、webhook）”，按 SNI 分流还是分端口

## 各 PR 的勾选项

### R1 中转程序

- [ ] 依赖：R0b
- [ ] 改动：`infra/vps-relay`，Node 单文件打包；Mac mini 凭证认证（中转只存 SHA-256，用专用的 `SnowRelay` scheme，拒绝 Bearer）；443 转发字节；VPS 自己的端点用它自己的 ACME 证书（另一个子域名）
- [ ] 结果：两个进程分别模拟 VPS 和 Mac mini，客户端经中转完成 TLS 握手并收发 WebSocket 消息
- [ ] 单元：凭证只存哈希；错误凭证和 Bearer 头被拒；Mac mini 离线时客户端连接立即关闭；一个客户端断开不影响其他连接；SNI 分流（如果 R0b 选了它）
- [ ] 实测：部署到你的 VPS，Mac mini 从家里拨出，手机经 4G 连上
- [ ] 性能：先测两段往返作为基线（手机到 VPS、Mac mini 到 VPS），再测一轮聊天的端到端延迟。超出两段往返之和 20 ms 判失败

### R2 服务端接入

- [ ] 依赖：R1
- [ ] 改动：设置里填中转地址、凭证和域名；服务端拨出并自动重连；生成并保存 TLS 密钥和 ACME 账号；经隧道用 TLS-ALPN-01 签证书，到期前自动续期，续期保留同一把 TLS 密钥；隧道里的字节在进程内终止 TLS；设置页生成 CAA 记录给你复制，并定期查 DNS 显示是否生效；记录每条连接是否用了后量子，设备列表显示；环境多一条公网 URL 路由，配对二维码里带上它
- [ ] 结果：设置填好、CAA 生效后，手机、电脑、浏览器都能用 `https://<域名>` 配对和聊天，界面显示“端到端加密”
- [ ] 单元：设置的解析与校验；断线后按退避重连；重启后 TLS 密钥和 ACME 账号不变；续期调度；CAA 记录的生成与查询结果判断
- [ ] 实测：test-t3-app 在浏览器里走完设置、CAA 检查、配对和一轮聊天；test-t3-mobile 在 iOS 和 Android 模拟器上经中转聊天；断开 VPS 再恢复，服务端自动重连
- [ ] 性能：服务端空闲时的 CPU 和内存，对比关掉中转时
- [ ] 交互改动，合并前等你看过

### R3 webhook 暂存

- [ ] 依赖：R2
- [ ] 改动：webhook 发到 VPS 自己的端点；移植 `infra/relay/src/hooks/HookInboxStore.ts` 的 SQL 和重试节奏，用进程内调度器代替 Durable Object 的 alarm；Mac mini 重连时唤醒（参考 `apps/server/src/relay/HeldHooksWaker.ts`）
- [ ] 结果：Mac mini 离线时 webhook 返回 202；上线后按顺序送达
- [ ] 单元：上限（1000 条 / 每 hook 100 条 / 50 MiB / 24 h）；过期；重试节奏；按 seq 顺序；送达后删除；进程重启后继续投递
- [ ] 实测：停掉 Mac mini，发 5 个 webhook，再启动。5 个按顺序各到一次（服务端用 `relay:<deliveryId>` 去重）
- [ ] 性能：暂存 1000 条的写入和清空耗时

### R4 部署

- [ ] 依赖：R3
- [ ] 改动：Docker 镜像、docker-compose、一条命令的安装脚本、用户文档
- [ ] 实测：在一台干净的 Linux 主机上按文档从零部署，手机经中转连上，webhook 暂存可用

## 已定（2026-12-04）

- 加密：TLS 直通，Mac mini 用 CA 证书，域名加 CAA 记录锁定签发账号。不做证书固定，不自写加密协议。
- 浏览器：支持，和 App 同样的保护。
- 部署：第一期做 Docker 加一条命令的脚本（R4），App 内 SSH 一键部署放第二期。
- 后量子：不做“只接受后量子”的开关。能用就用，不能用就退回经典组，设备列表显示每台设备用的是哪种。
- 部署环境：你的域名加一台美国 VPS，不涉及大陆备案。只用 IP 的部署第一期不做。

## 尚未证明

- 各平台实际协商的组（R0b）。
- 经隧道签证书、CAA 拒绝别的账号（R0b）。
- 服务端能否从 ClientHello 判断连接是否用了后量子（R0b）。
- 真实网络上中转增加的延迟（R0b、R1）。

## 暂缓：网页发件箱

网页和桌面端断线时，发出的消息直接丢弃，只提示“Not connected: message not sent”（apps/web/src/components/chat/useComposerSend.ts）。手机端已有发件箱（apps/mobile/src/state/thread-outbox*.ts、threadOutboxDelivery.ts）。

暂缓的原因：

- 桌面端连本机服务端，几乎不断线。真正会断线的是浏览器远程连接，这要等中转建好、实际使用后再判断是否痛点。
- 手机端投递逻辑（threadOutboxDelivery.ts，约 1600 行）依赖手机的对话框、i18n、atom 和附件上传，整体搬进 client-runtime 是大重构。

重启时缩小范围：只把纯逻辑的模型（thread-outbox-model.ts）和存储接口搬进 client-runtime，投递逻辑留在各端。网页附件在发送时才上传 dataUrl（packages/client-runtime/src/operations/commands.ts），届时先决定离线时是否允许带附件。
