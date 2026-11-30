# 设计与实现笔记

> 这份文档是**给维护者**看的：为什么这样实现、逐条核对过哪些官方语义、哪些方案被否掉了、
> 开发与发版怎么做。**使用者请读 [README](../README.md)**——那里只有"怎么装、怎么用、出问题怎么办"。
>
> 章节里凡提到"§N"，指的都是本文自己的编号。

---

## 1. 项目结构与模块职责

```
dsh-temptask/
├── package.json            # 插件元数据 + dsh 清单 + 构建/测试脚本
├── cordis.patch.yml        # 补丁层：把本插件行插入 profile 的组合
├── tsconfig.json           # host + 共享代码（strict，NodeNext）
├── tsconfig.client.json    # client（strict，DOM + JSX）
├── src/                    # ★ 类型化源码（唯一事实来源）
│   ├── host.ts             # Cordis 插件入口：name / inject / apply，装配全部部件
│   ├── types.ts            # host/client 共享类型（零运行时依赖）
│   ├── config.ts           # 配置归一化、settings schema、原子写 JSON
│   ├── paths.ts            # 路径/时间戳目录名/唯一化/路径穿越校验
│   ├── store.ts            # tasks.json 持久化（原子写 + 串行锁 + 跨进程重读 + 损坏备份重建）
│   ├── workspaces.ts       # ★ 临时工作区：建/查（**不改写标题**）/删 + 归档会话
│   ├── sessions.ts         # 会话创建（sessionController 主路径 + agents 降级）与挂载
│   ├── tasks.ts            # 业务核心：建/开/删/清理/自动登记/自动清理/转正入口/候选列表
│   ├── promote.ts          # ★ 转正：搬目录 + 建正式工作区 + 删旧节点 + 归档旧会话
│   ├── seed.ts             # ★ 官方 fork 语义的种子构造（已完成前缀 + session/end-seed）
│   ├── describe.ts         # ★ 只读：从官方投影/事件流取会话标题与首条消息摘要（转正列表认人用）
│   ├── hooks.ts            # session/created、session/disposed、session/event(user|title)
│   ├── commands.ts         # /temptask 命令与参数解析
│   ├── routes.ts           # /dsh-temptask/api/* HTTP 桥（同源围栏 + JSON）
│   ├── client.tsx          # ★ client 侧：侧边栏面板行 + 动作页 + 清理对话框 + 设置卡片
│   ├── index.ts            # 包入口（重导出 host half）
│   └── dsh.d.ts            # DSH 接口的最小环境声明（见 §4）
├── lib/                    # 构建产物：host 运行时（ESM，DSH 加载的就是它）
├── client/client.js        # 构建产物：client 的 ModuleLoader 包
├── scripts/                # build-client / prepare / check-pack / check-registration / smoke / smoke-client
├── README.md               # 用户向：装 / 用 / 排错
├── docs/DESIGN.md          # 本文（维护者向：为什么这样实现 + 证据 + 发版流程）
└── LICENSE
```

## 2. 界面实现细节与官方插槽的约束

**为什么点标签没有页面**：任务列表就是侧边栏里的树，入口只需要一行标签 + 几个按钮。
DSH 的树按「工作区归属」分组，而会话归到某个工作区当且仅当 `session.cwd === workspace.path`
（见 §4 证据），所以把任务目录本身做成工作区，就能白拿官方的整棵树；本插件只在那行里放五个动作，
**不替换任何官方 Slot、不新增任何导航目的地**。

行内图标**全部自绘**，不再 `require` 宿主图标包（`@deepseek-ai/dsh-client-ui-primitives`）。原因是那个包
在 `0.1.7-rc.2` 里把图标导出名从 `<Name>Outline<尺寸>`（`IconTrashOutline16`）改成了
`<Name>OutlineRegular|Medium`：老名字取不到时旧版代码会**静默降级**成 `🧹 📂 ? ⚙` 这类文本/emoji 字形，
于是同一份插件在 `0.1.5` 宿主上是线框图标、在 `0.1.7` 宿主上变成 emoji（官方自己的插件文档也要求
「不要 require 宿主 Client 包」）。自绘的代价只是观感要自己对齐官方规格：`viewBox` 16、
`stroke="currentColor"`、1.4px 线宽。因此清单里也不再需要客户端依赖声明：

```json
"dsh": { "client": { "platform": "web" } }
```

任何时候都不会因为宿主少一个图标或改了图标名而变形、也不会因此挂掉（`data-tt-mark` / `data-tt-icon`
是这些自绘字形的记号，可在开发者工具里直接认出是哪一枚）。

已知边界（来自官方插槽的约束，不是疏忽）：那一行官方是按「导航按钮」渲染的，行内内容落在
`aria-hidden` 的字形槽里——所以主区和五个小按钮对屏幕阅读器不可见（鼠标可用，每个都有 `title` 与
`aria-label`；主区用 `role="button"` + `tabIndex` 接键盘，因为官方那一行本身已是 `<button>`，
再嵌一个是真的非法 HTML）；同样的动作在「设置 → 插件 → 临时任务」与 `/temptask new | clean` 命令里
都可键盘到达。

另一个细节：官方 `PanelRow` 除了渲染字形槽，还会用注册的 `label` **再渲染一次标题**
（`{wide && <span className="panelTitle">{label}</span>}`），而这一行的可见文字由本插件自己渲染
（因为要「标签在左、按钮在右」）。两者叠加会出现两遍「临时任务」，所以本插件注入了一条**限定作用域**的样式：

```css
[class*="panelRow"]:has(.__tt_row) [class*="panelTitle"] { display: none }
```

只隐藏本行那一个重复标题，其它面板行不受影响；`label` 仍保持非空——官方用它做 tooltip 与无障碍名。

设置页左侧导航的图标另有一个槽位：`0.2.2` 起官方给每个 `settings.section` 行渲染一枚图标
（`navIcon(id)` 按 id 取，取不到就是通用齿轮），声明的槽位是 `settings.section.icon`，
**必须与本行的 `settings.section` 用同一个 id** 才会被渲染。本插件注册了它（同一个自绘标记，
与侧边栏那一行对得上）；老宿主没有这个槽位，`slots.inject` 的等待就不触发，不注册也不报错。

### 转正入口只挂在工作区节点上（0.7.3 归位）

DSH 的模型里**工作区是一等公民**，会话只是挂在它下面的条目。临时任务就是临时**工作区**，
所以转正这个动作只能挂在工作区节点上。历史两版都错了层级：

| 版本 | 挂在哪 | 结局 |
| --- | --- | --- |
| ≤ 0.7.2 | 会话行尾悬停爱心（`sidebar.workspaces.session.row.action`，order 150） | 撤掉 |
| 0.7.3 前一版 | 会话 "…" 菜单（`sidebar.workspaces.session.menu.item`，order 500） | 撤掉 |
| 0.7.3 | **工作区节点右键菜单**（`ctx.contextMenus.register`，target: `workspace`，order 250） | 唯一入口 |

两次错位的共同症状：任务节点被删、会话掉进「未分组」后，`/state` 的账本
（`workspace.sessionIds` ∪ 记录兜底）仍然认得这条会话，于是会话级入口在未分组桶里冒出来——
2026-11-30 用户归档未分组会话时被突然出现的桃心吓到，就是这个。给会话级入口补
`workspacePresent` 判断只是打补丁：只要入口还在会话上，就迟早会问出
「这是给哪条会话转正」这种没有答案的问题。

工作区右键菜单是宿主的公开贡献点：`dsh-client-ui-context-menu` 通过
`ctx.provide('contextMenus', …)` 暴露服务，官方自己的 rename（order 100）与 delete（order 300）
就用 `target: 'workspace'` 注册，第三方条目按 order 与官方条目合并进同一个菜单。
本插件注册 order 250——rename 之后、delete 之前，危险动作永远垫底。`resolve` 在每次右键时执行：
按 `workspaceId` 反查任务记录，不是本插件登记的节点就返回空数组（官方用同一机制做能力门控）。
菜单图标的字形从 `contextMenu.icon` 槽（`kind: keyed`）按 key 投影：条目给
`icon: { key: 'dsh-temptask.workspace-promote' }`，同槽注册一枚自绘爱心。图标槽注册不挑剔宿主
（槽缺失时只是菜单行没有图）；菜单服务本身则按可选服务对待——宿主没有 `ctx.contextMenus`
时整个入口不存在，什么都不注册、也不报错，转正改走侧边栏那一行的 ♥ 与 `/temptask promote`。

