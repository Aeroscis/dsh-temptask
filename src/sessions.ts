/**
 * dsh-temptask — 会话创建（host 侧）。
 *
 * 关键事实（来自当前 DSH 版本的 live Inspect 目录与源码）：
 *   - 没有公开的 `session.create` 服务；真正的入口是 `ctx.sessionController`
 *     （即 `ctx.remote.session` 的 host 实现），其 `create()` 明确接受
 *     「只给 cwd、不给 workspaceId」= 有工作目录但不绑定任何工作空间；
 *   - 0.4（workspace 存储 v3）起 `create()` 的 `workspaceId` / `cwd` 互斥：给
 *     `workspaceId` 会在该工作区默认环境的主目录里建会话**并挂进它的账目**；只给 `cwd`
 *     则建一条未分组会话。旧宿主（≤0.3.x）走「只给 cwd → attachSession」那条路；
 *   - `ctx.sessionController` 内部走 `ctx.agents.create(...)`，agent 归
 *     sessionController 自己的 fiber 所有——因此**不会**随本插件 reload 而被销毁；
 *   - 降级路径 `ctx.agents.create({ sessionId, meta: { cwd } })` 同样可用
 *     （需要自己生成 sessionId），用于 sessionController 缺失的老宿主。
 */
import { randomUUID } from 'node:crypto';

export type SessionCreationVia = 'sessionController' | 'agents' | 'none';

export interface SessionCreation {
  sessionId?: string;
  via: SessionCreationVia;
  /**
   * 会话是否已经挂进目标工作区的账目：true = 已挂；false = 会话建出来了但没挂进去
   * （或已被另一个工作区记账）；undefined = 根本没有建出会话。
   */
  attached?: boolean;
  /** `via === 'none'` 时的原因，供 UI/命令提示。 */
  reason?: string;
}

/** 生成符合 DSH 习惯的会话 ID。 */
export function mintSessionId(): string {
  return `session-${randomUUID()}`;
}

/**
 * 在指定工作目录创建（或收养）一个**不绑定工作空间**的会话。
 * @param ctx host Cordis 上下文。
 * @param cwd 任务目录绝对路径。
 */
export async function createSessionForDir(
  ctx: DshContext,
  cwd: string,
): Promise<SessionCreation> {
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (controller !== undefined && typeof controller.create === 'function') {
    try {
      const created = await controller.create({ cwd });
      const sessionId =
        created !== null && typeof created === 'object' ? String(created.sessionId ?? '') : '';
      if (sessionId.length > 0) return { sessionId, via: 'sessionController' };
      return { sessionId: undefined, via: 'none', reason: 'sessionController 未返回 sessionId' };
    } catch (error) {
      // 创建失败不直接放弃：退到 agents 工厂再试一次，并把首次失败原因带回。
      const fallback = await createViaAgents(ctx, cwd);
      if (fallback.sessionId !== undefined) return fallback;
      return {
        sessionId: undefined,
        via: 'none',
        reason: `sessionController 创建失败：${messageOf(error)}`,
      };
    }
  }

  const fallback = await createViaAgents(ctx, cwd);
  if (fallback.sessionId !== undefined) return fallback;
  return {
    sessionId: undefined,
    via: 'none',
    reason: fallback.reason ?? '当前 DSH 未提供 sessionController / agents 服务',
  };
}

/**
 * 当前宿主是不是 0.4 的「工作区拥有环境 + 显式会话账目」模型。
 *
 * 判据同时看 registry.environments.mainDirectory 与工作区的 defaultEnvironmentId：
 * 旧宿主两样都没有，继续走 cwd + attachSession。
 */
function workspaceUsesEnvironments(ctx: DshContext, workspaceId: string): boolean {
  const registry = ctx.get<DshWorkspaceRegistryService>('workspaceRegistry');
  const environments = registry?.environments;
  if (environments === undefined || typeof environments.mainDirectory !== 'function') return false;
  let workspace: DshWorkspaceEntity | undefined;
  try {
    workspace = registry?.get(workspaceId);
  } catch {
    return false;
  }
  return (
    workspace !== undefined &&
    typeof workspace.defaultEnvironmentId === 'string' &&
    workspace.defaultEnvironmentId.length > 0
  );
}

