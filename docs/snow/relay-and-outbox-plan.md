# Snow Code：VPS 自建中转（计划 v6：App 之间端到端 + 后量子）

> [!NOTE]
> **历史规划归档（已演进替代）：** 本文记录的是 2026-12-04～12-05 的早期 v6 方案（SNI 直通 + 客户端 TLS 公钥固定 + 本机转发器 + 临时端口 `:28443`）。当前 `main` 已落地演进为**应用层端到端加密（`X25519 + ML-KEM-768 + PSK` / `AES-256-GCM`）+ nginx `http {}` L7 盲中继（`infra/vps-relay/nginx/snow-relay-http.conf`，`127.0.0.1:28444`）**，移除了旧版客户端 TLS 公钥固定与 `snow-relay-stream.conf`。现行架构与运维请以 [`infra/vps-relay/README.md`](../../infra/vps-relay/README.md)、[`docs/user/self-hosted-relay.md`](../user/self-hosted-relay.md) 和 [`docs/internals/05_remote.md`](../internals/05_remote.md) 为准。

> 状态：v6（2026-12-04），替换 v1 到 v5。分支 `feat/vps-relay`。R0、R0b 本机部分、R0c 真实部署已完成，其余未开始。
> v6 的要求：你自己的所有设备之间都端到端，手机、电脑、Mac mini、MacBook 互相连接时，VPS、DNS 服务商、证书机构都插不进来。
> v6 改动：App 认配对时记下的主机公钥（指纹），第一期就做；CA 证书加 CAA 只留给浏览器；一台 VPS 服务多台主机；隧道用预建连接池；手机上不能核对指纹的网络栈走 App 内的本机转发器。R0c 在真实机器上验证了这些。
> 历史：v2 用公钥固定，v3 到 v5 改用 CA 证书加 CAA，原因是手机有多套网络栈，逐个挂校验风险大。v6 回到公钥固定，但只给 App，并用本机转发器把手机的媒体和网页流量收拢到一处校验。
> v4 补上了 Gemini Neon 评审的意见。v5 采纳了 arena 的结论：三个模型各自独立设计，都选了 TLS 直通。

## 实施状态（2026-12-05）

- [x] R1、R2、R2a、R3、R4 已合入 `feat/vps-relay`。R2b（浏览器 CA/CAA 路径）未实现；第一期文档明确只支持桌面和移动 App 的指纹配对。
- [x] 以下两条 megabox 条目是 2026-12-05 当时的实测记录，不代表现在的部署位置。
- [x] megabox 实测：生产 Docker 中转运行在 `relay.104.224.159.126.sslip.io:28443`（443 被现有 nginx 占用，未按要求改 nginx）；测试主机名 `mbp.104.224.159.126.sslip.io`，主机控制连接在线，空闲流池为 6。
- [x] 真实链路：正确 host key pin 下经中转 HTTP `/api/auth/session` 返回 `authenticated:true`，WebSocket upgrade 成功；错误 pin 在 TLS 握手阶段拒绝（curl exit 90）。
- [x] R3 验收：停掉测试主机后经真实中转暂存 5 个 workflow webhook；重启后 relay 按 deliveryId 顺序 ack，主机产生 5 个 completed workflow run，恰好各一次。此后的安全修复（`f26eb81cda`）让经中转的 workflow webhook 一律被拒，经中转的定时任务 webhook 必须带有效的第三方签名；这次实测是修复之前做的，修复后没有在真实中转上重做。
- [x] R4：Docker 镜像在 megabox x86_64 构建并运行；安装脚本、compose、用户文档已提交。R4 代理另在干净 Debian docker-in-docker harness 验证安装、webhook roundtrip、升级幂等。
- [x] 独立评审：webhook 信任缺口、手机端指纹绕过、失败时放行的传输选择都已修复。留下两项低风险：同机恶意 App 能占满转发器的 64 个客户端名额；iOS WebSocket 的错误按主机归因，不按任务。
- [x] 原生单元测试：`apps/mobile/modules/t3-host-key/tests/`。`run-ios.sh` 在 macOS 上编译真实的 `HostKeyPins.swift` 和 `T3PinnedForwarder.swift`，`run-android.sh` 在 JVM 上编译真实的 Kotlin 源码（不含 Expo 桥接）。两端覆盖：指纹计算与主机算法一致；核对结果按主机和端口区分，不符后锁定，重新配对解锁；令牌剥离和请求改写拒绝 CONNECT、`//`、反斜杠；重定向只留在同源；分帧拒绝 CL 与 TE 并存、重复 CL。端到端：经转发器访问持有正确私钥的 TLS 源站返回 200 并复用上游连接，无令牌 403，WebSocket 升级后双向转发；换成冒充者返回 502 `host key mismatch`，冒充者收不到任何请求。把核对改成恒通过后，两端测试都失败。
- [ ] 未实测：真实桌面/手机 UI 聊天、图片/视频/WebView；Android 设备运行；1000 条 webhook 性能；浏览器 R2b；iPhone 4G。原生测试不覆盖 Expo 桥接（`T3HostKeyModule`、`T3WebSocketModule`）和设备上的媒体栈。