`/state` 的共享快照（StateCache）因此保留：`resolve` 必须是同步的（宿主要当场决定菜单项），
任务表得有人先行拉好——那条既有的 2.5 秒轮询继续当唯一刷新源。转正一个**没有节点**的任务
仍然支持（侧边栏 ♥ 的「显示全部」、`/temptask promote`）：`describe` / `carry` 的兜底
`sessionId` 语义不能动，那是「挑一条有内容的会话复刻历史」用的，与入口层级是两件事。

### 侧边栏入口挂在哪：为什么不是面板列表

官方把**面板列表放在侧栏的滚动视口里**（`SidebarRoot.tsx` 的注释写明了展开态视口的用途：
滚动时「只滚走导航」），而「新建会话」在视口外。所以注册进 `sidebar.panellist` 的条目，
向下滚动侧栏时会被整块推上去，和「新建会话」的滚动行为不可能一致（用户实测截图指出过这一点）。

宿主因此给「新建会话」那一行开了 HOC 槽位 `sidebar.session.action`：占位者拿到 `{ wide, children }`，
`children` 就是官方那个按钮本身。本插件把官方按钮原样包一层，再把「临时任务」行追加在后面，
于是两者是同一个 row 里的兄弟节点——同进同退。

判定方式是**槽位在不在**，不是版本号：同为 `0.2.2-rc.1` 的两个桌面构建，一个有这个槽位、一个没有
（实机核对过），版本号分不出来、声明分得出来。两种挂法靠一个有状态的守卫互斥：

- 顶部槽位被声明 → 记下记号，并当场注销已经登记的面板行；
- 面板行槽位被声明时先看记号，已被接管就不注册。

两种声明顺序都收敛到「只留一个」；双份就是两条「临时任务」摆在用户眼前。
没有顶部槽位的宿主仍然退回面板列表——滚不动是宿主布局决定的，不能因为修不彻底就让入口消失。

几何上还有两处必须钉住（数值实测：官方按钮 38 高，本行曾是 40）：

- **高度固定 38px**。只给 `min-height:38px` 时，主区 22px 行高 + 上下各 8px 内边距已经 38，
  再加上下各 1px 边框就变成 40，两条并排时下沿差一截。
- **不要再加水平外边距**。官方 `.newSessionRow` 已有那圈内缩，包层若再加，本行会比「新建会话」窄。

### `box-sizing` 必须自己声明（0.6.2 的悬停底色事故）

宿主**没有**全局 `box-sizing` 复位——它只在具体控件上写 `border-box`，其余沿用浏览器默认的
`content-box`。本行的主区（`.tt_primary`）带 `height:100%` 与上下 7px 内边距：在 content-box 下
高度算成 36（内容）+ 14（内边距）= **50px**，而整行只有 38px，于是悬停底色从行里漫出去、
上下各多出 6px，又在分隔线处被切一刀（用户截图指出「悬浮扩大看起来怪怪的」）。

修法是两条一起上：`.__tt_row, .__tt_row * { box-sizing: border-box }`（把这一行子树全部拉回
border-box，主区因此正好 36，填满行的内容盒），以及宽栏那一行 `overflow: hidden`（第二道保险：
不因子项任何尺寸意外把底色画出圆角边框）。

这个坑在验证台上**差点没复现**：复刻宿主 CSS 时顺手写了 `* { box-sizing: border-box }`，
那是宿主没有做的事；去掉这条复位后，主区立刻量出 50px，与截图逐像素对上。做这类几何比对时，
验证台只能复刻宿主**真实存在**的规则，多写一条"常识性复位"就会把 bug 一起盖掉。

### 悬停分区：左区与右区各自高亮

分隔线两侧是两件不同的事——左边一个「新建临时任务」动作，右边五个互不相干的按钮。
整行一起变亮会把它们糊成一块（用户指出「整块都变亮，最好有区分度」）。所以：

- **行本身没有 `:hover` 底色**，始终是 elevated 填充；
- 主区（左）悬停时只有分隔线左边那一条亮起，左圆角、右直角，正好止于分隔线；
- 右侧每个小按钮各自是圆形悬停（`.__tt_tiny:hover`），彼此不连成一片。

两侧都用宿主自己的 token，但用途不同：主区用 `--dsw-alias-button-floating-hover`——
与官方「新建会话」按钮**同一个**（这一行本就长在它下面、外观也照它做，悬停观感要一致）；
右侧小按钮用 `--dsw-alias-interactive-bg-hover`（图标按钮的常规白光）。
在暗色档里前者是**变深**（`#43454a → #353638`）、后者是白光叠亮，方向相反不是失误，
而是各自沿用宿主对「填充按钮」与「图标按钮」的既有约定；区域靠**形状**区分：整块 vs 圆圈。

三态（静止 / 左区悬停 / 右区悬停）在验证台上逐个渲染核对；`smoke-client.mjs` 把
「行不该有 `:hover`」与「主区用 button-floating-hover（与新对话一致）」两条钉成判据。

## 3. 架构与执行顺序

```
        ┌──────────────── client half (浏览器) ────────────────┐
        │ sidebar.session.action → 「临时任务」那一行（挂在       │
        │                      「新建会话」按钮下方，同进同退）   │
        │ sidebar.panellist    → 同一个入口的退路（宿主没有上面   │
        │                      那个槽位时；位置在面板列表里）     │
        │ contextMenus(target: workspace)                      │
        │                      → 工作区节点右键「转正…」（唯一入口）│
        │ contextMenu.icon     → 上一条菜单项的爱心字形（keyed）  │
        │ shell.overlay        → 说明 / 清理框 / **转正模态** / 齿轮 │
        │ settings.section     → 配置卡片 + 清理入口             │
        │ settings.section.icon→ 上面那一行在设置页导航里的图标   │
        │ （任务列表本身由官方 WorkspaceBrowser 按工作区分组渲染）│
        └───────────────┬──────────────────────────────────────┘
                        │  fetch("/dsh-temptask/api/*")   ← 同源 + 回环围栏
        ┌───────────────▼──────────── host half (Node) ────────┐
        │ index/host.ts 导出 Config（官方设置表单）+ apply 装配   │
        │ routes.ts     状态 / 新建 / 打开 / 删除 / 清理 / 转正 / ack / 配置 │
        │ tasks.ts      目录 + 工作区 + 会话 + 登记 + 清理 + 转正入口 │
        │ promote.ts    转正编排：搬目录 → 建节点 → 复刻对话 → 收尾 │
        │ seed.ts       fork 种子（已完成前缀 + session/end-seed）│
│ describe.ts   只读取会话标题/摘要（转正列表认人用）    │
        │ workspaces.ts 工作区建/查/删（侧边栏节点就是它）        │
        │ store.ts      tasks.json（原子写 + 串行锁 + 写前重读） │
        │ hooks.ts      session/created · disposed · event       │
        │ commands.ts   /temptask                                    │
        │ sessions.ts   sessionController.create({ cwd }) / agents.create({ seed }) │
        └───────────────────────────────────────────────────────┘
```

**配置写入的三条路**（按宿主能力选，见 §4）：`configEditor.edit`（0.2.0-rc.1）→
0.1.x 的 settings 命名空间 → `<dataDir>/config.json`；官方设置表单与插件自己的齿轮面板
最终都落到同一处。

**创建一个任务时的顺序（不能改）**：

1. `mkdir <rootDir>/<时间戳>` —— `workspaceRegistry.create` 要求目录已存在；
2. `workspaceRegistry.create(dir)` → 拿到 **realpath 归一化后**的路径；
3. `sessionController.create({ cwd: <归一化路径> })` —— 只传 cwd，不传 workspaceId；
4. `workspace.attachSession(sessionId)` —— DSH 会硬校验 cwd === workspace.path；
5. 写入 `tasks.json`。