/**
 * 在目标工作区里创建一条会话并确保它挂在该工作区账目下。
 *
 * 0.4 宿主：`sessionController.create({ workspaceId })` 由宿主在主目录建会话并直接挂账，
 * 不再传 cwd，也不再多调一次 attach（避免「会话已建好但挂进别处」的重复归属）。
 * 旧宿主：保持原逻辑（`create({ cwd })` → `workspace.attachSession`）。
 * 控制面不可用/失败时退到 `agents.create({ sessionId, meta: { cwd } })` 再显式挂账；
 * 这时若会话已被另一个工作区记账，`attachSession` 会拒绝，绝不重复归属。
 */
export async function createSessionInWorkspace(
  ctx: DshContext,
  workspaceId: string,
  cwd: string,
): Promise<SessionCreation> {
  const viaEnvironment = workspaceUsesEnvironments(ctx, workspaceId);
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  let primaryReason: string | undefined;
  if (controller !== undefined && typeof controller.create === 'function') {
    try {
      const created = await controller.create(viaEnvironment ? { workspaceId } : { cwd });
      const sessionId =
        created !== null && typeof created === 'object' ? String(created.sessionId ?? '') : '';
      if (sessionId.length > 0) {
        if (viaEnvironment) {
          // 0.4 的 sessionController.create({ workspaceId }) 内部会 workspace.attachSession(sessionId)。
          return { sessionId, via: 'sessionController', attached: true };
        }
        const attached = await attachSessionToWorkspace(ctx, workspaceId, sessionId);
        return {
          sessionId,
          via: 'sessionController',
          attached: attached.attached,
          ...(attached.attached || attached.reason === undefined ? {} : { reason: attached.reason }),
        };
      }
      primaryReason = 'sessionController 未返回 sessionId';
    } catch (error) {
      primaryReason = `sessionController 创建失败：${messageOf(error)}`;
    }
  }

  // 降级：直接用 agents 工厂建会话（自带 cwd、无工作空间），再显式挂进目标工作区。
  const fallback = await createViaAgents(ctx, cwd);
  if (fallback.sessionId === undefined) {
    return {
      sessionId: undefined,
      via: 'none',
      reason: primaryReason ?? fallback.reason ?? '当前 DSH 未提供 sessionController / agents 服务',
    };
  }
  const attached = await attachSessionToWorkspace(ctx, workspaceId, fallback.sessionId);
  const reasons = [primaryReason, attached.attached ? undefined : attached.reason].filter(
    (value): value is string => value !== undefined && value.length > 0,
  );
  return {
    sessionId: fallback.sessionId,
    via: 'agents',
    attached: attached.attached,
    ...(reasons.length === 0 ? {} : { reason: reasons.join('；') }),
  };
}

/** 降级：直接用 agents 工厂建会话（自带 cwd，无工作空间）。 */
async function createViaAgents(ctx: DshContext, cwd: string): Promise<SessionCreation> {
  const agents = ctx.get<DshAgentsService>('agents');
  if (agents === undefined || typeof agents.create !== 'function') {
    return { sessionId: undefined, via: 'none', reason: '当前 DSH 未提供 agents 服务' };
  }
  try {
    const sessionId = mintSessionId();
    await agents.create({ sessionId, meta: { cwd } });
    return { sessionId, via: 'agents' };
  } catch (error) {
    return { sessionId: undefined, via: 'none', reason: `agents 创建会话失败：${messageOf(error)}` };
  }
}

/** 会话是否仍活在 host 内存里（决定「打开任务」是复用还是新建）。 */
export function isSessionLive(ctx: DshContext, sessionId: string | undefined): boolean {
  if (sessionId === undefined || sessionId.length === 0) return false;
  const sessions = ctx.get<DshSessionsService>('sessions');
  if (sessions === undefined || typeof sessions.get !== 'function') return false;
  try {
    return sessions.get(sessionId) !== undefined;
  } catch {
    return false;
  }
}

/**
 * 会话是不是**正在跑一轮**（UI 的「运行中」标签就该看这个）。
 *
 * 与 `isSessionLive` 分开的原因：0.3.x 起 `ctx.sessions` 由存储持有，回合结束后会话仍留在
 * store 里（Agent 还在），"在内存里"于是变成常真——拿它当运行判据，标签就再也消不掉。
 * 权威判据是 `sessionController.state({ sessionId })` 的 `running`（真实现直接读
 * `agent.status`，不读盘）。
 *
 * 旧宿主（0.2.x）没有 `state()`：那种版本的会话空闲即离开内存，于是退回旧的"在内存里"判据，
 * 行为与本插件此前一致。
 */