## 改什么

新增一个能部署在 VPS 上的中转。中转只转发 TCP 字节，看不到内容：

```
手机 App / 桌面 App / 另一台主机            浏览器
   │  TLS 1.3（X25519MLKEM768）              │  TLS 1.3，系统 CA 校验
   │  核对配对时记下的主机公钥指纹            │  证书由 CAA 锁定的账号签发
   ▼                                          ▼
VPS ── 按 SNI 选主机，只转发字节 ──► 各主机主动拨出的连接池
                                       │
                                       ▼
            Mac mini / MacBook 在进程内用自己的私钥终止 TLS ──► Snow Code 服务端
```

- 每台主机（Mac mini、MacBook 等）有一把长期使用的 TLS 私钥，这把私钥就是主机的身份。私钥只在主机上。
- 扫码配对时，二维码里带上主机公钥的指纹。App 记下指纹，之后每次连接都核对，不符就断开。走 VPS、局域网还是 Tailscale 都按同一个规则。
- App 只认指纹，不信任 CA 和 DNS。所以只用 App 时，主机可以用自签证书。
- 浏览器没法核对指纹，所以继续用 v5 的做法：CA 证书，加 CAA 记录锁定签发账号。浏览器的保护比 App 弱一层，界面如实显示。
- 主机之间也核对指纹。Mac mini 的 agent 经 peer link 去 MacBook 干活时，走服务端的 Node 连接，同样核对。
- 一台 VPS 按 SNI 把连接分给不同主机。每台主机有自己的中转凭证。
- 后量子：TLS 1.3 的混合密钥协商 X25519MLKEM768。Node、Electron、Apple 的网络栈都默认启用（R0c 实测）。
- 主机主动拨出到 VPS，家里不用开端口，不依赖 Clerk 和 T3 Connect。

不在本计划内：只用 IP 的部署。多台主机按 SNI 分流需要主机名，所以第一期不做。另外，网页发件箱也暂缓，见文末。

## 为什么不照搬 Cindy

Cindy 的端到端加密在 agent-net V2：Rust 实现的 Noise IK，主要跑在 UDP 上，UDP 被封时走 443 的 WSS（`cindy/packages/agent-net-core/src/noise.rs:1-12`、`cindy/docs/agent-net-plan.md` 第 23 行）。它自己实现，是因为它做的是设备网，不是客户端连服务端：

- 任意两台设备都可能打洞直连，两边都没有域名，CA 签不了证书，只能由主人给每台设备签发证书（`cindy/docs/product-rules/agent-net.md`）。
- 它需要 UDP：打洞、Wi-Fi 切蜂窝不断线、大传输不堵交互（`cindy/docs/agent-net-plan.md`）。
- 它自己记录了代价：“打洞、拥塞控制、加密握手、网络切换都要自己实现并长期维护”（`agent-net-plan.md` 第 136 行）。

另外，Cindy 的自建中转走 V1 时不是端到端加密的，中转能读内容，只靠签名防伪造（`cindy/docs/self-hosted-relay-plan.md` §16.1）。设备自己的 V2 网络还在实验开关后面；跨账号分享强制只走 V2，不受开关限制（`cindy/docs/product-rules/agent-net.md` 第 137-138 行）。V2 没有后量子。

v6 起，App 和 Cindy V2 的信任根相同：主人自己的钥匙经二维码交给设备，不信任任何 CA 或 DNS。差别在加密层。我们用 TLS，后量子由 Apple、Chromium、Node 内置提供，不用在三个平台手写密码学。Cindy 用 Noise，目前没有后量子。

Snow Code 的客户端都连主机，本来就走 HTTPS 和 WebSocket，所以用 TLS。以后要做设备之间直连时再评估。

浏览器决定了它不能走应用层加密。网页的 JS 从哪里加载，哪里就是信任根。JS 经 VPS 自己的 TLS 送达时，被入侵的 VPS 可以直接改 JS，应用层通道随之失效。TLS 直通让 JS 也在主机的 TLS 里送达。托管网页模式（JS 来自静态站点）也能用，但要多信任静态站点一方，所以连中转时推荐用主机自己提供的网页。

## 安全模型