第 2 步回传的路径必须在第 3 步使用：如果自己拼路径（含 Junction/符号链接时与 realpath 不同），
第 4 步会直接抛错。冒烟测试的桩**复刻了这条校验**，所以顺序写反会被测出来。

**转正一个任务时的顺序（九个步骤，失败语义逐条明确）**：

1. **校验源**：记录里的 `path` 必须仍等于「根目录 + 目录名」（与删除任务同一套三重校验）；
2. **校验落点**：名字合法、目标父目录**已存在**（不替你造目录——"少写一层"是最常见的手误，
   静默补建正好把它藏起来；要新位置就用「浏览…」里带的新建文件夹）、
   **目标不存在**（绝不覆盖）、**不落在任务根目录内部**（否则下一轮会被 `adoptSession`
   当成临时任务重新登记）；
3. **中止**该任务名下活着的会话当轮（best-effort，同删除路径）；
4. **搬目录**：`rename`（跨卷 `EXDEV` 时退化成「复制 + 删除」）。这是**唯一的破坏性动作，且它最早**；
5. 在**新路径**建工作区记录（节点标题默认 = 新目录名，这就是 DSH 语义里的「显式 rename」）；
   这一步失败会把目录**搬回去**，不留「目录走了、节点没了」的半状态；
6. **复刻对话**（尽力而为，见 §4）；探测不到任何可用路径时降级为「在新家开一条空会话」；
7. 按 `onDeleteSessions` 策略处理旧会话（默认逐条归档）；
8. 删旧工作区记录；
9. 删本插件的任务记录（此后它不再是临时任务，也不会被自动清理）。

与「创建」相反的地方：创建是「目录 → 节点 → 会话 → 记录」，转正是**先搬目录、再建节点、
最后才动记录**——因为记录是管理视角的账本，节点是用户的界面，两者都要等目录真正就位才改。

**为什么"转正"不能只改一个路径字段**（结论与证据）：

- DSH 的工作区记录**没有** `setPath`/`move`：注册表只有 `create/get/list/delete/resolveByPath/insertBefore`，
  实体只有 `setTitle/attachSession/insertSessionBefore/detachSession`；唯一性以 **realpath 字符串相等**为准
  （`@deepseek-ai/dsh-workspace` 的 `src/paths.ts`）。所以「移动」在官方 API 层面不存在；
- 会话的 cwd **落盘且不可改**：全库没有任何 `setCwd`/`updateHeader`；JSONL 会话存储的契约是
  「仅追加、已提交帧绝不重写」，header 是**带校验和的 Zstandard 帧**，连日志所在的项目目录名
  都编码了 cwd（`--<normalized-cwd>--/`）。硬改盘上字节 = 赌整段对话还是不是"可读"；
- `attachSession` 硬校验 `header.cwd` 的 realpath === `workspace.path`，官方 `fork` 又把子会话的 cwd
  固定成来源会话的 cwd——所以「把已有会话原地移动」在官方语义下**无法表达**；
- 但官方 fork 的机制（「已完成前缀 + `session/end-seed`」当种子 + 新 cwd 重建一条会话）恰好能表达
  「把对话搬到新家」：`src/seed.ts` 就是这条机制里与本插件相关的那 9 行，逐条对齐官方
  `buildForkSeed`（差别只有一处：cwd 用新家而不用 `source.header.cwd`）。
  官方的 `openTurnClosers` 在我们的场景里恒为空数组——因为我们的边界**就是一个收尾过的时间点**
  （官方源码里那句注释也是这么写的：`Balanced log (no open tail turn): nothing to close`）。

- **不注册任何全局服务**，host 与 client 之间只走插件自己的 HTTP 路由（社区插件 dshmarket 的既有做法）
- 所有副作用都挂在 Cordis fiber 上（`ctx.effect` / 注入子上下文），插件停用或替换时自动回收
- 所有服务都按**可选**读取（`ctx.get` + 缺失即降级），任一服务缺失都不会让插件加载失败

## 4. 设计取舍（含被否掉的方案）

早期设计里假定的部分 API 在真实 DSH 中并不存在；另外有两条设计目标在 DSH 的数据模型下互相冲突。
本插件按「能真正在侧边栏长成树」的形状实现，逐条说明：

| 早期设计 | 实际实现 | 说明 |
| --- | --- | --- |
| `session.create({ cwd })` | `ctx.sessionController.create({ cwd })` | DSH 没有公开的 `session` 服务；`sessionController` 就是 `ctx.remote.session` 的 host 实现，其 `create` 明确接受「只给 `cwd`」。降级：`ctx.agents.create({ sessionId, meta: { cwd } })` |
| `session.created` / `closed` / `focused` | `session/created` / `session/disposed` / `session/event` 的 `user/message` | 真实事件名用斜杠；没有 focused 事件，用户发消息等价于「正在用这个任务」 |
| 任务不进工作区列表 | **任务 = 一个临时工作区**，会出现在侧边栏的工作区列表里（都在 `<DSH_HOME>/dsh-temptask` 下，可整体清理） | DSH 的树按工作区归属分组：`WorkspaceEntity.attachSession` 要求会话 cwd 与工作区路径一致（否则抛 `cannot attach session '…': its cwd resolves to '…'`），且工作区的 `sessionIds` 按 `sessionPath(id) === path` 过滤——即**会话归到某工作区当且仅当 `session.cwd === workspace.path`**。所以「一个叫『任务』的容器 + 每个子会话各带自己的临时目录」在 DSH 里**无法表达**；把任务目录本身做成工作区，才能直接获得「任务节点 → 子会话」这棵树与全套原生操作 |
| 侧边栏新增「任务」分组，与项目同级 | 任务以**工作区节点**的形态出现在官方树里 + 侧边栏一行「临时任务」标签与 ＋/🧹/♥/⧉/?/⚙ 五个小按钮（位置在「新建会话」与工作区列表之间） | 侧边栏**没有**给「同级第二个浏览分组」留增量插槽：`sidebar.workspaces` 是 `single` 且标记 `shadows-shipped-ui`，占用它会遮蔽官方工作区浏览器，并让它的子插槽 `sidebar.workspaces.directoryFlow` 失效——该洞由官方 `WorkspacePickFlow` 在「添加工作区」流程里渲染（`flowAvailable = useDirectoryFlow(occupied => occupied)`），占了它反而会弄坏官方的按目录添加工作区；而官方浏览器组件只导出 `apply`/`inject`，无法复用。那一行的点击语义是 `selectPanel(id)`（键盘激活同样只走它），所以本插件同时注册同名 `main` 面板作为**空兜底**（渲染 null + 立刻回会话），保证不出现任何页面 |
| 任务名称（输入框、`nameTemplate`、重命名显示名） | **整条删除** | 工作区标题默认取目录 basename，DSH 只在显式 `rename` 时才改它 —— 会话标题属于**会话行**，不属于节点。所以本插件**不碰**工作区标题（早期版本曾把 DSH 总结的会话标题写回节点，结果每轮对话都可能给节点改名、还会覆盖手工改的名字，已删除，并留了一条回归用例）。要改名就在节点上右键重命名（官方能力） |
| 任务根目录放在用户自选路径 | `<DSH_HOME>/dsh-temptask` | 放在 DSH 自己的目录下，不掺进用户的工作目录；目录名 = 时间戳，一个任务一个目录，天然不重名、可排序 |
| 命令解析支持参数带空格 | `/temptask open "2026-09-27"` | 支持单/双引号包裹（目录名是时间戳） |
| 右键菜单里的「复制任务路径」 | 那一行改为 **打开任务根目录**（官方 `sessionController.openWorkspacePath`，它接受任意路径）；宿主不能打开文件夹时自动退回"复制"。**复制始终留在齿轮里**（次要动作不跟主按钮抢位置） | 「打开」是目的地动作，「复制」是它的权宜替代——但粘进终端/编辑器仍有用，所以两者都留，只是分层：能用就用打开，不能用才复制 |
| 「把工作区移动到别的目录」（改 `path`） | **不存在这个能力**：改成「搬目录 → 删旧节点记录 → 在新路径建记录」三步编排（`promote.ts`） | 注册表只有 `create/get/list/delete/resolveByPath/insertBefore`，实体只有 `setTitle/attachSession/...`；记录的键就是 realpath 归一化后的路径字符串，**没有 setPath/move**。所以"移动工作区"只能表现为"换一个目录重新登记"，旧记录必须显式删掉，否则侧边栏会留一个指向空路径的死节点 |
| 「强制改写会话的 cwd，把对话直接移动过去」 | **明确不做**：改用官方 fork 的种子机制，在**新 cwd 下重建一条会话**（历史完整、id 是新的），旧会话按现有策略归档 | 全库没有 `setCwd`/`updateHeader`；JSONL 存储是**仅追加**的，header 是带校验和的 Zstandard 帧，日志所在项目目录名还编码了 cwd（`--<normalized-cwd>--/`）。硬改盘上字节的失败模式是**整段对话被判为损坏、读不出来**——拿用户的历史去赌一个"看起来更干净"的实现，不划算。种子路径则是官方 `sessionController.fork()` 自己走的那条路（`agents.create({ seed, inheritedEventCount, meta })`），只是把 `meta.cwd` 指向新家 |
| 「清理任务时连会话一起删掉」 | **不做**：只调官方的 `archiveSession` | DSH 没有删除会话的接口：会话日志仅追加，`dsh-session-persistence` 明写 "No deletion or retention API — pruning stored sessions is out-of-band backend maintenance"，`dsh-workspace` 也把 session deletion 列为缺失能力。从磁盘上删要同时动会话目录、`session_projcache` 与 `workspace.json` 里的账目，那是用户自己的带外维护，插件不碰。归档是官方能力，且官方提供「取消归档」（`unarchiveSession`：`0.1.7-rc.2` 起有，`0.1.5-rc.2` 没有；`0.2.1-rc.2` / `rc.3` 现场核对过），所以不存在"归档了就拿不回来"的问题——被删任务归档下来的会话，取消归档后会落在「未分组」里，只是它的 cwd 已经没了（彻底清理的手工步骤与路径见 README 的《想连痕迹一起清掉》） |
| 删除的二次确认 | UI 弹确认对话框 + 命令必须 `--yes` + 服务端强制 `confirm: true` | 三层都拦，绕过 UI 也删不掉 |
| 插件数据目录 | `<DSH_HOME>/plugin-data/dsh-temptask` | 可用 `dataDir` 覆盖（重启生效） |
| TypeScript 严格模式 | `src/` 全部 strict 编译通过 | `lib/`、`client/` 是构建产物（DSH 加载的是 JS）。官方 `@deepseek-ai/dsh-*` 包**不带 `.d.ts`**，所以 `src/dsh.d.ts` 用逐条抄自 live Inspect 目录与官方源码的最小声明固定了本插件真正用到的契约 |
| 兼容 `dsh-side-session` | 不冲突 + 设置卡片提示区别 | 不强制禁用任何一方 |

