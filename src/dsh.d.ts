/**
 * dsh-temptask — DSH 接口的最小环境声明。
 *
 * 为什么需要这个文件：DSH 以「已打包的 JS」发布（`@deepseek-ai/dsh-*` 的 lib/*.js），
 * 包内**不携带 .d.ts**，因此插件无法直接 import 官方类型。这里只声明本插件真正
 * 用到的那些叶子契约——字段与签名逐条抄自当前 DSH 版本的 live Inspect 目录
 * （Service/Event/Slot 目录），不是猜测，也不覆盖未使用的 API。
 *
 * 本文件是全局脚本（无 import/export），因此同时给 host 与 client 提供全局符号。
 */

/* ─────────────────────────── 通用 ─────────────────────────── */

interface DshLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
  debug?(message: string): void;
}

/** Cordis fiber：本插件只读 `entry`（配置写入要拿它当身份）。 */
interface DshFiberLike {
  readonly uid?: string | null;
  readonly entry?: DshConfigEntryLike;
}

/** Cordis Context：只列出本插件使用的方法。 */
interface DshContext {
  readonly logger?: DshLogger;
  /** 插件自己的 fiber（`entry` = profile 里那一行）。旧宿主上可能没有。 */
  readonly fiber?: DshFiberLike;
  /** 可选服务读取：拿到 undefined 时必须自行降级。 */
  get<T = unknown>(name: string): T | undefined;
  /** 硬依赖注入：依赖出现后才执行回调，随该 fiber 卸载自动回收。 */
  inject(names: string[], callback: (ctx: DshContext) => void | (() => void)): () => void;
  on(
    event: string,
    listener: (...args: never[]) => void,
    options?: { prepend?: boolean; global?: boolean },
  ): () => void;
  effect(callback: () => void | (() => void), label?: string): () => void;
}

/* ─────────────────────── host 服务契约 ─────────────────────── */

/** `ctx.commands` — 人类命令注册表。 */
interface DshCommandResult {
  kind: 'success' | 'error';
  text?: string;
}
interface DshCommandInvocation {
  readonly agent: { readonly id: string };
  readonly rawInput: string;
}
interface DshCommandDefinition {
  name: string;
  description: string;
  input?: { hint: string; attachments?: boolean };
  recordInput?: boolean;
  handler(invocation: DshCommandInvocation): DshCommandResult | Promise<DshCommandResult>;
}
interface DshCommandsService {
  register(definition: DshCommandDefinition): () => void;
}

/** `WebServer` / `connection.admit` 已认证的 Peer 身份（只读本插件需要的最小字段）。 */
interface DshPeerLike {
  readonly principal?: { readonly kind?: string };
  readonly signal?: AbortSignal;
}

/** `ctx.connection` 的最小准入面（0.2.x `WebServer` 未向路由传 `peer` 时由路由显式调用）。 */
type DshPeerAdmission =
  | { readonly peer: DshPeerLike }
  | { readonly rejection: 401 | 403 | 503 };

interface DshConnectionService {
  readonly trustedHosts?: unknown;
  admit?(req: import('node:http').IncomingMessage): DshPeerAdmission;
}

/** `ctx.webServer` — 浏览器 HTTP 载体。 */
interface DshWebRoute {
  kind: 'exact' | 'prefix';
  path: string;
  handler(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    peer?: DshPeerLike,
  ): void | Promise<void>;
}
interface DshWebServerService {
  /** 真实 `@deepseek-ai/dsh-host-webserver` 监听地址（离线最小测试桩不带该字段）。 */
  readonly host?: string;
  register(route: DshWebRoute): () => void;
}