| 谁                        | 持有什么                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 每台主机                  | 自己的 TLS 私钥（P-256，长期不换），存服务端数据目录，权限 0600。开浏览器访问时，再加 Let's Encrypt 账号私钥           |
| VPS                       | 每台主机中转凭证的 SHA-256；它自己端点的证书。没有任何主机私钥                                                         |
| App（桌面、iOS、Android） | 配对时记下的每台主机的公钥指纹                                                                                         |
| 浏览器                    | 不存特殊钥匙，用系统 CA 校验证书                                                                                       |
| 域名 DNS                  | 只在开浏览器访问时需要 CAA 记录：`issue "letsencrypt.org; accounturi=<主机的账号 URI>; validationmethods=tls-alpn-01"` |

- **VPS 被入侵时，对 App 的影响**：读不到内容，也冒充不了主机。即使 DNS 和 CA 也同时失守，结论不变。R0c 实测：被入侵的中转用自签证书，或用“App 信任的 CA 误签的证书”冒充主机，核对指纹的 App 都在发出第一个字节前断开。只信 CA 的客户端被骗，中转拿到了它的 `Authorization` 头。
- **VPS 被入侵时，对浏览器的影响**：前提是 Let's Encrypt 遵守 CAA、你的 DNS 账号不被盗，下面列出了对应条件。VPS 能断网、能丢包，这一点对 App 和浏览器都一样。
- **配对那一刻是信任起点**：指纹靠二维码当面传递，或经已核对过的连接传递。配对链接经不可信渠道发送时，等于把信任交给了那个渠道。Cindy 也有同样的前提。
- **换钥匙**：主机私钥长期不换。续期 CA 证书时保留同一把私钥，指纹不变。主动换钥匙时，用旧钥匙签名交接给新钥匙，或者让所有 App 重新配对。
- **指纹是唯一的判断**：Electron 的 `setCertificateVerifyProc` 返回 0 时，会跳过证书链、主机名和有效期检查（R0c）。所以只对已配对的主机名按指纹判断，其他域名返回 -3，交回 Chromium 的默认校验。
- **本机转发器**：只绑定 127.0.0.1。每次启动生成随机路径令牌，同机其他 App 拿不到令牌就用不了转发器。每台主机单独一个端口，网页的同源隔离不受影响。
- **“现在截获、将来解密”**：密钥协商混入了 ML-KEM-768，挡得住。前提是客户端提供混合组。Android 的系统 TLS 目前不提供（Android 17 模拟器实测），Android App 的连接用的是经典组，设备列表如实标出。
- **`validationmethods`**（浏览器路径）：`accounturi` 已经让 VPS 签不出证书，这一项只是把签发方式限定为我们实际用的 TLS-ALPN-01，不多存任何密钥。不用 DNS-01，因为那要在主机上放 DNS API 令牌，主机被入侵时整个域名的 DNS 也跟着失守。
- **签名算法暂不换**：证书用 ECDSA P-256。签名只需要在握手当时不可伪造，等 TLS 生态支持 ML-DSA 证书再换。两端都是 Electron 时 Ed25519 证书握手失败（R0 实测），所以不用。
- **CAA 的设置顺序**（浏览器路径）：CAA 只在签发时检查，不会让已签出的证书失效。所以必须先在主机上建 ACME 账号、加好 CAA，最后才把域名指向 VPS。顺序反了，被入侵的 VPS 可以在空窗期签一张证书，之后冒充几个月。
- **显示“端到端加密”的条件**：
  - App：这条连接的指纹核对通过。
  - 浏览器：主机定期检查，下面三项都满足才显示，否则写“加密传输”：
    - 主机名是 A 或 AAAA 记录，不是 CNAME（CNAME 节点不能写 CAA）；
    - 按 CAA 树查找规则查到的记录只允许 Let's Encrypt，且带本机的 `accounturi`；
    - 证书透明日志（CT）里，这个主机名没有别的未过期证书，包括覆盖它的通配符证书。
- **浏览器防降级**：VPS 能自己开 80 端口，伪造 `http://` 页面。经中转的响应都带 HSTS；为中转域名生成的配对链接只用 `https:`；Origin 检查要比对协议，不只比对主机名（现在只比主机名，`apps/server/src/auth/EnvironmentAuth.ts:800-819`）。
- **cookie 隔离**：VPS 自己的端点要用另一个主机名。cookie 不区分端口，所以不能和主机共用主机名、只换端口。经 HTTPS 的会话 cookie 加 `__Host-` 前缀，挡住兄弟子域名写入的 cookie（现在的名字是 `t3_session_<…>`，`apps/server/src/auth/utils.ts`）。
- **只用 TLS 1.3**：中转路由设 `minVersion: "TLSv1.3"`。Node 默认还接受 TLS 1.2，而 1.2 没有后量子组。
- **中转连接按路由归类，不按 IP**：
  - 经隧道注入的连接没有 IP。现有代码按 IP 判断：打开 `privateNetworkOnly` 时，无 IP 的连接被直接断开（`apps/server/src/startupAccess.ts`）；关掉远程访问时，吊销要求 IP 存在（`apps/server/src/auth/EnvironmentAuth.ts:1845`）。
  - 所以中转连接在创建时打上 `relay` 路由标签，一律当远程处理，受远程访问开关管辖。
  - VPS 报来的客户端 IP 只用于显示和日志，不参与鉴权；报来的回环或内网地址直接丢弃。R0c 里中转看到的来源 IP 都是 Surge 代理的出口，MacBook 甚至显示成 VPS 自己的 IP。
  - 不能经本机回环端口转交连接。回环连接会被当成本机，服务端还会信任它的 `X-Forwarded-For`（`apps/server/src/auth/utils.ts:172-179`），客户端就能自报 IP。