其他实现选择（需求未指定但影响体验）：

- **打开任务的语义**：会话还活着就复用；已关闭或进程重启过，就在同一目录里新建一条会话
  （同一任务因此可以有多次会话，节点下会列出它们的历史——与官方工作区行为一致）
- **转正是"搬家"，不是"升级那条会话"**：新家得到的是**一条新会话**（新 id、完整历史），
  它的 `parentSession` 指回旧会话，侧边栏因此能看到血缘；旧会话原样留在磁盘上（默认归档）。
  这是"历史不可变"的必然结果——DSH 里没有"把会话改个归属"这种操作
- **转正只对"已完成的一轮"做边界**：种子取最后一个 `turn/end` 所界定的已完成前缀
  （逐字对齐官方 `latestCompletedPrefixBoundary`）；没有这样的边界时**如实降级**为
  「不带历史的新会话」，并在结果里给出原因，绝不假装搬了历史
- **失败即回滚**：目录刚建好但工作区/会话没建成时，目录会被删掉、记录不留，界面给出原因
- **根目录不可用**：不再自动换目录（默认值就在 DSH_HOME 内），而是如实报错并提示去改设置

### 配置形态为什么在 0.2.0-rc.1 换了

**为什么 0.2.0-rc.1 换了形态**：新宿主的 `ctx.settings`（`SettingsForms`）不再提供
`register(namespace, schema)`，那个被 `settingsNamespace` 品牌化的命名空间注册表已经删掉了；
取而代之的是「插件用自己 Config 里的 volatile 字段声明设置」，读取时字段是**活引用**
（`config.rootDir.get()`），写入统一走 `ctx.configEditor.edit(entry, …)`。本插件因此：

- 导出 `Config`（schemastery `z.object`，`rootDir` / `autoCleanDays` / `onDeleteSessions` / `dataDir` 全部 `.volatile()`），
  官方「设置 → 插件」表单据此渲染；
- `apply(ctx, config)` 里读字段时兼容两种形态（引用取 `.get()`，普通值直接用）；
- 写入优先走 `configEditor`（与官方表单同一处），其次是 0.1.x 的 settings 命名空间，
  最后才退回 `config.json`；
- 监听加载器的 `loader/volatile-update` 事件：官方表单改完配置，插件当场重读引用、
  必要时重新载入清单（改 `rootDir` 立即生效，不用重启 DSH）。

**注意**：`@deepseek-ai/schemastery` 3.18.4 才有 `.volatile()`；0.1.x 宿主附带的是 3.18.2，
那里会自动退化成普通字段（配置仍可用，只是表单少了热更新语义）。

**降级通道**：宿主既没有 `configEditor`、也没有 settings 服务、或取不到 schemastery 时，
插件不会加载失败，而是改用 `<dataDir>/config.json`（设置卡片会显示「配置来源」）。

### 「聊天」模式为什么做成 preset，而不是新页面或新工具

**为什么是 preset**：DSH 的「模式」就是 agent preset，声明必须由某个 bundle patch 插入。
做成 preset 是唯一能同时满足这几件事的做法：出现在新建会话/空白会话的模式选择器里、
可设为默认、只影响自己的会话、不用改宿主 Web UI。另开一个侧边栏入口也能开聊天会话，
但那只是「快捷方式」，而且会把功能绑死在本插件自己的入口上；preset 是 profile 级的，
所有会话入口都认它。被否掉的方案还有「给标准模式加一个隐藏工具/开关」——那会改变标准
模式的提示词与工具目录，不是用户要的「另一个模式」。

**为什么自己注册 persona，而不是直接用 `@deepseek-ai/dsh-persona`**：`dsh-persona` 的
`prefix` 是静态字符串，不能每天变。聊天模式只注入网页端同样会注入的日期「今天是…」，
日期必须每次组装时现算。一个 preset 子插件同时注册 `variable()`、
`section({ complete: true })` 和 `suppressRuntimeContext()`，三件事在同一个作用域、同一个
生命周期里，不会出现「persona 是一个包、日期是另一个包、其中一个没挂上」的半成品。它还
顺带避免了第三方 preset 对 `@deepseek-ai/dsh-persona` 的额外依赖。

**为什么不注入助手身份**：聊天模式可以用任意 API 路由，用户完全可能选非 DeepSeek 的模型；
写死「该助手为 DeepSeek Chat，由深度求索公司创造」在别的路由上就是错的。因此 persona 只
保留 `今天是<当天日期>。`，不写助手名字，也不写厂商名字。

**为什么 `complete: true`**：聊天模式的系统提示词只保留日期；如果不用 complete，DSH 还会
拼上 harness 身份、部署 persona、工具指引等段落，模型看到的就不再是这套精简提示词。
`complete` 让渲染出的 persona 成为该 agent 的唯一 prompt 段落。注意它只压掉 prompt 文本，
不压工具——工具是 wire 层的 schema，所以「没有工具」必须由 preset 不挂 `tool-*` 行来保证。

**为什么没有工具**：用户的要求是「不要给任何额外的工具调用」。DSH 的联网搜索本身也是
工具调用（`web_search`），因此也没有挂；preset 里只留 persona 和自动压缩。压缩不是工具，
它只负责长对话的上下文管理，对应网页端自动处理上下文的行为。`/compact` 命令也没有挂——
网页端没有这个命令。