/** `ctx.settings` — 官方配置服务。 */
interface DshSettingsScope {
  get(): unknown;
  set(key: string, value: unknown): Promise<void>;
  unset(key: string): Promise<void>;
  watch(callback: () => void): () => void;
  dispose?(): void;
}
interface DshSettingsService {
  readonly writable?: boolean;
  /**
   * 0.1.x 的「插件注册 settings 命名空间」入口。
   * **0.2.0-rc.1 起已移除**：新宿主的 settings 服务（`SettingsForms`）只投影各插件
   * 条目 Config schema 里的 volatile 字段，没有 `register`。因此这里是可选的。
   */
  register?(
    namespace: string,
    schema: unknown,
    options?: { base?: unknown },
  ): DshSettingsScope;
}

/**
 * `ctx.configEditor` — 0.2.0-rc.1 起插件配置的写入口。
 * 它把配置写进 profile 的 cordis 补丁（`cordis.patch.yml`），
 * 与官方「设置 → 插件」表单改的是同一处。
 */
interface DshConfigEntryLike {
  readonly id?: string;
  readonly name?: string;
  readonly options?: { readonly id?: string; readonly name?: string };
}
interface DshConfigEditorService {
  /**
   * 校验、落盘并让 Loader 重新对账一次配置。
   * @param entry 当前 Loader 条目（用 `ctx.fiber.entry` 拿）。
   * @param change 由「当前行配置 + 继承层」推出**完整**的下一份行配置。
   */
  edit(entry: unknown, change: (current: unknown, inherited: unknown) => unknown): Promise<void>;
}

/**
 * `ctx.desktopFiles` — 宿主桌面文件操作（`@deepseek-ai/dsh-api-workspace-files`，
 * DSH 0.2.3-alpha.3 起提供）。它先经宿主文件系统核对路径，桌面不可用或路径没有
 * 宿主映射时抛错。更早的宿主没有这个服务，退回 `sessionController` 的同名能力。
 */
interface DshDesktopFilesService {
  /** 这份部署能不能把宿主路径交给桌面。 */
  canOpen(): boolean;
  /**
   * 打开（或 `action: 'reveal'` 定位）一个宿主路径。
   * 第二个参数是**必需**的 AbortSignal：实现第一行就 `signal.throwIfAborted()`。
   */
  open(
    request: { path: string; action?: 'reveal'; application?: string },
    signal: AbortSignal,
  ): Promise<{ opened: true }>;
}

/** `ctx.sessionController` — 会话业务面（`ctx.remote.session` 的 host 实现）。 */
interface DshSessionControllerService {
  /**
   * 创建或幂等收养一个普通会话。
   *
   * `cwd` 与 `workspaceId` 互斥（0.4.0-rc.1 起宿主会直接拒绝同时传两者）：
   *   - 传 `workspaceId`：在目标工作区的默认环境主目录里建会话，并由宿主把它挂进该工作区
   *     （0.4 的新宿主走这条，省掉「建完再 attach」的窗口）；
   *   - 只传 `cwd`：建一条「有工作目录、但不绑定任何工作空间」的会话（旧宿主走这条，
   *     建完再由插件显式 `attachSession`）。
   */
  create(request: {
    cwd?: string;
    workspaceId?: string;
    sessionId?: string;
    agentPreset?: string;
  }): Promise<{ sessionId: string; agentPreset?: string }>;
  /**
   * 中止某会话正在进行的回合（UI 上「停止」按钮的同一个入口）。
   * 注意：**不能**用它销毁会话本身——会话对象的生命周期归创建它的 agent 工厂所有。
   */
  cancel?(request: { sessionId: string }): Promise<unknown>;
  /**
   * 读某会话**被动执行状态**（DSH 0.2.3-alpha.3 起有）。`running` 才是「正在跑一轮」，
   * 与「会话还在内存里」（`sessions.get() !== undefined`）不是一回事：0.3.x 的会话是
   * 存储持有的，回合结束后仍留在 store 里，所以不能拿"在内存里"当运行判据。
   *
   * 实现（`state/controller.ts` 的 `readState`）：Agent 活着时直接读 `agent.status`，
   * 不去读持久化；没有 Agent 时才做一次历史观察。因此调用方应先判"在内存里"再问它，
   * 免得对每条冷任务都读一次盘。
   */
  state?(
    request: { sessionId: string },
    signal: AbortSignal,
  ): Promise<{ readonly running?: boolean; readonly active?: boolean } | undefined>;
  /**
   * 宿主桌面能否打开/定位路径（无 GUI 宿主为 false）。
   * @deprecated DSH 0.2.3-alpha.3 起由 `ctx.desktopFiles.canOpen()` 接管；这里只留给旧宿主。
   */
  canOpenWorkspacePath?(): boolean;
  /**
   * 在宿主桌面的文件管理器里打开（或 `action: 'reveal'` 定位）一个**路径**。
   * 它接受任意路径、不限于已注册的工作区——本插件用它打开任务根目录。
   * @deprecated DSH 0.2.3-alpha.3 起由 `ctx.desktopFiles.open()` 接管；这里只留给旧宿主。
   */
  openWorkspacePath?(
    request: { path: string; action?: 'reveal' },
    signal?: AbortSignal,
  ): Promise<{ opened: boolean }>;
}

