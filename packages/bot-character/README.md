# @t3tools/bot-character

Snow Code 的 Bot 角色动画引擎：纯 TypeScript 核心，web 和 mobile 共用。它会替换 `private/character` 里的私有引擎。

当前是第 1 阶段：引擎、单测和预览页已经完成，还没有接入 app。旧引擎原样保留。

## 1. 设计依据

下面只记结论。「已核实」表示链接打开过，内容与描述一致。

| 来源                                                                                    | 链接                                                                            | 核实                   | 结论用在哪里                                                                                                            |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Duolingo：角色口型与 Rive 状态机                                                        | https://blog.duolingo.com/world-character-visemes                               | 已核实                 | 身体和嘴是两套独立状态，在运行时组合，不为每种组合单独做动画。这里的表情刻度与动作通道也分开，各自叠加。                |
| Rive 案例：Duolingo Lily 视频通话                                                       | https://rive.app/blog/duolingo-s-ai-powered-video-call-brings-lily-to-life      | 已核实                 | 用少量可组合的部件，由输入驱动出大量自然动作。所以状态是数据表，不是一帧帧写死的动画。                                  |
| Rive 状态机文档                                                                         | https://rive.app/docs/editor/state-machine                                      | 已核实                 | 状态、带退出时间的过渡、可同时播放的图层。这里也是分层：状态循环、事件反应、小动作和注意力叠在一起。                    |
| ARKit 面部 blend shape                                                                  | https://developer.apple.com/documentation/arkit/arfaceanchor/blendshapelocation | 只核实了标题           | 把脸拆成若干独立的 0 到 1 系数。`FaceParams` 就是这种拆法的极简版。                                                     |
| Paul Ekman：FACS 面部动作编码                                                           | https://www.paulekman.com/facial-action-coding-system/                          | 已核实                 | FACS 描述的是肌肉动作，不是情绪名称。这里也一样：情绪名称只是刻度空间里的一个点，名称和刻度分两层。                     |
| GDC 2017：Cozmo 的动画管线（Anki）                                                      | https://gdcvault.com/play/1024488/Cozmo-Animation-Pipeline-for-a                | 已核实                 | 只靠一对眼睛的角色，表现力来自眼睛形状、视线和身体动作的配合。Lumi 也只有眼睛，所以眼睛刻度做得最细，嘴只在需要时出现。 |
| Chang & Ungar 1993，《Animation: From Cartoons to the User Interface》                  | DOI 10.1145/168642.168647                                                       | 未核实（ACM 页面 403） | 迪士尼动画原则在界面里的用法：缓入缓出、预备动作、跟随动作。                                                            |
| Lasseter 1987，《Principles of Traditional Animation Applied to 3D Computer Animation》 | DOI 10.1145/37401.37407                                                         | 未核实（ACM 页面 403） | 十二原则：挤压与拉伸、预备动作、跟随与重叠、慢入慢出、弧线运动、次要动作。                                              |
| Apple HIG：动效                                                                         | https://developer.apple.com/design/human-interface-guidelines/motion            | 只核实了标题           | 动效不能是传达信息的唯一手段。所以减少动态效果时，图形静态显示，状态信息不丢。                                          |

迪士尼原则落在下面这些地方：

- **预备动作**：每次跳起前先压扁，变成图形前先缩一下并眯眼，移交前先往反方向蓄力。
- **挤压与拉伸**：`stretch` 通道保持体积不变，起跳时拉长，落地时压扁。
- **跟随与重叠**：通道和画面之间隔着欠阻尼弹簧，停下时会晃几下（余震）。脸比身体慢半拍，跳起时眼睛先往下沉。视线由眼睛带头，身体随后才转过去。
- **缓入缓出**：每个关键帧都带缓动曲线。落地和锤击用后段加速的 `snap`，弹出用带回弹的 `back`。
- **次要动作**：工作时有呼吸，打字时跟着点头，快速大幅度跳视时眨一下眼。

## 2. 角色与造型