**宿主层工具怎么处理**：preset 里没有 `tool-*` 行，不代表 agent 的工具目录是空的。
`tool-working-directory` 挂在 host 平面（Web 补丁没有禁用它），第三方 profile 插件还会
注册 `create_skill`、`run-deck` 这类全局工具，它们都会出现在每个 agent 的目录里。这些
工具不归 preset 管，只能从 preset 作用域限制。

时机不能用「preset 挂载那一刻」：preset 声明是提前加载的，挂载时 `tools.schemas()` 可能
还是空数组，按当时的名字限制等于没限制。0.7.1 试过在主 host 插件监听 `agent/created`，
实测没有可靠覆盖到会话；0.7.2 改成 preset 子插件 `inject(['tools','loader'])`，等
`loader.await()` 把宿主树结算完、全局工具都到齐后，在 **preset 作用域** 调
`tools.restrict({ deny: 全部全局工具名 })`。preset 作用域的限制会被绑定该 preset 的
所有 agent 继承；`restrict` 只摘继承的全局工具，不碰 preset 自己注册的工具（目前没有）。

**日期怎么算**：`formatChatDate()` 用 `Intl.DateTimeFormat('zh-CN')` 的
`formatToParts()` 自己拼 `年月日，星期`。中文 locale 的 `format()` 在日期与星期之间没有
逗号，而官方那句提示词有；`formatToParts()` 还能在时区非法时退回本地日期。时区用进程
时区：`systemPrompt.variable()` 的 provider 只拿得到组装上下文，拿不到请求的浏览器时区。
这是已知限制，写进 README 了。

**为什么必需的工作目录上下文去不掉**：`dsh-working-directory` 把它注册成 `required` 的
运行时上下文，`suppressRuntimeContext()` 只抑制可选贡献，`required` 的仍然保留。这是宿主
的安全/定位下限，不是本插件能改的；README 明确告诉用户聊天模式仍知道工作目录。

**怎么验的**：除了 host/client 冒烟测试，还用一个隔离的 `DSH_HOME` 建了 `web` profile，
把本插件装进去后 `--dump-config` 确认 `preset-chat` 行存在，再真实启动 Web 组合，
确认没有 `entry did not activate` 和 `agent preset chat` 告警。preset 子插件的
`@aeroscis/dsh-temptask/chat-preset` 自引用在 profile 的 node_modules 下能解析。

## 5. 官方语义核对与证据

### 5.1 支持的 DSH 版本与核对结论

### 支持的 DSH 版本

- **声明**：`engines.dsh` 与 `peerDependencies` 里的 `@deepseek-ai/dsh` 都是
  `^0.1.5-rc.2 || ^0.2.0-rc.1`。市场的兼容性判定读的就是这些字段（`@deepseek-ai/schemastery`
  另有版本线，不参与 DSH 版本判定），**它判的是"范围是否满足"，不是"版本是否相等"**——
  插件的版本号是它自己的迭代序号，与 DSH 版本无关。
- **硬门槛**：DSH 0.2.0-rc.1 起，宿主在挂载前会先核对插件的 `@deepseek-ai/dsh*` peer 范围，
  不满足就**整条 bundle 直接跳过**（日志：`skipping profile bundle`，界面上那一行直接消失）。
  本插件声明了双范围，两条线都能过这道门；`0.2.0-rc.2` 上另用宿主**自己那个判定函数**
  `evaluatePluginCompatibility`（runtime `0.2.0-rc.2`）实测，返回 `undefined`（= 兼容）。
- **开发与验证环境**（Windows 上实测，Linux 由 GitHub Actions 复跑全部检查）：
  - `0.1.5-rc.2`（三方桌面 App DSH Desktop 2.0.13 内置的那条线）：settings 命名空间 + `sessions.open`；
    这一版的 `workspaceRegistry` **只有 `archiveSession`**，`unarchiveSession` 是 `0.1.7-rc.2` 才加的
    （2026-11-01 下载两版 tarball 的 `lib/index.js` 与 `dsh-client-ui-workspace` 的 `client.js` 核对）；
  - `0.1.7-rc.2`（官方 DeepSeek Harness 早期桌面版）：同上，界面差异由本插件自行吸收
    （图标自绘、`order` 取负值）；从这一版起有 `unarchiveSession` 与侧栏「取消归档」；
  - `0.2.0-rc.1`（0.2.x 线的起点，核心包与桌面版同号）：**插件自身的 Config schema +
    `configEditor`** + `uiWorkspace.openSession`（新形态，见 §4）；
  - `0.2.0-rc.2`（官方桌面版 2026-10 初那条线，2026-10-09 核对）：**与本插件所用接口零差异**——
    逐包比对 81 个 `@deepseek-ai/*` 运行时包（逐文件哈希），`dsh-app-boot` / `dsh-settings` /
    `dsh-base` / `dsh-web-app` / `dsh-plugin-manager` 的 lib **逐字节相同**；客户端目录只有新增
    （新插槽 `sidebar.right.tab.files.actions`、新会话节点类型 `question-reply`、
    会话头动作改名 `OpenInAppAction` → `SessionOpenInAppAction`），
    没动本插件占用的插槽与服务，所以**本次没有代码改动**（见 CHANGELOG 0.4.2）。
    rc.2 对插件侧唯一可感知的变化是**安装路径**：Desktop 自带的命令运行时可管理
    desktop profile 的插件，npm CLI 仍然拒绝。
  - `0.2.1-rc.2`（官方桌面版 2026-10-18 那条线）：宿主换成
    `@deepseek-ai/dsh-desktop-runtime@0.2.1-rc.2`，**运行时整个打包进 `app.asar`**
    （普通 `ripgrep`/Node 读不到里面的文件，校验脚本要用 `DSH_APP_ROOT` 指向解包出来的树，
    见 §5）。实测结论：
    - **版本门槛不用改**：宿主自己的 `evaluatePluginCompatibility`（`dsh-app-boot`）用的是
      `semver.satisfies(runtime, range, { includePrerelease: true })`，所以
      `^0.2.0-rc.1` **覆盖 `0.2.1-rc.2`**（实测返回 `undefined` = 兼容；`0.3.0-rc.1` 才被拒）；
    - 逐项核对本插件用到的接口，**只有一处真的变了**：桌面注入的原生目录选择器桥
      从 `__DSH_DESKTOP_PICK_DIRECTORY__`（0.2.0 只在 win32 发布）改成
      `__DSH_DIRECTORY_PICKER__`（preload **全平台**无条件发布，形态是 `{ pick }`）；
      同时 `dsh-host-directory-picker-auto` 的平台判定改成 `darwin || win32 → native`，
      所以 win32 上 `remote.directoryPicker.pick()` 这条官方路**现在也通了**。
      本插件的「浏览…」按**新名 → 旧名 → remote** 三级取（两个名字都读，见 §2）；
    - 其余接口逐条核对**未变**：`workspaceRegistry` 的
      `create/get/list/delete/resolveByPath/insertBefore/archiveSession/unarchiveSession` 与实体的
      `setTitle/attachSession`（`attachSession` 仍按 realpath 硬校验 cwd，仍然**没有** `setPath`）、
      `sessionController` 的 `create/cancel/canOpenWorkspacePath/openWorkspacePath`
      （`ApiSessionCwdConflict` 与 fork 继承 cwd 的行为都没变）、
      `agents.create` 的 `CreateAgentOptions`（`seed`/`inheritedEventCount`/`meta`/`setup`/
      `agentOptions`）、`sessionQuery.observeSession`（默认投影仍给
      `projections.values.agentPreset`）、`agentPresets.resolve/mount`、
      `agentDefaultModel.currentSelection`、`configEditor.edit`、`webServer.register`
      （`kind: 'exact' | 'prefix'`）、`commands.register`；
      客户端插槽 `sidebar.panellist` / `main` / `shell.overlay` / `settings.section` 都还在；
      会话行那两个（`sidebar.workspaces.session.menu.item` / `…session.row.action`）照样存在，
      但本插件 0.7.3 起不再使用——转正只走工作区右键菜单，见 §2；
    - **种子语义仍逐字节一致**：`check:seed-parity` 对着 `dsh-session@0.2.1-rc.2` 的真实
      `buildForkSeed` 跑 10 项全过（含从 `dsh-api-session-controller` 里切出边界函数现场编译比对）。
  - `0.2.2-rc.1`（桌面版 `DSH NEXT` 2.0.22-next 内置的运行时，**本次适配**；`dsh-desktop-next`
    2.0.22-next 把 `@deepseek-ai/dsh` 0.2.2-rc.1 装在自己的 `app.asar` 里）。实测结论：
    - **版本门槛仍然不用改**：`0.2.2-rc.1` 与 `0.2.2` 都落在 `^0.2.0-rc.1` 里
      （`evaluatePluginCompatibility` 返回 `undefined`），`0.3.0-rc.1` 才被拒。
    - **修掉一处一直存在的资源占用**：`sessionQuery.observeSession()` 返回的是**租约**，
      不是普通快照。`dsh-session-query` 的 `preparedLease()` 先 `refs += 1`，冷会话因此被钉在
      `SessionCorpus` 的 LRU 缓存里，只有 `[Symbol.dispose]()` 才 `refs -= 1` 并按容量淘汰。
      本插件此前读完不释放：转正逐条试候选会话、`/candidates` 逐条读标题摘要，读过的日志
      会一直挂在观察缓存里。现在两条读路径都走 `sessions.ts` 的 `observeSessionSnapshot()`
      （读完调用 `[Symbol.dispose]()`，没有这个方法就当普通快照）。
      这条不是 0.2.2 才出现的问题——`dsh-session-query@0.1.5-rc.2` 的 `preparedLease`
      已经是这个形状，只是本轮核对时才看出来。`scripts/smoke.mjs` 新增 2 项把
      「读一条还一条」变成判据。
    - 其余接口逐条核对**未变**：服务名（`sessionController` / `sessions` / `agents` / `sessionQuery` /
      `workspaceRegistry` / `agentPresets` / `agentDefaultModel` / `configEditor` / `webServer` /
      `commands` / `settings`）在 0.2.2 产物里逐个确认；
      `workspaceRegistry` 仍**没有** `setPath`、`attachSession` 仍按 realpath 硬校验 cwd；
      `agents.create` 的 `CreateAgentOptions`（`setup` 仍按 `(agentCtx, agent)` 两个参数调用）、
      `sessionQuery` 的默认投影、`agentPresets.resolve/mount`、
      `configEditor.edit`、`remote.directoryPicker.pick`，以及本插件用的客户端插槽都在
      （其中 `settings.section.icon` 是这一版新声明的，见 §2）。
      **`sidebar.session.action` 要看具体构建**：同为 `0.2.2-rc.1` 的两个桌面构建，
      `DSH NEXT` 那份声明了它、旧的 `DeepSeek Harness` 安装没有——所以插件按**声明**决定挂法，
      不按版本号（见 §2「侧边栏入口挂在哪」）。
    - **桌面版的渲染进程令牌不影响本插件**：`DSH NEXT` 在主进程里给宿主 HTTP 加了访问控制
      （`x-dsh-desktop-renderer` 头 + 403 `Browser access is disabled`），
      见 `lib/desktop-browser-access-*.js`。桌面窗口里的 fetch 由主进程的
      `onBeforeSendHeaders` 自动补这个头，插件自己的 `/dsh-temptask/api/*` 因此照旧可达。
    - **种子与注册契约仍一致**：`check:seed-parity` 对着 `dsh-session@0.2.2-rc.1` 10 项全过，
      `check:registration` 对着 `dsh-client-modules@0.2.2-rc.1` 3 项全过。