/** 新会话的初始存储元数据（`SessionHeaderMeta` 里本插件用到的字段）。 */
interface DshSessionMeta {
  cwd?: string;
  parentSession?: string;
  /** 0.4 起 `ctx.agents.create()` 禁止带它；带历史的会话走 `sessionData.create()`。 */
  isSeeded?: boolean;
  agentPreset?: string;
}

/**
 * `ctx.sessionData` — 会话可写数据的创建入口（DSH 0.4.0-rc.1 起）。
 *
 * 0.4 的 `ctx.agents.create()` 只接受空会话：带 `seed` / `inheritedEventCount` /
 * `meta.isSeeded` 会在进入工厂前抛 `AGENT_INVALID_OPTIONS`。带历史的新会话要先用
 * `sessionData.create(sessionId, meta, { seed, inheritedEventCount })` 取得可写数据，
 * 再交给 `ctx.agents.createFromData(data, { agentOptions, setup })` 启动并发布。
 */
interface DshSessionDataService {
  create(
    sessionId: string,
    meta?: DshSessionMeta,
    options?: {
      seed?: readonly Record<string, unknown>[];
      inheritedEventCount?: number;
    },
  ): Promise<unknown>;
}

/** `ctx.agents` — agent 注册表与工厂（sessionController 不可用时的降级路径）。 */
interface DshAgentsService {
  /**
   * 取内存里活着的 Agent（`ctx.agents.get`）。用它当"运行中"的廉价前置判据：
   * 没有 Agent 就一定没有回合在跑，而 `sessionController.state()` 对没有 Agent 的会话
   * 会退化成读一次持久化历史——`/state` 是 2.5 秒轮询的热路径，不能对每条空闲任务都读盘。
   * @param id - 会话 id。
   * @returns 活着的 Agent，或 undefined。
   */
  get?(id: string): { readonly id?: string } | undefined;
  /**
   * 建一条会话（可选带种子）。
   *
   * 字段来自官方 `CreateAgentOptions`（`dsh-tool-cordis` 的 api-catalog）：
   * 只有 `sessionId` 必填，其余都是可选的；`seed` / `inheritedEventCount` / `meta.isSeeded` /
    * `meta.parentSession` 正是旧宿主上官方 `sessionController.fork()` 用的那几项——本插件的
    * 「转正」在旧宿主上走同一条路，只把 `meta.cwd` 指向新家。**0.4 起带种子调用会被宿主拒绝**
    * （见 `DshSessionDataService` 与 `createFromData`）。
   */
  create(options: {
    sessionId: string;
    meta?: DshSessionMeta;
    seed?: readonly Record<string, unknown>[];
    inheritedEventCount?: number;
    agentOptions?: { provider: string; model: string };
    /**
     * Agent 发布前的装配回调。官方会用 `ctx.agentPresets.mount(ctx, presetId)` 当它，
     * 缺了这个回调的会话拿不到预设里的工具/技能——所以能探测到 agentPresets 时必须传。
     */
    setup?: (agentCtx: unknown, agent: unknown) => void | Promise<void>;
  }): Promise<{ agent: { readonly id: string } }>;
  /**
   * 启动一份新建、导入或 fork 得到的可写会话数据（DSH 0.3.0-rc.4 起）。
   * 0.4 起带种子/继承历史的会话只能走这里；数据所有权在进入时转移。
   */
  createFromData?(
    data: unknown,
    options?: {
      agentOptions?: { provider: string; model: string };
      setup?: (agentCtx: unknown, agent: unknown) => void | Promise<void>;
    },
  ): Promise<unknown>;
  get(id: string): unknown;
}