export async function isSessionRunning(
  ctx: DshContext,
  sessionId: string | undefined,
): Promise<boolean> {
  if (sessionId === undefined || sessionId.length === 0) return false;
  // 冷会话不可能是"运行中"；而且问它会触发一次持久化历史观察（读盘），先按内存判掉。
  if (!isSessionLive(ctx, sessionId)) return false;
  // 再按 Agent 判一次：没有活着的 Agent 就一定没在跑，且省掉 state() 里的历史读。
  // （宿主 readState 的第一件事就是 `ctx.agents.get(sessionId)`，判据同源。）
  const agents = ctx.get<DshAgentsService>('agents');
  if (agents !== undefined && typeof agents.get === 'function') {
    try {
      if (agents.get(sessionId) === undefined) return false;
    } catch {
      return false;
    }
  }
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (controller === undefined || typeof controller.state !== 'function') return true;
  try {
    const state = await controller.state({ sessionId }, new AbortController().signal);
    return state?.running === true;
  } catch {
    return false;
  }
}

/**
 * 中止会话正在进行的回合（best-effort）。
 *
 * 用在「删除任务时该会话还活着」的场景：先把当轮停下来，再删目录，
 * 免得 agent 继续往一个即将消失的目录里写东西。
 * 注意本函数**不会**销毁会话——会话的生命周期归创建它的 agent 工厂，插件只能取消当轮。
 */
export async function cancelSession(ctx: DshContext, sessionId: string): Promise<boolean> {
  if (sessionId.length === 0) return false;
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (controller === undefined || typeof controller.cancel !== 'function') return false;
  try {
    await controller.cancel({ sessionId });
    return true;
  } catch {
    return false;
  }
}

/**
 * 宿主桌面能不能打开文件夹（无 GUI / 没接管文件管理器的宿主返回 false）。
 * UI 据此决定那一行显示「打开根目录」还是退回「复制根目录」。
 */
export function canOpenPath(ctx: DshContext): boolean {
  const files = desktopFilesOf(ctx);
  if (files !== undefined) {
    try {
      return files.canOpen() === true;
    } catch {
      return false;
    }
  }
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (controller === undefined || typeof controller.canOpenWorkspacePath !== 'function') return false;
  try {
    return controller.canOpenWorkspacePath() === true;
  } catch {
    return false;
  }
}

/**
 * 新宿主的桌面文件服务（`ctx.desktopFiles`，DSH 0.2.3-alpha.3 起）。
 * 缺任何一个方法就当这个宿主没有它——退回旧的 `sessionController`。
 */
function desktopFilesOf(ctx: DshContext): DshDesktopFilesService | undefined {
  const files = ctx.get<DshDesktopFilesService>('desktopFiles');
  if (files === undefined) return undefined;
  if (typeof files.canOpen !== 'function' || typeof files.open !== 'function') return undefined;
  return files;
}

/**
 * 在宿主的文件管理器里打开一个目录。
 *
 * 两条宿主接口，先试新的：
 *
 * - 0.3.x：`ctx.desktopFiles.open({ path }, signal)`。它先经宿主文件系统核对路径，
 *   桌面不可用或路径没有宿主映射时抛错。
 * - 0.2.x：`ctx.sessionController.openWorkspacePath({ path }, signal)`。
 *
 * 两条都接受**任意路径**（不是工作区 ID），所以能直接打开任务根目录；
 * 两个实现的第二个参数都是必需的 AbortSignal（第一行就 `signal.throwIfAborted()`），
 * 本次调用没有取消需求，给一次性 AbortController。无 GUI 宿主上会失败，调用方据此提示。
 */
export async function openPathInFileManager(
  ctx: DshContext,
  path: string,
): Promise<{ opened: boolean; reason?: string }> {
  const target = path.trim();
  if (target.length === 0) return { opened: false, reason: '路径为空' };
  const files = desktopFilesOf(ctx);
  if (files !== undefined) {
    try {
      const result = await files.open({ path: target }, new AbortController().signal);
      return { opened: result?.opened === true };
    } catch (error) {
      return { opened: false, reason: messageOf(error) };
    }
  }
  const controller = ctx.get<DshSessionControllerService>('sessionController');
  if (controller === undefined || typeof controller.openWorkspacePath !== 'function') {
    return { opened: false, reason: '当前宿主未提供 openWorkspacePath' };
  }
  try {
    // 真实实现会立刻 `signal.throwIfAborted()`——**不传 signal 就是
    // "Cannot read properties of undefined (reading 'throwIfAborted')"**。
    // 所以必须给一个真 signal；本次调用不需要取消能力，用一次性 AbortController 即可。
    const abort = new AbortController();
    const result = await controller.openWorkspacePath({ path: target }, abort.signal);
    return { opened: result?.opened === true };
  } catch (error) {
    return { opened: false, reason: messageOf(error) };
  }
}