- **依赖的宿主能力**（缺失时逐项降级，**任何一种缺失都不会让插件加载失败**）：
  `sessionController`（`create` / `cancel` / `openWorkspacePath`）、`workspaceRegistry`、`commands`、
  `webServer`；配置侧在 0.1.x 用 `settings` 命名空间、在 0.2.0-rc.1 起用 `configEditor`
  （两者都没有时退回 `<dataDir>/config.json`）；客户端用 `configForms`（0.2.0-rc.1）或
  `settingsScope`（0.1.x），插槽 `sidebar.panellist` / `main` / `shell.overlay` / `settings.section`
  两条线同名。这些服务全部按可选读取。**界面侧不依赖任何宿主 Client 包**（行内图标自绘，见 §2）。
- **怎么自查**：`?` 气泡只讲用法，**版本在「设置 → 插件 → 临时任务」卡片页脚**（`插件后端 v…　·　插件界面 v…`）——
  这两个数是**插件自己的**，不要拿去和 DSH 版本比较；DSH 自身版本在 DSH 的关于页或市场里看。

升级 DSH 之后如果出现异常，先看设置卡片页脚里的插件版本，再用 `engines.dsh` 对照本插件的发布说明。

### 5.2 多个 profile 并发写同一份记录

### 并发：同一个 DSH_HOME 下多个 profile 同时运行

`tasks.json`、配置、`rootDir` 都在 DSH_HOME 级，所以**多个 profile 同时运行**（例如桌面版与 `dsh web`）时共用一份记录。
两个进程同时写时的处理：

- **写入前在锁内重读磁盘**，以磁盘内容为基准做变更（按 id 增删改），不拿本进程的内存副本整份覆盖；
- **幂等写**：变更前后内容一致就不落盘（例如 `session/disposed` 落在非任务会话上）；
- 界面与命令读到的都是磁盘现状：`GET /state` 与 `/temptask list` 会先重读一次；
- 「是否已登记」这类判断也放在锁内做，避免两个进程把同一目录登记成两条记录。

**残留窗口**：没有跨进程文件锁，理论上仍有「读盘 → 变更 → rename」这段亚毫秒级窗口内的互相覆盖。
彻底消除需要 OS 级文件锁或每任务一个文件；对人工点按钮的频率不值得，故明确记录而不是假装没有。

## 6. 开发与测试

```powershell
pnpm install
pnpm typecheck     # host + client 两套 tsconfig，strict
pnpm build         # src/ → lib/ + client/client.js
pnpm check:pack    # 发布形态自检 7 项（入口/源码/脚本是否都被 files 覆盖）
pnpm smoke         # 端到端/渲染冒烟测试（74 host + 59 client，不需要 DSH 进程）
pnpm check:registration  # 用宿主真实的 dsh-client-modules 与 SlotCore 校验注册契约与槽位声明（需要 DSH 桌面应用）
pnpm check:seed-parity   # 用宿主真实的 buildForkSeed 逐字节校验种子构造（需要 DSH 桌面应用）
pnpm check         # typecheck + build + check:pack + smoke + check:registration + check:seed-parity
```

`check:pack` 也挂在 `prepack` 上，所以 `npm pack` / `npm publish` 之前会自动跑一遍：
`files` 少写一条（例如漏了 `src`）在源码目录里跑测试是发现不了的，只有装包的人才会撞上。