- **webhook 可被伪造**：VPS 看得到 webhook 地址里的令牌，被入侵后能伪造 webhook，触发主机上的定时任务。经中转收到的 webhook，如果触发的任务会跑 agent，就必须配置第三方签名校验（服务端已有 `apps/server/src/scheduledTasks/webhookVerification.ts`）。签名密钥只在主机和第三方那里，VPS 拿不到。
- **可选加固**（浏览器路径）：父域名加 `issuewild ";"` 禁止签通配符证书；DNS 开 DNSSEC。通配符证书只能用 DNS 验证，VPS 做不到，所以这两项不是必需（推断，未测）。
- **webhook 不是端到端的**：GitHub 等第三方发来的本来就是明文，VPS 要暂存就必须能读。
- **端点被入侵**：端到端加密只保护传输。手机或主机本身被入侵时，它保护不了。

## 基线与分支

- 本计划在 `feat/vps-relay` 上做，工作树 `../t3code-vps-relay`，基于 `main`（`1328e6856a`）。
- 后续 PR 从 `feat/vps-relay` 开子分支，用 `git worktree add` 建在旁边。
- 不加 statev2 迁移。中转自己的状态放在中转的数据目录。
- 部署环境：你的域名加一台美国 VPS。

## PR 顺序与依赖

```
R0 ──► R0b（本机）──► R0c ──► R1 ──► R2 ──► R2a ──► R3（webhook 暂存）──► R4（部署）
                                         └──► R2b（浏览器路径，另需 R0b 真实环境）
```

App 路径全部串行：R2 要用 R1 的中转，R2a 要用 R2 的配对指纹，R3 要用 R2 的重连唤醒，R4 打包前面几项。R2b 只服务浏览器，排在 R2 之后，等 R0b 真实环境的 CAA 结论。