**Lumi 一比一**：`blob / blue` 静止时和 app 里现在的 Lumi 一样。尺寸、角度、位置和色值都是从旧引擎渲染出的像素量出来的（`preview/compare.ts`），没有读它的代码或数据。

- 身体是平涂的正圆，直径占画布的 60%，居中。没有渐变，也没有影子。
- 颜色是 rgb(16 132 254)，即 OKLCH(0.624 0.204 255.6)。
- 眼睛是两只镂空的胶囊，透出页面背景。两只都斜 −35.5°。左眼直径 0.248、长 0.548（以身体半径为单位）。右眼长度相同，宽度乘 0.646，像 3/4 侧脸朝右上方看。
- 嘴和脸红平时不出现，只在有情绪反应时才出现。

**新设计（非照搬）**：

- **身体**：6 种，都由一个参数化公式生成，参数包括超椭圆指数、底部加宽、顶部收尖和波瓣（blob 取正圆）：`blob`、`bun`、`pillar`、`pebble`、`puff`、`gumdrop`。脚底统一站在 y = 1，所有动作都以这个「身体空间」为单位。
- **颜色**：9 种，在 OKLCH 里选色，保证各颜色视觉轻重接近，超出 sRGB 时降低彩度。每种颜色推导出 6 个色调：body、light、shade、ink、paper、blush。图形细节只引用色调名，不写死颜色值。只有 blue 是量出来的，所以它比其他颜色更饱和。
- **旧配置兼容**：`migrateLook` 按名字把旧 id 映射到最接近的新造型，比如 `capsule → pillar`、`magenta → pink`。不认识的 id 回落到 `blob / blue`。

## 3. 表情系统

眼睛和嘴是从身体上镂空的洞（SVG mask），页面背景从洞里透出来；脸红是叠在上面的颜色。每个身体用 `FaceSeat` 给出脸的中心、眼睛的大小，以及两只眼各自的位置、角度和宽度，所以 3/4 侧脸和正脸用的是同一套代码。眼睛跟着视线移动时，会被限制在身体里面，不会把轮廓咬出缺口。

脸由 11 个独立刻度组成（`src/face.ts`）：

| 刻度                                 | 作用                                                       |
| ------------------------------------ | ---------------------------------------------------------- |
| `open`                               | 眼睛高度：0 闭眼，1 是静止时的胶囊，大于 1 睁大            |
| `smile`                              | 下眼睑往上推，形成笑眼弧                                   |
| `squint`                             | 上眼睑压低、变平                                           |
| `tilt`                               | 正值：眼睛内侧往下斜（坚定、用力）；负值：往上外斜（担心） |
| `size` / `asym`                      | 眼睛整体大小；一大一小，看起来像挑眉                       |
| `mouth` / `mouthOpen` / `mouthWidth` | 嘴的弧度、张开程度、宽度；张开时是圆的「o」，不是尖角      |
| `mouthAlpha`                         | 嘴的可见度。默认的脸没有嘴，只有表情需要时才出现，保持克制 |
| `blush`                              | 脸红，只在 44px 以上画                                     |

预设了 20 种表情：neutral、content、happy、joyful、relieved、proud、focused、scanning、determined、effort、curious、pondering、surprised、attentive、hopeful、listening、worried、sad、wince、sleepy。切换时逐个刻度插值，用 0.28 秒淡入淡出。眨眼是单独的 `lids` 通道，叠加在任何表情上。

克制规则：没有汗滴、星星、Zzz 这类贴纸元素，情绪全部靠眼睛形状、嘴、身体姿态和节奏来表达。

## 4. 动作系统