`scripts/smoke.mjs`（**74 项**）用桩 Cordis 上下文挂载 `lib/index.js` 直打 HTTP 路由。
桩里的 `workspaceRegistry` **刻意复刻 DSH 的语义**（`create` 走真实 `realpath`、`attachSession`
硬校验 `cwd === workspace.path`），覆盖：时间戳目录、任务=工作区、会话只传 `cwd`、挂载、
**会话标题变化不改动节点名**（回归用例：发 `session/title` 事件后节点标题仍是目录名、且一次
`workspace.setTitle()` 都没调用）、命名接口确实已移除、`MISSING_DIR`、`CONFIRM_REQUIRED`、
**删除策略 archive：连旧会话一起归档（断言归档 2 条，而不是只归档最后一条）**、
**删除策略 keep：一条会话都不归档**、**删除运行中的任务前先 cancel 当轮**、
"目录/节点/记录三样同步清"、命令预览语义、`session/disposed → closed`、外部会话自动登记、
同名消歧、路径穿越防护（伪造 `dirName=../` 的记录必须被拒绝且根目录外文件毫发无损）、
记录损坏备份重建、启动对账丢弃幽灵记录、`autoCleanDays` 清理+归档会话、
**缺 workspaceRegistry 时拒绝建任务并回滚目录**、**`/open-root` 走官方 `openWorkspacePath` 打开任务
根目录**、**宿主不能打开文件夹时能力位为 false 且接口如实返回原因**、
**数据安全：在任务根目录里放未登记的目录/文件，`clean --all` 与 `autoCleanDays` 都不能碰它们**、
两个 host 进程并发、服务全缺失时优雅降级；
以及 **0.2.0-rc.1 的配置模型**：行配置是 volatile 引用时取到引用里的当前值、
配置来源标为 `plugin-config`、`/api/config` 走 `configEditor.edit`（且不落 `config.json`、
未改动字段原样保留）、改完根目录立刻生效、`loader/volatile-update` 后重读引用、
没有 `configEditor` 的宿主仍写 `config.json`、以及
**`Config` schema 契约**（4 个字段；schemastery 3.18.4 上标 volatile，3.18.2 上不标）；
最后是**转正**：`seed` 纯函数 4 项（空日志 / 只有半轮 → 没有边界；一整轮 → 前缀 +
`session/end-seed`（seq、时间戳、`data.inherited`）；边界之后只吞「不开新回合」的事件，
三种开新回合的事件各自截断；`seq` 与下标不一致时拒绝造种子），
以及端到端 11 项（缺 `confirm` → `CONFIRM_REQUIRED`；校验矩阵：非法名字 / 目标已存在 /
父目录是文件 / 落在任务根目录内 / 父目录为空，且**任一失败都不许动原目录**；
成功路径断言**目录真的搬走**（原路径消失、新路径存在、`moved: 'rename'`）、
**旧节点被删、新节点标题 = 新目录名**、**种子会话的确切形状**（`meta.cwd` = 新家、
`parentSession` = 旧会话、`isSeeded`、`agentPreset` 跟着来源会话、`agentOptions` 来自
`agentDefaultModel`、预设真的 `mount` 过、`seed` 末条是 `session/end-seed`）、
旧会话归档 + 记录移除 + `pendingOpen` 指向新会话；
`carry=false` 走官方 `sessionController`（不碰种子）；两条降级链（读不到事件流 / 没有已完成回合）
都必须**如实说明原因**且转正照常完成；命令通道先预览后执行、预览阶段目录不动）。

`scripts/smoke-client.mjs`（**62 项**）按 DSH 的方式装载 `client/client.js`
（`window.__ModuleLoader__`），断言工厂**只** `require("react")`（任何对宿主包的 require 都会让这条桩
直接失败）、注册了「那一行 + 兜底空面板 + 浮层×2 + 设置卡片」、
**转正没有任何会话级槽位**（两个历史槽位都被钉成禁止项）、
**面板行的 `order` 取负值**（排到官方「插件」面板行 `order: 0` 之前，紧贴「新建会话」）、
**行的 `label` 是 i18n thunk：切换语言后再取必须得到另一种语言**（官方 `PanelRow` 每次投影都会重读它）、
宽栏那行自己的标签文字只出现一次、**六个**自绘字形（断言 `data-tt-icon` / `data-tt-mark`，
且产物里不再出现宿主图标包的 require、不再出现 emoji 兜底字形、没有外链资源）、
构建产物里带着限定作用域的隐藏规则、窄栏只留图标、
**按钮按宿主能力在"打开根目录 / 复制根目录"之间切换**（含能力未知时按复制渲染）、
**兜底面板渲染 null（点那一行不会出现任何页面）**、浮层各态渲染正确
（help / notice / clean / **齿轮设置的两档策略与选中态**）、
**清理确认框按策略如实描述并标出「运行中」**、`settingsScope` 与 `locale` 缺失时各自降级，
并把各组件真渲染一遍（`react-dom/server`）。

**转正的客户端覆盖**（18 项）：面板默认值（`新目录名` = **会话标题洗成合法目录名** → 摘要 →
时间戳、`目标父目录` = localStorage 优先、其次 `/state` 的 `home`、成功后写回）、
**认人**（`describeTask` 三级回落、`visiblePromoteTasks` 的"默认只给有节点的 / 全都没有时退回全部"、
`folderNameFromText` 按 host 的 `validateName` 规则洗非法字符·空白·结尾点·Windows 保留名·超长，
以及面板里真的渲染出标题、摘要、`N 条会话`、「无节点」标记与「显示全部（N）」开关）、
预选（tray 带过来的 taskId / 无效 taskId 回落）、空列表空态、表单 → 确认 → 结果卡三步、
提交体固定带 `confirm: true` 且字段正确、
失败时 `message` 与 `hint` **都**渲染进表单（`TARGET_EXISTS` / `DIR_BUSY` 判据来自 `data-tt-promote-error`）、
**工作区右键菜单**（`resolve` 按 `workspaceId` 反查、非本插件的任务与快照缺席时都返回空数组、
order 250、有菜单服务时同时注册 `contextMenu.icon` 且 key 带包命名空间；没有菜单服务时两者都不注册
且不报错）、目录选择器的四种形态（桌面全局 / `remote.directoryPicker` / 都没有 → 隐藏「浏览…」，
以及取消与失败）、爱心按钮在宽栏出现、窄栏不出现。

**候选列表的 host 覆盖**（4 项）：`/candidates` 带上标题（读官方 `title` 投影）与首条消息摘要
（跳过只有附件的空消息、压平空白、超长截断）、`sessionCount`、读满上限后如实报告 `skipped`、
以及宿主没有 `sessionQuery` 时 `describeSessions: false` 且列表照常给（只显示时间戳）。

**观察租约的归还**（2 项）：桩的 `observeSession` 可以返回 0.2.x 那种带 `[Symbol.dispose]`
的租约（`newState({ leaseObservations: true })`），断言 `/candidates` 与「转正逐条试候选」
这两条读路径**读一条还一条**。这一条防的是"读了会话日志却不释放租约"——那种情况下
一切功能看起来都正常，只是宿主的内存里会挂着读过的日志。

`scripts/check-seed-parity.mjs`（**10 项**，没有 DSH 的机器上自动跳过）把"我们照抄了官方语义"
这句话变成可执行的判据：它从宿主包里解析出 `@deepseek-ai/dsh-session/fork`，**真的调用**
官方 `buildForkSeed`，与我们 `src/seed.js` 的输出在 8 组事件流上逐字节比对 `JSON.stringify`；
边界函数 `latestCompletedPrefixBoundary` 则是从 `dsh-api-session-controller` 的产物里按花括号配平
**切出源码现场编译**再比对返回值（这一条专门防止"拿我们自己的边界去比我们自己的种子"这种自证）。
任何一条不等，说明宿主改了 fork 语义而 `src/seed.ts` 没跟上——这正是这条校验存在的意义。

`scripts/check-registration.mjs`（**4 项**）补上前面那些桩测不到的两环：

1. 它加载**宿主真实的** `@deepseek-ai/dsh-client-modules`，按浏览器的顺序装好
   `window.__ModuleLoader__` 队列门面，然后走一遍宿主那条判据（`loadBundle(url)` →
   `factories.has(row.id)`）。这条判据要求**ModuleLoader 的注册 id 必须等于包名**
   （`row.id` 就是加载器条目名），所以注册 id 由 `scripts/build-client.mjs` 从
   `package.json` 的 `name` 现读，不再手写。
2. 它把本插件注册的每一个槽位喂给宿主**真实的 `SlotCore`**，确认这些槽位在宿主的声明表里。
   `slots.register` 遇到未声明的槽位会当场抛错，而槽位名写错的后果是**静默**的——
   `slots.inject` 等一个永不到来的声明，那一块界面就不出现，冒烟测试的桩又会照单全收。
   声明不是抄在脚本里的表，而是从布局 / 侧边栏 / 设置 / 工作区这四个客户端包的产物里现读
   （官方把它们写成 `"<名字>": { kind: "…", scope: "…" }` 的字面量），所以宿主改名或移动槽位时
   这条判据会自己失败。桩里的 `slots.inject` 也照真实语义只在**已声明**时才执行回调——
   否则老宿主缺 `settings.section.icon` 会被误判成插件注册错了槽位。