/**
 * 把会话挂进任务工作区 —— 这一步决定了侧边栏里它归到哪个节点下。
 *
 * 旧宿主的硬校验：会话 `header.cwd` 的 realpath 必须等于工作区路径，所以调用方必须先
 * 通过 `ensureTaskWorkspace` 拿到归一化后的主目录。0.4 起 `attachSession` 不再比较目录，
 * 但会拒绝已被另一个工作区记账的会话（`WorkspaceSessionOwnedError`）——这里把它翻成
 * `attached: false`，由调用方如实告警，绝不去动别的工作区的账目。
 */
export async function attachSessionToWorkspace(
  ctx: DshContext,
  workspaceId: string | undefined,
  sessionId: string,
): Promise<{ attached: boolean; reason?: string }> {
  if (workspaceId === undefined || workspaceId.length === 0) {
    return { attached: false, reason: '任务没有关联工作区' };
  }
  const registry = ctx.get<DshWorkspaceRegistryService>('workspaceRegistry');
  if (registry === undefined) return { attached: false, reason: '宿主未提供 workspaceRegistry' };
  let workspace: DshWorkspaceEntity | undefined;
  try {
    workspace = registry.get(workspaceId);
  } catch (error) {
    return { attached: false, reason: messageOf(error) };
  }
  if (workspace === undefined) return { attached: false, reason: `工作区 ${workspaceId} 不存在` };
  try {
    await workspace.attachSession(sessionId);
    return { attached: true };
  } catch (error) {
    const code =
      error !== null && typeof error === 'object'
        ? (error as { code?: unknown }).code
        : undefined;
    if (
      code === 'WORKSPACE_SESSION_OWNED' ||
      (error instanceof Error && error.name === 'WorkspaceSessionOwnedError')
    ) {
      return { attached: false, reason: '该会话已被另一个工作区记账，不能重复归属' };
    }
    return { attached: false, reason: messageOf(error) };
  }
}

/**
 * 读一条会话的历史事件流，读完立刻归还观察租约。
 *
 * 为什么不是直接 `query.observeSession(id)`：它返回的是**租约**（lease），不是普通快照。
 * `dsh-session-query` 的 `preparedLease()` 先 `refs += 1`，冷会话因此被钉在
 * `SessionCorpus` 的 LRU 缓存里，只有 `[Symbol.dispose]()` 才 `refs -= 1` 并按容量淘汰。
 * 本插件「转正」要连续读好几条候选会话、`/candidates` 要逐条读标题与摘要，
 * 读一条丢一条才不会让读过的日志一直挂在观察缓存里。
 *
 * 租约对象自己带 `[Symbol.dispose]`（`preparedLease` / `live` 都是这个形状）；
 * 没有这个方法时说明拿到的不是租约，直接用，什么都不做。
 *
 * @param query 宿主的 `sessionQuery` 服务。
 * @param sessionId 目标会话。
 * @returns 与 `observeSession()` 同形状的只读快照。
 */
export async function observeSessionSnapshot(
  query: DshSessionQueryService,
  sessionId: string,
): Promise<DshSessionObservation> {
  const observed = await query.observeSession(sessionId);
  releaseObservation(observed);
  return observed;
}

/** 尽力归还一次观察租约；任何失败都不该影响调用方（读到的东西已经在手上了）。 */
function releaseObservation(observed: DshSessionObservation): void {
  const holder = observed as unknown as {
    [Symbol.dispose]?: () => void;
    dispose?: () => void;
  };
  try {
    // 租约就是那个带 `[Symbol.dispose]` 的字面量对象（见 dsh-session-query 的
    // `preparedLease` / `live`），其余形态都不是租约，什么都不用做。
    const release = holder[Symbol.dispose] ?? holder.dispose;
    if (typeof release === 'function') release.call(holder);
  } catch {
    /* 归还失败只影响缓存淘汰，不影响本次读取 */
  }
}

/** 统一的错误信息提取。 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