- **通道**（`src/motion.ts`）：`x`、`y`、`rot`、`stretch`、`scale`、`lids`、`gx`、`gy`、`turn`、`morph`。每层输出的都是偏移量，最后相加。
- **图层**（从下到上）：状态的基础姿态 → 开始片段 → 进行循环 → 图形循环 → 上一状态的结束片段（与新状态重叠） → 小动作 → 事件反应 → 注意力。
- **弹簧**：`x`、`y`、`rot`、`stretch`、`scale`、`turn` 各配一个欠阻尼弹簧，负责惯性和停下后的余震。视线弹簧有两档：跳视时 16Hz，追随时 4.5Hz。
- **重叠动作**：横向速度会让身体倾斜（skewX），纵向速度让脸滞后。
- **呼吸**：工作状态里一直有轻微的呼吸起伏。
- **省电**：带 `rest` 的状态到时间后会静下来，弹簧收敛后 `animating` 变成 false，宿主就停止重绘。之后每 3 到 8 秒做一次小动作，比如眨眼、瞟一眼或叹口气。忙碌时最多 30fps，页面不可见时暂停。待机不会每帧都重绘，这是仓库规则，也是渲染器契约要求的，所以待机时不持续呼吸，只偶尔叹一口气。

## 5. 每个状态的情绪变化

开始：进入状态时播放的片段。进行：循环动作、图形循环和随时间变化的表情。结束：离开时播放，与下一个状态的开始重叠。

| 状态                          | 开始                          | 进行                                                   | 结束                   | 表情随时间                                       | 图形     |
| ----------------------------- | ----------------------------- | ------------------------------------------------------ | ---------------------- | ------------------------------------------------ | -------- |
| idle 待机                     | 轻轻落定                      | 1.4 秒后静止，之后只做小动作                           | —                      | 保留上一个表情 → 1.2s neutral                    | —        |
| thinking 思考                 | 下蹲后抬头往上看              | 慢慢摇晃，视线在上方几个点之间跳                       | 「啊哈」轻轻一跳，眨眼 | curious → 3s pondering → 9s focused              | —        |
| working 工作                  | 「开工」：压扁后弹起          | 有节奏地小跳，看向下方                                 | 放松，眨眼             | focused → 6s determined                          | —        |
| browsing 浏览网页             | 开工                          | 身体时左右张望；图形时经线转动                         | 放松                   | curious → scanning                               | 地球仪   |
| searching 搜索                | 开工                          | 身体时左右扫视；图形时放大镜画小圈，眼睛透过镜片看     | 放松                   | focused → determined                             | 放大镜   |
| reading 读文件                | 开工                          | 眼睛沿着行扫，扫完一行跳回行首；图形时正在读的那行变深 | 放松                   | scanning                                         | 打开的书 |
| viewing 看图片                | 开工                          | 身体前倾，眼睛睁大                                     | 放松                   | attentive → curious                              | 风景画框 |
| editing 改文件                | 开工                          | 写一下点一下头；图形时铅笔涂写                         | 放松                   | focused → determined                             | 铅笔     |
| testing 跑测试                | 开工                          | 小幅踮脚等待；图形时液体晃动、冒气泡，眼睛在液体里     | 放松                   | focused → 5s hopeful                             | 烧瓶     |
| building 构建                 | 开工                          | 用力起伏；图形时锤子慢抬快砸，落下后回弹               | 放松                   | determined → effort                              | 锤子     |
| committing 提交               | 开工                          | 定期点头；图形时一个点沿线滑进提交节点                 | 放松                   | focused → proud                                  | 提交节点 |
| operating 操作设备            | 开工                          | 低头看；图形时眼睛在手机屏幕上，点击处有波纹           | 放松                   | focused                                          | 手机     |
| delegating 派活               | 开工                          | 看向一侧；图形时纸飞机飞出去再回来                     | 放松                   | determined → content                             | 纸飞机   |
| recalling 回忆                | 抬头                          | 往左上方看，时不时露出「想起来了」的表情               | 啊哈                   | pondering → curious → pondering                  | —        |
| remembering 记住              | 开工                          | 低头记三下，抬头满意                                   | 放松                   | focused，每轮末尾 proud                          | —        |
| consulting 咨询               | 歪头侧身                      | 侧耳听，偶尔点头                                       | 放松                   | listening                                        | —        |
| handingOff 移交               | 往反方向蓄力，再推出去        | 2.2 秒后静止，表情满意                                 | 放松                   | determined → happy → content                     | —        |
| needsApproval 等批准          | 跳一下，看向你                | 轻轻起伏，5 秒后静止，之后偶尔跳两下催你               | 落定                   | hopeful                                          | —        |
| needsAnswer 等回答            | 歪头                          | 5 秒后静止，之后偶尔换边歪头并眨眼                     | 落定                   | curious → 2.5s attentive                         | —        |
| failed 失败                   | 皱脸，被撞得发抖，然后泄气    | 垂头静止，偶尔叹气                                     | 落定                   | wince → sad                                      | —        |
| arrived 开工（过渡，1.6 秒）  | 蓄力 → 跳起 → 落地压扁 → 余震 | —                                                      | —                      | surprised → determined                           | —        |
| finished 完成（过渡，1.6 秒） | 小跳，左右扭一下              | —                                                      | —                      | joyful → content（进入待机后再慢慢回到 neutral） | —        |