| PR  | 内容                                                                                                         | 依赖             | 允许改动的文件                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R0  | 原型：TLS 直通、进程内终止 TLS、后量子组                                                                     | 无               | 仓库外                                                                                                                                                                         |
| R0b | 本机部分已完成（arena）。真实环境只剩浏览器路径：CAA 拒签、经隧道签证书                                      | R0               | 仓库外                                                                                                                                                                         |
| R0c | 真实部署：多主机、指纹、中间人攻击、后量子、隧道形态、各客户端网络栈。已完成                                 | R0               | 仓库外                                                                                                                                                                         |
| R1  | 中转程序 `infra/vps-relay`：按 SNI 分给多台主机，预建连接池                                                  | R0c              | infra/vps-relay/**（新）、pnpm-workspace.yaml                                                                                                                                  |
| R2  | 服务端接入（App 路径）：主机私钥、拨出和连接池、进程内终止 TLS、配对载荷带指纹、中转连接归为远程、后量子状态 | R1               | apps/server/src/relay/**、apps/server/src/auth/**、apps/server/src/startupAccess.ts、packages/contracts/src/settings.ts、packages/shared/src/remote.ts、apps/web 设置页与 i18n |
| R2a | 客户端核对指纹：桌面、手机主连接、手机本机转发器、peer link                                                  | R2               | apps/desktop/src/**、apps/mobile/modules/**、apps/mobile/src/**、packages/client-runtime/src/**、apps/server/src/peer/**                                                       |
| R2b | 浏览器路径：签证书和续期、CAA 检查、HSTS、`__Host-`、Origin 比对协议                                         | R2、R0b 真实环境 | apps/server/src/relay/**、apps/server/src/auth/**、apps/web 设置页与 i18n                                                                                                      |
| R3  | webhook 暂存与重连唤醒                                                                                       | R2               | infra/vps-relay/src/hooks/**、apps/server/src/relay/HeldHooksWaker.ts                                                                                                          |
| R4  | 部署：Docker、一条命令的安装脚本、用户文档                                                                   | R3               | infra/vps-relay/Dockerfile、docker-compose.yml、docs/user/self-hosted-relay.md                                                                                                 |

## R0 原型

### 已完成（2026-12-04）

原型在仓库外 `/Users/snowyy/Code/.snowcode-plans/r0-tls-passthrough/`，三个文件共 73 行：VPS（`relay.mjs`）、Mac mini（`agent.mjs`）、客户端（`client.mjs`），全部跑在本机回环上。

- [x] 进程内终止 TLS：VPS 只转发字节；Mac mini 把隧道里的字节流交给 `tls.TLSSocket`，再交给同一个 HTTP 服务。WebSocket 回显正常。
- [x] 后量子：直连和经中转协商到的都是 `X25519MLKEM768`（Node 26.14.0，两端默认配置）。
- [x] 桌面 App 带的服务端：桌面端用 Electron 自带的 Node 跑服务端（`ELECTRON_RUN_AS_NODE=1`，`apps/desktop/src/backend/DesktopBackendConfiguration.ts:578`），TLS 是 BoringSSL。用 Electron 44.10.1（Node 24.22.1）做服务端，客户端是 Node 26 或 Electron，协商到的都是 `X25519MLKEM768`。
- [x] 证书算法：两端都是 Electron 时，Ed25519 证书握手失败，P-256 正常。
- [x] 冒充：换一把钥匙冒充 Mac mini 会被识破。
- [x] 错误凭证：中转返回 401。
- [x] 处理开销（本机回环，3 次）：64 B 往返 p50 直连 0.037–0.039 ms，经中转 0.073–0.074 ms；1 MiB 往返 p50 直连 1.25–1.40 ms，经中转 1.63–1.99 ms。只反映中转进程的开销，不反映真实网络。

### R0b 本机部分（arena，2026-12-04）

三个模型各自独立设计，都选 TLS 直通；核验员重跑了它们的探针，结果都复现。备忘录和探针在仓库外 `/Users/snowyy/Code/.snowcode-plans/arena-relay-arch/`。

- [x] 后量子状态：Node 服务端拿不到协商组；Mac mini 解析自己发出的 ServerHello 能读出来（`0x11EC` 是 X25519MLKEM768），TLS 1.2 和 HelloRetryRequest 也读对。客户端只先发 X25519 份额、但列了混合组时，Node 26 要求重发，最后仍是 X25519MLKEM768
- [x] 签证书与正常流量共用 443：Mac mini 先读 ClientHello 的 ALPN，`acme-tls/1` 拿验证证书，其他握手拿正式证书。验证方是按 RFC 8737 写的替身，不是 Let's Encrypt
- [x] 拆开的 ClientHello：1611 字节的后量子 ClientHello 拆成 27 段，预读、按 SNI 分流和握手都成功
- [x] 只收 TLS 1.3：只会 TLS 1.2 的客户端被拒
- [x] 各平台后量子（本机）：Chrome 158，macOS 27.2 和 iOS 26.4 模拟器上的 URLSession 与 URLSessionWebSocketTask，都是 X25519MLKEM768。CFStream 只有 TLS 1.2。Android 17 模拟器的系统 TLS 只有 X25519、P-256、P-384
- [x] iOS 影响面：主 RPC 走原生 `T3WebSocket`（URLSessionWebSocketTask）；预览流和设备流跑在 WKWebView 里；语音流手机端不调用。只有缺 `T3WebSocket` 原生模块的旧开发版会回退到 CFStream（`apps/mobile/src/native/nativeWebSocket.ios.ts:189-193`），重新编译即可
- [x] 回环转交的危害：见安全模型“中转连接按路由归类”

### R0b 真实环境（只剩浏览器路径）

- [ ] 依赖：一条测试子域名；VPS 的 443 端口。megabox 的 443 和 80 已被 nginx 占用，要么换一台 VPS，要么让现有 nginx 按 SNI 分流（改它的配置要你同意）。现在有 `install.sh --behind-nginx` 加 `infra/vps-relay/nginx/` 的 stream 示例，改法见 `infra/vps-relay/README.md`
- [ ] **CAA（第一项）**：给测试子域名加 CAA 后，换一个 ACME 账号向 Let's Encrypt staging 申请会被拒。这条不成立，浏览器路径就不成立
- [ ] 经隧道签证书：主机用 TLS-ALPN-01 经 VPS 的 443 直通拿到 staging 证书，VPS 全程只转发字节
- [ ] 设置耗时：从零开始（建 ACME 账号、加 CAA、等 DNS 生效、签证书）到浏览器连上，记录实际用时和卡点

### R0c 真实部署（2026-12-04）

测试程序在仓库外 `/Users/snowyy/Code/.snowcode-plans/r0c-real-deploy/`（`relay.mjs`、`host.mjs`、`client.mjs`、`fwd.mjs`、`electron/`、`apple/`，日志在 `results/`）。中转跑在 megabox（美国洛杉矶），用 28443 到 28447 这几个空闲端口。Mac mini 和 MacBook 各当一台主机，主动拨出。客户端分布在 MacBook、Mac mini、bwhnl、netcup 四处。测完已停掉所有进程，删掉了远程目录。

- [x] 多主机：四个来源连两台主机，全部按 SNI 到达正确的主机，指纹全部核对通过。不存在的主机名在 TLS 建立前被断开
- [x] 中转看不到内容：中转机上没有主机私钥。157 条连接日志只有 SNI、字节数、耗时、ClientHello 大小这类元数据
- [x] 中间人攻击：被入侵的中转用自签证书，或用“客户端信任的 CA 误签的证书”冒充 Mac mini。核对指纹的客户端（MacBook 本机、netcup）都在发出第一个字节前断开，中转日志里没有明文。只信 CA 的客户端被骗，中转记下了 `Authorization: Bearer …` 和每个请求
- [x] 后量子：全部是 X25519MLKEM768。覆盖 Node 26、bwhnl 上的 Node 20（用 Debian 系统的 OpenSSL 3.5）、Electron 44、macOS 和 iOS 26.4 模拟器的 NWConnection、URLSession、URLSessionWebSocketTask，以及 macOS 的 WKWebView。约 1.5 KB 的 ClientHello 走真实路径到达中转时都是一段；分段重组在 R0b 本机测过
- [x] 延迟：经中转的往返约等于两段网络往返之和，没有看到额外开销。例如 bwhnl→Mac mini p50 275 ms，其中 bwhnl 到 VPS 的 TCP 建连 131 ms
- [x] 吞吐：达到瓶颈那段网络的 77% 到 90%。netcup→Mac mini 4.57 MB/s，最慢一段 5.05 MB/s；bwhnl→Mac mini 3.89 MB/s。MacBook 自己经 Surge 的网络很慢，下载 1.59 MB/s，上传 0.1 MB/s，与中转无关
- [x] 隧道形态：用到预建连接时，新连接 750 ms 拿到第一个响应；需要现建隧道时 1180 ms，多出的约 430 ms 是主机到 VPS 之间多一次 TCP 加 TLS 握手。容量 2 的连接池遇到 6 个同时打开的连接，有 4 个落到现建。结论：用预建连接池，容量要盖住浏览器的并发
- [x] 桌面 Electron：`setCertificateVerifyProc` 按指纹判断，经真实中转打开测试页，fetch、图片、WebSocket、音频、视频五项全部成功。换错指纹、连恶意中转、不加回调，都在加载主文档时失败。回调每次运行只被调用一次，推断是 Chromium 缓存了校验结果（未单独验证）；换了证书的恶意中转仍触发回调并被拒
- [x] Apple：NWConnection（经真实中转）、URLSession、URLSessionWebSocketTask 都能按指纹核对，macOS 和 iOS 26.4 模拟器结果相同。macOS 的 WKWebView 由导航代理核对指纹，五项全部成功，视频也包括在内
- [x] **问题：AVFoundation 不能按指纹核对**。直接请求 https 时，`resourceLoader(_:shouldWaitForResponseTo:)` 一次都没被调用，自签证书报 -1202。macOS 和 iOS 模拟器结果相同。expo-video 和 expo-audio 在 iOS 上都用它
- [x] **修法验证：App 内本机转发器**。播放器用 http 连 127.0.0.1，转发器核对指纹后，经中转用 TLS 连到主机。macOS 和 iOS 模拟器上，AVPlayer 都加载成功（时长 3.0 s，可播放）。主机日志显示 `AppleCoreMedia (iPhone)` 发来的分段请求，经中转到达，协商出 X25519MLKEM768。手机 App 的 ATS 已允许 http（`apps/mobile/app.config.ts:277`）。现有代码有同样的模式：`apps/mobile/modules/t3-preview-tunnel` 在 127.0.0.1 上用 NWListener 开了一个 SOCKS5 监听
- [x] 断线恢复：中转重启后，两台主机约 1.5 s 内自动重连。主机下线时，客户端在 TLS 建立前被断开
- [ ] 没测：Android（模拟器和真机）；iOS App 里的 WKWebView（探针需要 App 包，macOS 的 WebKit 已测）；iPhone 真机走 4G；浏览器路径（见 R0b 真实环境）

## 各 PR 的勾选项

### R1 中转程序

- [ ] 依赖：R0c
- [ ] 改动：
  - `infra/vps-relay` 做成 Node 单文件打包。
  - 主机凭证认证：中转只存 SHA-256，用专用的 `SnowRelay` scheme，拒绝 Bearer。每台主机一个凭证，凭证只能注册自己的主机名。
  - 预读 ClientHello，按 SNI 选主机，之后只转发字节。
  - 主机预建连接池：池里有空闲连接就直接用；池空了，经控制连接通知主机现拨一条，并补满池。
  - VPS 自己的端点用它自己的证书（另一个子域名）。
  - “打开连接”消息带上客户端 IP，只供显示。
  - 每条流各自有背压。限制等主机接走的连接数和等待时间，超出就关闭。
- [ ] 结果：两台主机经同一个中转被各自的客户端连上，TLS 握手和 WebSocket 收发正常
- [ ] 单元：凭证只存哈希；错误凭证、Bearer 头、拿别人凭证注册都被拒；主机离线时客户端连接立即关闭；一个客户端断开不影响其他连接；等待中的连接超数或超时被关闭；SNI 分流，含分段的 ClientHello；连接池用完后现拨并补池
- [ ] 实测：部署到你的 VPS，两台主机从家里拨出，手机经 4G 连上
- [ ] 性能：先测两段往返作为基线（手机到 VPS、主机到 VPS），再测一轮聊天的端到端延迟。超出两段往返之和 20 ms 判失败。R0c 的数字可作参照

### R2 服务端接入（App 路径）

- [ ] 依赖：R1
- [ ] 改动：
  - 设置里填中转地址、凭证和主机名。服务端拨出、维护连接池、自动重连。
  - 生成并保存长期 TLS 私钥，重启后不变。没有 CA 证书时用自签证书。
  - 隧道里的字节在进程内终止 TLS，只接受 TLS 1.3。
  - 配对二维码和配对链接带上公钥指纹和中转的 `https://` 地址（`packages/shared/src/remote.ts`）。
  - 中转连接打 `relay` 路由标签、归为远程，VPS 报来的 IP 只供显示。
  - 按 ServerHello 记录每条连接是否用了后量子，设备列表显示。
- [ ] 结果：设置填好后，用 Node 客户端核对指纹，能经中转配对并完成一轮聊天
- [ ] 单元：设置的解析与校验；断线后按退避重连；重启后私钥和指纹不变；配对载荷的编码和解析
- [ ] 反面：TLS 1.2 客户端被拒；打开 `privateNetworkOnly` 时中转连接照常放行，仍要求凭据（「只限内网」只管直连端口，不含中继；要彻底断外网须把中继也关掉）；受管策略不允许远程客户端时中转被拒，界面说明原因；关掉远程访问时中转会话被吊销；中转连接从不被当成本机；VPS 报回环 IP、客户端自带 `X-Forwarded-For` 都不改变鉴权结果和记录的 IP
- [ ] 性能：服务端空闲时的 CPU 和内存，对比关掉中转时
- [ ] 交互改动，合并前等你看过

### R2a 客户端核对指纹

- [ ] 依赖：R2
- [ ] 改动：
  - client-runtime 保存每台主机的指纹，随环境一起存。
  - 桌面：`session.setCertificateVerifyProc` 只对已配对的主机名按指纹判断，其他主机名返回 -3。
  - iOS：`T3WebSocket` 的 URLSession 代理按指纹判断（`apps/mobile/modules/t3-web-socket/ios/T3WebSocketModule.swift`）；fetch 也要走能核对指纹的通道。
  - Android：主连接用 OkHttp，按指纹校验。
  - 手机本机转发器，沿用 `t3-preview-tunnel` 的 NWListener 做法：只绑 127.0.0.1，每次启动随机路径令牌，每台主机一个端口，支持 Range 和 WebSocket 升级。图片、视频、音频、WebView 里指向主机的地址都改写到转发器。
  - peer link：服务端的 Node 客户端按指纹判断（`apps/server/src/peer/**`）。
- [ ] 结果：重放 R0c 的攻击，用自签证书或客户端信任的 CA 误签的证书冒充主机，桌面、iOS、Android 都在发出第一个字节前断开
- [ ] 反面：指纹不符时界面提示重新配对，不静默重试；没有令牌的请求访问转发器被拒；未配对的主机名仍走系统默认校验
- [ ] 实测：test-t3-app 在桌面端经中转聊天、看图片和预览；test-t3-mobile 在 iOS 和 Android 模拟器上经中转聊天，图片、视频、音频、WebView 都能打开
- [ ] 交互改动，合并前等你看过

### R2b 浏览器路径

- [ ] 依赖：R2、R0b 真实环境
- [ ] 改动：
  - 生成并保存 ACME 账号。经隧道用 TLS-ALPN-01 签证书，续期时间按 ACME 的 ARI，失败按退避重试，续期保留同一把私钥，指纹不变。
  - 设置页按安全模型的顺序引导：先建账号、加 CAA，最后指向 VPS。生成 CAA 记录给你复制，并定期检查“端到端加密”的三项条件。
  - 经中转的响应带 HSTS，会话 cookie 用 `__Host-` 前缀，Origin 检查比对协议。
- [ ] 结果：CAA 生效后，浏览器能用 `https://<主机名>` 配对和聊天，界面显示“端到端加密”
- [ ] 单元：续期调度；CAA 记录的生成与查询结果判断
- [ ] 反面：主机名是 CNAME、CAA 缺失或账号不符、CT 里有别的证书时，只显示“加密传输”；Origin 协议不符被拒
- [ ] 实测：test-t3-app 在浏览器里走完设置、CAA 检查、配对和一轮聊天
- [ ] 交互改动，合并前等你看过

### R3 webhook 暂存

- [ ] 依赖：R2
- [ ] 改动：webhook 发到 VPS 自己的端点；移植 `infra/relay/src/hooks/HookInboxStore.ts` 的 SQL 和重试节奏，用进程内调度器代替 Durable Object 的 alarm；主机重连时唤醒（参考 `apps/server/src/relay/HeldHooksWaker.ts`）；经中转送达的 webhook 必须通过第三方签名校验才触发任务
- [ ] 结果：主机离线时 webhook 返回 202；上线后按顺序送达
- [ ] 单元：上限（1000 条 / 每 hook 100 条 / 50 MiB / 24 h）；过期；重试节奏；按 seq 顺序；送达后删除；进程重启后继续投递；没配签名校验或签名不对时不触发任务
- [ ] 实测：停掉主机，发 5 个 webhook，再启动。5 个按顺序各到一次（服务端用 `relay:<deliveryId>` 去重）
- [ ] 性能：暂存 1000 条的写入和清空耗时

### R4 部署

- [ ] 依赖：R3
- [ ] 改动：Docker 镜像、docker-compose、一条命令的安装脚本、用户文档
- [ ] 实测：在一台干净的 Linux 主机上按文档从零部署，手机经中转连上，webhook 暂存可用

## 已定（2026-12-04）

- 架构：TLS 直通，不自写加密协议。App 认配对时记下的主机公钥指纹，不信任 CA 和 DNS；浏览器用 CA 证书，加 CAA 锁定签发账号。arena 选定 TLS 直通，R0c 在真实机器上验证了指纹这一层。
- 指纹核对第一期就做，替换 v5 的“放第二期”。手机上不能核对指纹的网络栈（AVFoundation）走 App 内本机转发器（R0c 验证）。
- 多主机：一台 VPS 按 SNI 服务多台主机，每台主机有自己的私钥和中转凭证。主机之间的 peer link 也核对指纹。
- 隧道形态：预建连接池，池空了再现拨。
- 签证书（浏览器路径）：TLS-ALPN-01 经隧道完成，CAA 写 `validationmethods=tls-alpn-01`。主机上不放 DNS API 令牌。
- 浏览器：支持。保护比 App 弱一层，要多信任 Let's Encrypt 和你的 DNS 账号，界面如实显示。推荐用主机自己提供的网页。
- Android：系统 TLS 暂无后量子，设备列表显示“经典”。打包新版 Conscrypt 以后再评估。
- 部署：第一期做 Docker 加一条命令的脚本（R4），App 内 SSH 一键部署放第二期。
- 后量子：不做“只接受后量子”的开关。能用就用，不能用就退回经典组，设备列表显示每台设备用的是哪种。
- 部署环境：你的域名加一台美国 VPS，不涉及大陆备案。只用 IP 的部署第一期不做。

## 尚未证明

- 浏览器路径：CAA 拒绝别的账号；经隧道向真实的 Let's Encrypt 签证书（R0b 真实环境）。
- Android：指纹核对、本机转发器、媒体栈和 WebView，模拟器和真机都没测。
- iOS App 里的 WKWebView 和真机：探针需要 App 包，R0c 只测了 macOS 的 WebKit。
- 本机转发器承载 WebView：同源隔离和 WebSocket 升级只在设计上成立，没测。
- iPhone 真机走 4G 的延迟和后量子。
- Android 打包新版 Conscrypt 能否拿到后量子（以后）。

## 暂缓：网页发件箱

网页和桌面端断线时，发出的消息直接丢弃，只提示“Not connected: message not sent”（apps/web/src/components/chat/useComposerSend.ts）。手机端已有发件箱（apps/mobile/src/state/thread-outbox*.ts、threadOutboxDelivery.ts）。

暂缓的原因：

- 桌面端连本机服务端，几乎不断线。真正会断线的是浏览器远程连接，这要等中转建好、实际使用后再判断是否痛点。
- 手机端投递逻辑（threadOutboxDelivery.ts，约 1600 行）依赖手机的对话框、i18n、atom 和附件上传，整体搬进 client-runtime 是大重构。

重启时缩小范围：只把纯逻辑的模型（thread-outbox-model.ts）和存储接口搬进 client-runtime，投递逻辑留在各端。网页附件在发送时才上传 dataUrl（packages/client-runtime/src/operations/commands.ts），届时先决定离线时是否允许带附件。