/**
 * `ctx.sessionQuery` — 会话历史的只读查询面。
 * 本插件只用它读「来源会话的事件流」，用来造 fork 种子（不写、不改任何东西）。
 */
interface DshSessionObservation {
  readonly header: { readonly id?: string; readonly cwd?: string };
  /** 完整事件前缀（含继承来的部分），每条都带 `seq`。 */
  readonly events: readonly Record<string, unknown>[];
  readonly inheritedEventCount?: number;
  /** 默认投影模式下才有；`agentPreset` 是这条会话当前生效的预设。 */
  /**
   * 默认投影模式下才有。`agentPreset` 是这条会话当前生效的预设；
   * `title` 是官方 `dsh-session-title` 折叠出的标题视图（`titleProjectionDefinition`，key 为 `title`，
   * 还没生成过标题时是 null）——转正候选列表用它认人。
   */
  readonly projections?: {
    readonly values: { readonly agentPreset?: string; readonly title?: string | null };
  };
}
interface DshSessionQueryService {
  observeSession(sessionId: string, options?: { projectionMode?: string }): Promise<DshSessionObservation>;
  /**
   * 列出全部会话记录（含只在持久化里、没加载进内存的冷会话）。
   * 「修复」用它找**孤儿会话**：`header.cwd` 在任务根目录下、但那个目录已经不存在了
   * （典型来源：转正时搬走的临时目录）。
   */
  listSessions(signal?: AbortSignal): Promise<
    readonly {
      readonly header: {
        readonly id?: string;
        readonly cwd?: string;
        readonly createdAt?: number;
      };
    }[]
  >;
}

/**
 * `ctx.agentPresets` — Agent 预设注册表。
 * 官方建会话时用它解析预设并 `mount` 出 `setup`；转正复刻会话要走同一套装配。
 */
interface DshAgentPresetsService {
  resolve(presetId?: string): Promise<{ id: string }>;
  mount(agentCtx: unknown, presetId: string): Promise<void> | void;
}

/** `ctx.agentDefaultModel` — 官方建会话时给的 `agentOptions` 就来自这里。 */
interface DshAgentDefaultModelService {
  currentSelection(): { provider: string; model: string };
}

/** `ctx.sessions` — host 侧会话存储。 */
interface DshSessionsService {
  get(id: string): unknown;
  list(): unknown[];
}

/**
 * `ctx.workspaceRegistry` — 持久化工作区注册表。
 * 侧边栏的「工作区节点」就是它；本插件用「目录 == 工作区」把任务做成节点。
 */
interface DshWorkspaceEntity {
  readonly id: string;
  /**
   * 旧宿主（≤0.3.x）上的 realpath 归一化路径；0.4 起工作区记录不再自带目录。
   * 读取目录一律走 `workspaceDirectory()`：新宿主用 `defaultEnvironmentId` 查
   * `environments.mainDirectory()`，只有旧宿主才退回这个字段。
   */
  readonly path?: string;
  /** 0.4 起：工作区拥有的默认环境 id；新会话从这个环境的主目录起步。旧宿主没有。 */
  readonly defaultEnvironmentId?: string;
  readonly title: string;
  readonly sessionIds: string[];
  /** 设置节点标题（本插件不调用它；节点名默认就是目录 basename，改名交给用户/官方 UI）。 */
  setTitle(title: string): Promise<void>;
  /**
   * 把一个已存在的会话挂进本工作区。
    *
    * 旧宿主：会话 `header.cwd` 的 realpath 必须等于工作区路径，否则抛错。
    * 0.4 起：不再比较目录；任何已存在且未被其他工作区记账的会话都能加入，已被另一个
    * 工作区记账的会话会以 `WorkspaceSessionOwnedError`（code `WORKSPACE_SESSION_OWNED`）被拒绝。
   */
  attachSession(sessionId: string): Promise<void>;
}