## 6. 事件反应

用 `react(event)` 叠加在当前状态上，结束后表情会再停留一会儿。

| 事件                    | 动作                                                    | 表情                | 之后停留                                     |
| ----------------------- | ------------------------------------------------------- | ------------------- | -------------------------------------------- |
| testPassed 测试通过     | 呼一口气（先压扁），再轻轻一蹦                          | relieved → happy    | content 2 秒                                 |
| testFailed 测试失败     | 往后一缩，左右抖，皱脸                                  | wince → worried     | worried 2.5 秒                               |
| resultReturned 结果回来 | 一激灵，跳一下（看向哪边由 app 上报的 notice 位置决定） | surprised → content | content 1.5 秒；如果正在显示图形，先变回身体 |
| userReplied 用户回复    | 变回身体，看着你凑近一点，眨一下眼                      | attentive → content | —                                            |
| wake（内部用）          | 惊醒一跳，左右扭一下打招呼                              | surprised → happy   | —                                            |

## 7. 图形系统

- 每个图形是一个 `GlyphSpec`（`src/glyphRegistry.ts`），包括：一条闭合轮廓（身体会变形成这个形状）、几笔细节、可选的眼睛位置，以及显示期间的附加动作。
- 变形方法：身体和图形的轮廓都按弧长重采样成 72 个点，再找一个点序错位，使两组对应点距离最小，然后逐点插值。所以任何简单闭合轮廓都能变形，不要求两个形状点数相同。
- 细节在变形完成 55% 后淡入；32px 时线条加粗，并减少到一两笔。
- 有眼睛位置的图形（放大镜、烧瓶、手机，大尺寸时还有锤子和提交节点）会把眼睛带过去，Lumi 变成图形时还认得出是它。眼睛是镂空的，所以眼睛下面的细节（镜片、液体、圆孔、屏幕）用 shade 色调，不用 paper，否则浅色背景下眼睛会消失。
- **扩展**：`registerGlyph({ id, outline, details, eyes?, motion? })`，然后在状态表里写 `glyph: id`，不用改引擎核心。单测里有一条专门验证：从外部替换一个图形后，画面跟着变。

## 8. 注意力系统

角色会自己决定看哪里。app 只上报「发生了什么、在哪里」，不读取输入内容和消息内容，也不直接控制眼睛。

**接口**

```ts
// web：一处上报，页面上所有角色都会收到
reportAttention({ id?, kind, point? | rect?, to?, priority?, ttl? });
releaseAttention(id);
reportPresence(present);
// 单个角色
handle.attend(target); character.attend(target); player.attend(target);
```

鼠标移动、鼠标悬停在头像上、窗口获得或失去焦点、页面可见性，这几样 web 适配层会自己监听，app 不用上报。

**怎么选目标**