宿主代码的位置按版本换过地方，脚本按顺序找：`DSH_APP_ROOT` 环境变量 →
`C:\Program Files\DSH Desktop\resources\app\node_modules\…`（0.1.x 三方桌面版）→ 本包依赖。
**0.2.x 起官方桌面版把 dsh 运行时打包进了 `app.asar`**：0.2.1-rc.2 那一代在
`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar`，`DSH NEXT` 那一代在
`C:\Program Files\DSH NEXT\resources\app.asar`。普通 Node / ripgrep 都读不到 asar 内部的文件，
所以要在新宿主上跑这两项得先解包，再指过去：

```powershell
# 本地脚手架（下划线开头的目录已被 .gitignore 忽略，不入库）：
# 从 app.asar 里按需解出需要的包（内置最小 asar 读取器，不依赖任何 asar 工具）
node _asar/extract.mjs "C:\Program Files\DSH NEXT\resources\app.asar" _asar/next `
  dsh-session dsh-api-session-controller dsh-client-modules dsh-workspace dsh-client-ui-workspace `
  dsh-agent-loop dsh-app-boot dsh-config-editor dsh-session-query dsh-agent-preset-registry `
  dsh-agent-default-model dsh-commands dsh-host-webserver dsh-session-projection `
  dsh-api-workspace-controller dsh-official-bundles dsh-home-paths dsh-launch-environment `
  dsh-atomic-write dsh-package-manifest cordis cordis-plugin-loader cordis-plugin-group `
  resolve.exports semver js-yaml

$env:DSH_APP_ROOT = "$PWD\_asar\next"   # 指向解出来的树（脚本找 <root>/node_modules/@deepseek-ai/...）
npm run check:registration
npm run check:seed-parity
```

`_asar/extract.mjs` 只按包名解到 `<out>/node_modules/<包>`；`dsh-app-boot` 的自有依赖
（`js-yaml`、`semver`、`resolve.exports`、`@eslint-community/regexpp`、`ajv`）要按同样方式
落到 `node_modules/<包>` 才能被 `import` 解析到，`probe-compat.mjs` 才跑得起来。

`_asar/probe-compat.mjs` 用宿主自己的 `evaluatePluginCompatibility` 判版本门槛
（`^0.2.0-rc.1` 覆盖 `0.2.1-rc.2` / `0.2.1-rc.3` / `0.2.2-rc.1` / `0.2.2`，`0.3.0-rc.1` 被拒）；
`_asar/find-bytes.mjs` 在 asar 的字节里搜字符串，用来确认桌面版改了哪些全局桥的名字。

脚本会自动适配两代 `makeRequire` 签名（0.1.x 是 `(edges)`，0.2.x 是 `(ownerId, edges)`），
本机没有 DSH 时该项自动跳过（打印原因并以 0 退出），不影响 `npm run check`。

## 7. 发布前检查清单

**自动化覆盖边界**：host 测试全部跑在**桩 Cordis 上下文**上，client 测试全部是 `react-dom/server` 的
**静态渲染**。也就是说：业务逻辑与各条降级路径已覆盖，**真实 DSH 与真实 DOM 下的表现需要人工验收一遍**。

### 需要人工验收（按出错后果排序）

1. **数据安全（唯一"一错就丢数据"的地方）**：在 `~/.dsh/dsh-temptask/` 里手动放一个**没被登记**的
   目录 + 文件，再跑 `/temptask clean --all --yes`，并让 `autoCleanDays` 清一次 → 那个目录必须毫发无损。
   （自动化里已有等价的桩用例，但真文件系统上值得再确认一次。）
2. **那一行的真实外观**：页面上「临时任务」是否只出现一次、边框是否只有一圈、hover 颜色是否正确、
   `＋ 临时任务 │ 🗑 ⧉ ? ⚙` 在侧边栏宽度里是否挤。这两处 CSS 是按读到的官方类名做的 `:has()` 手术，
   只有真 DOM 能证伪。
3. **不导航**：鼠标点主区 = 新建；键盘 Tab 到那一行按 Enter = 闪一下回到会话，**中心列不能变空**。
4. **打开根目录**：点下去资源管理器应弹出；若宿主不支持，应给提示而不是静默。
5. **重启 DSH**：任务节点/会话/`tasks.json` 都还在，`?` 里 `插件后端 v… · 插件界面 v…` 一致。
6. **切语言**：英文界面下那一行 tooltip、`?` 气泡、齿轮文案要跟着变。
7. **`?` 悬浮收起**：鼠标进出气泡；以及"点完 `?` 不碰它、直接移开鼠标"也要关。
8. **窄栏**：侧边栏折叠后只剩 ＋，点它应能新建。
9. **设置表单（0.2.0 起）**：「设置 → 插件 → 临时任务」里能改根目录 / 自动清理天数，
   改完**不重启**就该生效（改 `rootDir` 后新建任务落到新目录）；设置卡片里的「配置来源」应显示
   「DSH 插件配置」，profile 的 `cordis.patch.yml` 里本插件那一行应该长出 `config:` 段。
10. **两半版本**：0.2.x（`rc.1` / `rc.2` 实测）上重启后设置卡片页脚的两半都应显示**同一个版本号**（就是
    `package.json` 的 `version`，两边现在都从它取，不再手写；后端是 Node 侧的编译产物，
    改完必须重启 DSH 才会换）。
11. **转正（0.5.0 起最该先试的一条）**：挑一个**真的聊过几轮**的临时任务 →
    点爱心 → 填新名与父目录 → 转正。要看四件事：
    (a) 新目录里文件齐全、旧目录已消失；
    (b) 新节点标题是**新目录名**、旧节点不见了；
    (c) 新家那条会话打开后**能看到完整旧对话**、并且还能接着聊（工具/终端都在新目录里工作）；
    (d) 旧会话从侧边栏消失（归档）。另外故意在**会话还开着并且正在跑**的时候转正一次，
    应当得到 `DIR_BUSY` 的提示而不是半个状态。
    自动化里这条链路的桩已覆盖（含 `seed` 的字节级形状），但**真实的 agents 工厂 + 真实的
    Windows 文件占用**只有真机能证伪。

### 发布前需要人工确认

- `package.json` 的 `repository` / `homepage` / `bugs` / `author` 与仓库一致；
- **真安装形态**：开发时用 `link:` 安装即可，发布形态是 tarball —— 建议 `npm pack` 后在**临时 profile** 里
  `dsh plugin --profile <profile> add ./aeroscis-dsh-temptask-<版本>.tgz` 启动验证一次；
- **卸载**：`dsh plugin --profile <profile> remove @aeroscis/dsh-temptask` 之后 profile 仍能正常启动
  （语义是保留任务目录与 `tasks.json`）。

### 已知限制

- **不删会话**：只能归档（DSH 未提供删除 API：日志仅追加、存储层无删除或保留接口，见 §4 与 README 的《数据在哪》）；
- **跨进程并发**只保证「写前重读 + 按 id 合并」，仍存在亚毫秒级残留窗口（自动化用例是同进程双实例模拟）；
- **无障碍**：那一行内部控件位于官方 `aria-hidden` 字形槽内，屏幕阅读器无法读取；
  等价动作在「设置 → 插件 → 临时任务」与 `/temptask` 命令里都可键盘到达。
- **转正搬目录会被"占用"挡住**（Windows 上最常遇到）：活着的会话、正在跑的回合，或者侧边栏终端
  仍握着那个 cwd 时，`rename` 会失败。本插件把它翻译成 `DIR_BUSY` 并提示「先关掉该任务的会话/终端
  再重试」——**此时不会有任何东西被改动**（搬目录是第一步，失败即整体中止）。
- **转正后旧对话不会"跟着"旧节点**：旧会话按现有策略归档（日志仍在磁盘；可在侧栏「全部对话（显示已归档）」
  里取消归档，但它不会再出现在旧节点下），新家得到的是复刻出来的新会话。想保留旧会话就改设置
  `onDeleteSessions: keep`（它会落到"未分组"）。
- **转正只复刻"已完成的一轮"**：最后一次 `turn/end` 之后还没收尾的内容不会被继承（那部分本来
  就没有可信的结束状态）；没有已完成回合时会退化成空会话。
- **转正的目标不能落在任务根目录内部**：那会被自动登记逻辑当成新的临时任务，等于原地打转。