interface DshWorkspaceRegistryService {
  /** 路径必须已存在（内部 realpath 归一化；不存在会 ENOENT）。 */
  create(path: string, title?: string): Promise<DshWorkspaceEntity>;
  /** 0.4 起的环境存储：工作区默认环境的主目录从这里读；旧宿主没有。 */
  readonly environments?: {
    mainDirectory(environmentId: string): string;
  };
  get(id: string): DshWorkspaceEntity | undefined;
  list(): DshWorkspaceEntity[];
  /** 删除注册表记录（不删目录、不删会话日志）。 */
  delete(id: string): Promise<boolean>;
  resolveByPath(path: string): Promise<DshWorkspaceEntity | undefined>;
  /**
   * 归档会话（清理任务时顺带把它的会话收进归档，而不是丢在「未分组」）。
   *
   * 0.4 起会话还有活动（运行中的回合、任务、子 agent 等）时默认拒绝归档；传
   * `{ stopActivity: true }` 会跳过活动检查，并先经 `workspace/session-stop` 停掉它的工作。
   * 旧宿主忽略第二个参数。
   */
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>;
}

/* 说明：本插件**不使用** `ctx.sessionTitle`。
 * 会话标题由 DSH 自己渲染在会话行上；把它写回工作区标题会让节点每轮改名，
 * 并覆盖用户的手动改名——所以那条路径被显式删掉了（见 workspaces.ts 的注释）。 */

/** `session/created` 与 `session/disposed` 的载荷（只取本插件需要的叶子字段）。 */
interface DshSessionLike {
  readonly id: string;
  readonly header?: { readonly cwd?: string; readonly id?: string };
}

/** `session/event` 的载荷。 */
interface DshSessionEventLike {
  readonly type?: string;
}

/* ─────────────────────── client 契约 ─────────────────────── */

interface DshSlotRegistrationOptions {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  label?: string | (() => string);
  locale?: string;
}
interface DshSlotsService {
  register(
    options: DshSlotRegistrationOptions,
    component: (props: never) => unknown,
  ): () => void;
  inject(key: string, callback: () => (() => void) | void): () => void;
}

/**
 * 客户端 `ctx.contextMenus` —— 右键菜单贡献（dsh-client-ui-context-menu 提供）。
 *
 * 官方工作区菜单就是用它注册的（target: `workspace`，rename order 100 / delete order 300），
 * 第三方插件贡献同一 target 的条目会与官方条目按 order 合并进同一个菜单。
 * `resolve` 每次打开菜单时调用，返回空数组 = 本条不出现（官方用它做能力门控）。
 * 菜单图标走 `contextMenu.icon` 槽（keyed）：条目给 `icon: { key }`，槽里按 key 出对应字形；
 * 不给 icon 也能用，只是菜单行上没有图。
 */
interface DshContextMenuTarget {
  /** 菜单打开在什么对象上；本插件只消费 `workspace`。 */
  readonly kind: string;
  readonly value: { readonly workspaceId?: string; readonly displayTitle?: string };
}
interface DshContextMenuContribution {
  /** 0.4 起必填：同一 target 内的贡献 id（菜单项内部 id 以它为前缀）。 */
  readonly id: string;
  readonly target: 'workspace' | string;
  readonly order: number;
  resolve(
    value: { workspaceId?: string; displayTitle?: string },
    signal?: unknown,
  ): Array<{
    id: string;
    label: string;
    icon?: { key: string };
    danger?: boolean;
    separatorBefore?: boolean;
    run: () => void;
  }>;
}
interface DshContextMenusService {
  register(contribution: DshContextMenuContribution): () => void;
}