- 分数 = 优先级 × 新鲜度 × 兴趣。新鲜度从最近一次上报或移动开始衰减（1.5 秒），兴趣在看了 2.2 秒后开始下降。
- 同一时刻只看一个目标。一个目标至少看 0.45 秒；新目标的分数要高出 20% 才会换过去。优先级高出 30 以上的目标（比如批准卡片）可以立刻打断。
- 看腻了就移开，瞟一眼别处，然后把视线还给状态本身。看腻的目标在它移动或再次上报之前，不会被重新选中。
- 忙碌状态有「专注门槛」（45）：鼠标、滚动这类低优先级的事拉不走它的视线，批准、提问、通知可以。

**怎么看**

- 换目标时眼睛快速跳视；同一个目标在移动时（鼠标、发送的消息、流式输出的文字），眼睛平滑追随。
- 目标偏离较远时，身体也跟着转（`turn`），而且比眼睛慢半拍。
- 大幅度跳视时顺带眨眼。

**优先级表**

| kind                      | 优先级 | 失效时间       | 行为                                                        |
| ------------------------- | ------ | -------------- | ----------------------------------------------------------- |
| prompt 批准/提问卡片      | 90     | 释放前一直有效 | 看卡片 1.7 秒，再回头看你 0.9 秒，循环                      |
| drop 拖文件进来           | 80     | 0.8s           | 看放置区，情绪 excited                                      |
| hoverSelf 鼠标停在头像上  | 75     | 离开前一直有效 | 看着你，前 1.6 秒害羞（脸红、缩一下）                       |
| send 按下发送             | 70     | 1.6s           | 目光从输入框跟到时间线上的新消息                            |
| typing 打字               | 60     | 1.4s           | 看输入框，按键节奏快时跟着点头；停下后露出期待的表情 2.2 秒 |
| streaming 流式输出        | 50     | 2s             | 沿着正在生成的最后一行来回读                                |
| notice 子线程完成/通知    | 45     | 1.4s           | 瞥一眼                                                      |
| selection 选中文字        | 40     | 2.2s           | 看过去                                                      |
| touch 触摸（手机）        | 40     | 1.2s           | 瞥一眼                                                      |
| keyboard 键盘弹起（手机） | 35     | 1.6s           | 往下看                                                      |
| scroll 滚动               | 30     | 1.1s           | 看过去                                                      |
| pointer 鼠标              | 20     | 1.6s           | 追随                                                        |

**用户不在的时候**（只在待机时生效）：25 秒没操作就东张西望（小动作里瞟眼的比例变高），90 秒犯困（眼皮下垂、身体往下沉），180 秒打盹（闭眼、歪头）。窗口失去焦点后，4 秒犯困，12 秒打盹。用户一回来，角色会惊醒，跳一下，再扭一下打招呼。这些时间都可以通过 `timings` 配置。

**边界**：减少动态效果时，视线只保留 35% 的幅度，没有身体转动、点头和跳。28px 以下和静止头像完全不响应注意力。

**第 2 阶段：各事件从哪里上报（计划）**

| kind                           | web                                                                                                         | mobile                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| typing / send                  | `components/chat/ChatComposer.tsx`（编辑器在 `ComposerPromptEditorTiptap.tsx`）                             | `features/threads` 的 composer             |
| streaming                      | `components/chat/TimelineAssistantRows.tsx`（正在生成的那一行）                                             | 线程时间线的 assistant 行                  |
| prompt                         | `TimelinePendingApprovalRow.tsx`、`ComposerPendingApprovalActions.tsx`、`ComposerPendingUserInputPanel.tsx` | `features/threads/PendingApprovalCard.tsx` |
| notice                         | 侧栏线程行（`AppSidebarLayout.tsx` 下）、`BackgroundThreadAnnouncer.tsx`、toast                             | 通知横幅                                   |
| drop                           | `useComposerAttachmentIntake.ts`、`folderDrop.ts`                                                           | —                                          |
| scroll                         | `MessagesTimeline.tsx` / `timelineViewport.ts`                                                              | 时间线列表的 onScroll                      |
| selection                      | 时间线容器的 selectionchange                                                                                | —                                          |
| touch / keyboard               | —                                                                                                           | 根视图的触摸事件、Keyboard 事件            |
| pointer / hoverSelf / presence | web 适配层自己处理                                                                                          | AppState（presence）                       |

## 9. 尺寸与无障碍

- 28px 以下：静止，比例和大尺寸相同（与旧 Lumi 一致），只眨眼，不响应注意力，也没有状态动作。app 在这个尺寸会传 `idle`，并显示状态角标。
- 尺寸档位：80px 以上 `full`，44px 以上 `medium`，其余为 `small`。`small` 时不画脸红，线条加粗，嘴只在表情明显时出现。
- 减少动态效果：画面完全静止，显示状态对应的表情；工作状态直接显示成形的图形，所以信息不丢。事件只换表情。

## 10. 对外接口

```ts
// web（renderer slot，和现在的 BotCharacterRenderer 契约一致，另外多了 react / attend / inspect）
import { characterRenderer, reportAttention, releaseAttention, reportPresence } from "@t3tools/bot-character/web";
const handle = characterRenderer.mount(host, { look, state, size, still? });
handle.update(frame); handle.react("testPassed"); handle.attend(target); handle.destroy();

// mobile（和现在的 BotCharacterPlayer 契约一致，另外多了 react / attend / presence / setOrigin）
import { characterRenderer } from "@t3tools/bot-character/mobile";
const player = characterRenderer.createPlayer(frame);
player.step(seconds); player.still(); player.playing; player.fidget();

// 纯 TS 核心：测试和自定义宿主用
import { Character } from "@t3tools/bot-character";
// 目录与迁移
import { SHAPES, COLORS, migrateLook } from "@t3tools/bot-character/catalog";
// 扩展图形
import { registerGlyph } from "@t3tools/bot-character/glyphs";
```

状态集合 `CHARACTER_STATES` 与 `@t3tools/client-runtime` 的 `BotAvatarState` 保持一致，单测在类型层面双向检查。

## 11. 预览与截图

```sh
# 预览页：可能打包私有旧引擎，所以必须输出到仓库外面
node preview/build.ts /path/outside/repo/preview.html --old <snow-code>/private/character
# 无头 Chromium 截图：每个状态的开始、进行、结束三帧，整页截图，注意力演示截图
node preview/capture.ts /path/outside/repo/preview.html /path/outside/repo/screens
# 一比一验收：新旧 Lumi 在 idle、160/56/32/24px 下逐像素对比，输出并排图、叠加图和 metrics.json
node preview/compare.ts /path/outside/repo/preview.html /path/outside/repo/lumi-match
```

`compare.ts` 在浏览器里把两边的 SVG 各自放大 4 倍光栅化，只读像素。它量身体轮廓（从旧圆心出发的 360 条射线）、身体颜色（CIEDE2000）和每只眼睛（加权矩：中心、面积、长轴角度）。验收线是：轮廓误差 ≤ 2px，眼睛中心误差 ≤ 身体直径的 5%，面积和角度误差都 ≤ 5%，ΔE00 < 2。减少动态效果开和关两种情况都测，超出任何一条就以退出码 1 结束。

实测（2026-12-06）：轮廓误差最大 0.10px，ΔE00 为 0.00，眼睛中心误差最大 0.06px，面积误差最大 2.6%（右眼，32 和 56px），角度误差最大 0.69°。

## 12. 版权边界

本包是净室实现。旧引擎只用来确认对外接口和行为：有哪些状态、过渡时长、28px 静止规则、24px 只眨眼、鼠标跟随、减少动态效果。代码、数据表、曲线、形状和配色都没有复制或改写。Lumi（`blob / blue`）的样子是按旧引擎渲染出的像素量出来的，再用本包自己的代码画出来。量的时候只读光栅化以后的像素，没有读旧引擎的源码，也没有读它输出的路径数据。

[PROTOCOL]: Update this header on change, then check CLAUDE.md