interface DshLocaleSnapshot {
  id: string;
}
interface DshLocaleService {
  register(namespace: string, locale: string, dict: Record<string, string>): () => void;
  register(namespace: string, dicts: Record<string, Record<string, string>>): () => void;
  bind(namespace: string): (key: string) => string;
  getLocale?(): DshLocaleSnapshot;
  subscribe?(callback: () => void): () => void;
}

/** 客户端 sessions 服务（0.1.x：`open` 只能打开客户端已知的会话）。 */
interface DshClientSessionsService {
  open(id: string): void;
}

/**
 * 客户端 `ctx.uiWorkspace` —— **0.2.0-rc.1 打开会话的正规入口**。
 * 旧宿主的 `ctx.sessions.open(id)` 在新宿主里不存在（`ctx.sessions` 已换成
 * retain/binding/scope/fork 那套底层面），打开会话统一走 `openSession(target)`。
 */
interface DshUiWorkspaceService {
  openSession(target: string): void;
}

/** 客户端 layout 服务：主面板选择。 */
interface DshLayoutService {
  selectPanel(panelId: string | null): void;
  toggleSidebar(): void;
}

interface DshClientSettingsScope {
  getSnapshot(): { status: string; value?: unknown; writable?: boolean };
  load?(): unknown;
  subscribe?(callback: () => void): () => void;
  set(key: string, value: unknown): Promise<void>;
  unset(key: string): Promise<void>;
  dispose?(): void;
}
/** 0.1.x：`ctx.settingsScope.bind({ namespace })`。 */
interface DshSettingsScopeBinder {
  bind(options: { namespace: string }): DshClientSettingsScope;
}

/**
 * 0.2.0-rc.1：`ctx.configForms.get(entryId)` —— 客户端侧的插件配置表单。
 * `entryId` 就是 profile 里那一行的 id（本插件为 `dsh-temptask`）。
 * 写入走远程 `settings.mutate`；`set` 返回是否被宿主接受（false = 被拒/只读）。
 */
interface DshClientConfigForm {
  getSnapshot(): { status: string; value?: unknown; writable?: boolean };
  subscribe(listener: () => void): () => void;
  set(field: string, value: unknown): Promise<boolean>;
  unset(field: string): Promise<boolean>;
}
interface DshConfigFormsService {
  get(entryId: string): DshClientConfigForm;
}

/* ─────────────────────── 浏览器侧全局 ─────────────────────── */

interface DshModuleLoaderRegistration {
  id: string;
  factory(require: (spec: string) => unknown): unknown;
}
interface Window {
  __ModuleLoader__: {
    load(registration: DshModuleLoaderRegistration): void;
  };
}

/* ─────────────── 可选依赖（动态 import，可能不存在） ─────────────── */

declare module '@deepseek-ai/dsh-settings' {
  /** 把普通命名空间名变成 DSH 认可的 settings namespace 品牌类型（运行期等价）。 */
  export function settingsNamespace(namespace: string): string;
}

declare module '@deepseek-ai/schemastery' {
  /** schemastery 字段：只声明本插件用到的可链式方法。 */
  export interface SchemasteryField {
    default(value: unknown): SchemasteryField;
    description(text: string): SchemasteryField;
    /** 3.18.4 才有；旧宿主上是 undefined（见 config.ts 的 `live()`）。 */
    volatile?(): SchemasteryField;
  }
  /** schemastery 的 z：本插件只用到最小子集。 */
  export interface SchemaLike {
    object(shape: Record<string, unknown>): unknown;
    string(): SchemasteryField;
    number(): SchemasteryField;
    const<T>(value: T): SchemasteryField;
    union(list: readonly unknown[]): SchemasteryField;
  }
  const z: SchemaLike;
  export default z;
}
