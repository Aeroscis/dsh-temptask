/**
 * dsh-temptask — 任务管理器（本插件 host 侧的业务核心）。
 *
 * 一个「临时任务」由三件事组成，创建时一次性就位：
 *   1. 目录   `<rootDir>/<YYYY-MM-DD-HH-mm-ss>`  —— 会话的工作目录（互相隔离）
 *   2. 工作区  指向该目录的临时工作区            —— 侧边栏上那个节点
 *   3. 会话    cwd = 该目录、并挂进该工作区      —— 节点下的第一条会话
 *
 * 约定：**公开方法一律返回 ApiResult，不抛错**（内部小工具才抛 TaskError），
 * 这样 routes.ts / commands.ts 都能直接把结果序列化给调用方。
 */
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';

import { describeSession, type SessionDescription, type TaskDescription } from './describe.js';
import { isInsideRoot, normalizeRoot, resolveTaskPath, taskDirName, uniqueDirName } from './paths.js';
import { promoteTask, replayHistoriesIntoWorkspace } from './promote.js';
import {
  attachSessionToWorkspace,
  cancelSession,
  createSessionInWorkspace,
  isSessionLive,
  isSessionRunning,
  messageOf,
} from './sessions.js';
import type { TaskStoreFile } from './store.js';
import {
  archiveSessionQuietly,
  ensureTaskWorkspace,
  getTaskWorkspace,
  removeTaskWorkspace,
  sessionAccountOf,
  workspaceDirectory,
} from './workspaces.js';
import {
  ERROR_CODES,
  type ApiError,
  type ApiResult,
  type ConfigSource,
  type DeleteSessionPolicy,
  type ErrorCode,
  type PendingOpen,
  type PromoteCandidate,
  type PromoteCandidates,
  type PromoteRequest,
  type PromoteResult,
  type RepairResult,
  type Task,
  type TaskView,
  type TemptaskCapabilities,
  type TemptaskConfig,
  type TemptaskCreation,
  type TemptaskState,
} from './types.js';

/** 内部错误：带机器可读错误码。 */
class TaskError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'TaskError';
  }
}

function failure(code: ErrorCode, message: string, hint?: string): ApiError {
  const error: ApiError = { ok: false, code, message };
  if (hint !== undefined) error.hint = hint;
  return error;
}

/** pendingOpen 的有效期：超过就作废（避免重启后突然跳去某个旧会话）。 */
const PENDING_OPEN_TTL_MS = 5 * 60 * 1000;

/** 同一任务 lastOpenedAt 的落盘节流窗口。 */
const TOUCH_PERSIST_INTERVAL_MS = 30 * 1000;

/** 转正候选一次最多读多少条会话内容（每条都要打开一份会话日志）。 */
const CANDIDATE_LIMIT = 30;

/** 会话摘要的缓存有效期：反复开关转正模态不重复读盘，但改了标题也能在 1 分钟内看到。 */
const DESCRIBE_TTL_MS = 60 * 1000;

/** 摘要缓存的最大条目数（超过就丢掉最旧的一半）。 */
const DESCRIBE_CACHE_MAX = 200;

/** 每个任务最多打开几条会话日志来找"有内容的那条"（最新那条常常是空的）。 */
const TASK_SESSION_SCAN_LIMIT = 3;

export interface TaskManagerDeps {
  ctx: DshContext;
  store: TaskStoreFile;
  /** host 半边的版本，写进 /state 供 UI 显示。 */
  version: string;
  /** 取当前生效配置（settings 可热更新，因此必须是函数而不是值）。 */
  config: () => TemptaskConfig;
  configSource: () => ConfigSource;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** 是否检测到 dsh-side-session（仅用于 UI 提示）。 */
  sideSessionDetected: () => boolean;
  /** 运行期能力探测（六个字段全部如实反映）。 */
  capabilities: () => TemptaskCapabilities;
  /** 宿主用户目录（「转正」表单的默认父目录；只做 UI 起点，不参与任何判定）。 */
  home: () => string;
}

export class TemptaskManager {
  private readonly warnings: string[] = [];

  private pendingOpen: PendingOpen | undefined;

  /** 每个任务最近一次 lastOpenedAt 落盘时间，避免每条会话事件都写盘。 */
  private readonly touchedAt = new Map<string, number>();

  /** 会话摘要缓存（键 = 会话 id）——见 candidates()。 */
  private readonly described = new Map<string, { at: number; value: SessionDescription }>();

  constructor(private readonly deps: TaskManagerDeps) {}

  /* ─────────────────────────── 启动 ─────────────────────────── */

  /** 启动流程：确保根目录可用 + 载入清单 + 对账磁盘 + 自动清理。幂等，可因配置变更重跑。 */
  async initialize(): Promise<void> {
    this.warnings.length = 0;

    await this.ensureRoot();

    const outcome = await this.deps.store.load(this.rootDir());
    for (const warning of outcome.warnings) this.recordWarning(warning);

    await this.reconcile();

    await this.runAutoClean();
  }

  /** 由 host.ts 在致命错误（例如根目录完全不可用）时记录告警。 */
  recordWarning(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  /** 确保任务根目录存在。默认值就在 DSH_HOME 内，因此这里没有「换目录」的回退。 */
  private async ensureRoot(): Promise<void> {
    const root = this.rootDir();
    try {
      await mkdir(root, { recursive: true });
    } catch (error) {
      throw new TaskError(
        ERROR_CODES.fs,
        `无法创建任务根目录 ${root}，请检查权限或修改「任务根目录」设置`,
        messageOf(error),
      );
    }
  }

  /**
   * 与磁盘对账：任务目录是任务的实体，目录没了记录就该消失。
   * （只丢弃记录，不去动工作区节点——那是用户在侧边栏里的东西，DSH 会把它标成 missing。）
   */
  private async reconcile(): Promise<void> {
    const missing = this.deps.store.list().filter((task) => !existsSync(task.path));
    if (missing.length === 0) return;
    const gone = new Set(missing.map((task) => task.id));
    await this.deps.store.mutate((draft) => {
      draft.tasks = draft.tasks.filter((task) => !gone.has(task.id));
    });
    for (const id of gone) this.touchedAt.delete(id);
    this.recordWarning(
      `${missing.length} 个任务记录对应的目录已不存在，已忽略这些记录（工作区节点若有残留可在侧边栏自行删除）`,
    );
  }

  /* ─────────────────────────── 只读视图 ─────────────────────────── */

  /** 生效中的任务根目录。 */
  rootDir(): string {
    return this.deps.config().rootDir;
  }

  /** 任务清单文件路径（UI/命令展示用）。 */
  get dataFile(): string {
    return this.deps.store.file;
  }

  /** 当前删除策略（命令文案与 UI 都用它，避免各处自己读配置读岔）。 */
  get deleteSessionPolicy(): DeleteSessionPolicy {
    return this.deps.config().onDeleteSessions;
  }

  /** 插件版本（写进 /state，用来确认"现在跑的是哪一版"）。 */
  get pluginVersion(): string {
    return this.deps.version;
  }

  /**
   * 主动重读磁盘。命令解析前调用，保证 `/temptask list` 也能看到另一个 profile 的改动。
   * （客户端面板的 /state 会自己 refresh，见 state()。）
   */
  async refresh(): Promise<void> {
    await this.deps.store.refresh();
  }

  /**
   * 汇总给 UI 的完整状态。
   * 先重读磁盘：同一个 DSH_HOME 下可能有另一个 profile 在跑，它的改动要能立刻看到。
   */
  async state(): Promise<TemptaskState> {
    await this.deps.store.refresh();
    const config = this.deps.config();
    const pending = this.peekPendingOpen();
    const state: TemptaskState = {
      ok: true,
      pluginVersion: this.deps.version,
      rootDir: this.rootDir(),
      dataFile: this.deps.store.file,
      configSource: this.deps.configSource(),
      config: { ...config, rootDir: this.rootDir() },
      tasks: await this.withRunning(this.listSorted()),
      warnings: [...this.warnings],
      capabilities: this.deps.capabilities(),
      sideSessionDetected: this.deps.sideSessionDetected(),
      now: Date.now(),
      home: this.deps.home(),
    };
    if (pending !== undefined) state.pendingOpen = pending;
    return state;
  }

  /** 任务列表：活跃优先，其次按最近使用/创建时间倒序；带上工作区标题（= 侧边栏节点名）。 */
  listSorted(): TaskView[] {
    return this.deps.store
      .list()
      .map((task) => this.toView(task))
      .sort((left, right) => {
        if (left.status !== right.status) return left.status === 'active' ? -1 : 1;
        const a = left.lastOpenedAt ?? left.createdAt;
        const b = right.lastOpenedAt ?? right.createdAt;
        return b - a;
      });
  }

  private toView(task: Task): TaskView {
    const workspace =
      task.workspaceId === undefined ? undefined : getTaskWorkspace(this.deps.ctx, task.workspaceId);
    // 该任务名下的全部会话：工作区账目是权威，记录里那条只是兜底（工作区被手动删掉时）。
    const sessionIds = workspace === undefined ? [] : [...workspace.sessionIds];
    if (task.sessionId !== undefined && !sessionIds.includes(task.sessionId)) {
      sessionIds.unshift(task.sessionId);
    }
    const view: TaskView = {
      ...task,
      workspacePresent: workspace !== undefined,
      live: isSessionLive(this.deps.ctx, task.sessionId),
      // 先占位：真正的值要问一次会话状态（异步），由 `withRunning()` 填。
      running: false,
      sessionIds,
    };
    if (workspace !== undefined) view.title = workspace.title;
    return view;
  }

  /**
   * 给视图补上 `running`。
   *
   * 为什么单独一步：`live`（还在宿主内存里）同步就能判，而"正在跑一轮"只有会话服务答得出来
   * （`sessionController.state()` 是异步的）。`toView()` 保持同步，免得每个调用方都变异步；
   * 真正给界面用的两处（`/state` 与 `/candidates`）在返回前补这一次。冷会话在
   * `isSessionRunning()` 里按内存先判掉，不会为它读一次持久化状态。
   */
  private async withRunning(views: TaskView[]): Promise<TaskView[]> {
    await Promise.all(
      views.map(async (view) => {
        view.running = await isSessionRunning(this.deps.ctx, view.sessionId);
      }),
    );
    return views;
  }

  /* ─────────────────────────── 写操作 ─────────────────────────── */

  /**
   * 新建任务：目录 → 工作区 → 会话 → 挂载 → 记录。
   * 没有命名步骤：节点标题就是**目录名**（DSH 对工作区的默认行为，之后只有显式 rename 才变）；
   * DSH 自动总结的会话标题显示在**会话行**上，本插件不把它写到节点上（见 onSessionTitleChanged）。
   */
  async create(): Promise<ApiResult<TemptaskCreation>> {
    const root = this.rootDir();
    await this.ensureRoot().catch(() => undefined);

    let dirName: string;
    let dirPath: string;
    try {
      dirName = uniqueDirName(root, taskDirName());
      dirPath = resolveTaskPath(root, dirName);
    } catch (error) {
      return this.toFailure(error);
    }

    // 1) 目录 + 工作区（ensureTaskWorkspace 内部会 mkdir）
    const ensured = await ensureTaskWorkspace(this.deps.ctx, dirPath);
    if (!ensured.ok) {
      await this.rollbackDirectory(dirPath);
      return failure(ERROR_CODES.noWorkspace, ensured.message, ensured.hint);
    }
    const workspace = ensured.workspace;

    // 2) 会话：0.4 用 workspaceId 由宿主建在主目录并挂账；旧宿主用归一化后的 cwd + 显式 attach
    const session = await createSessionInWorkspace(
      this.deps.ctx,
      workspace.workspaceId,
      workspace.path,
    );
    const sessionId = session.sessionId;
    if (sessionId === undefined) {
      await this.rollbackDirectory(workspace.path);
      if (workspace.created) await removeTaskWorkspace(this.deps.ctx, workspace.workspaceId);
      return failure(
        ERROR_CODES.noSession,
        '任务目录已回滚：无法创建会话',
        session.reason ?? '当前 DSH 未提供可用于创建会话的服务',
      );
    }

    // 3) 确认挂进工作区 —— 这一步决定它出现在侧边栏哪个节点下（0.4 上创建时已由宿主挂好）
    if (session.attached !== true) {
      this.recordWarning(
        `会话已创建但未能挂进任务节点（${session.reason ?? '未知原因'}），它可能出现在「未分组」下`,
      );
    }

    // 4) 记录（按目录去重：另一个进程若刚为同一目录写过记录，复用它）
    const now = Date.now();
    const task: Task = {
      id: mintTaskId(),
      dirName,
      path: workspace.path,
      workspaceId: workspace.workspaceId,
      createdAt: now,
      lastOpenedAt: now,
      sessionId,
      status: 'active',
    };
    const persisted = await this.deps.store.mutate((draft) => {
      draft.rootDir = root;
      const clash = draft.tasks.find((row) => normalizeRoot(row.path) === normalizeRoot(task.path));
      if (clash !== undefined) {
        clash.workspaceId = workspace.workspaceId;
        clash.sessionId = sessionId;
        clash.status = 'active';
        clash.lastOpenedAt = now;
        delete clash.closedAt;
        return { ...clash };
      }
      draft.tasks.push(task);
      return { ...task };
    });

    this.requestOpen(persisted.id, sessionId);
    this.deps.log('info', `created task ${persisted.id} at ${workspace.path} (session ${sessionId})`);

    return {
      ok: true,
      task: this.toView(persisted),
      sessionId,
      workspaceId: workspace.workspaceId,
      workspaceCreated: workspace.created,
    };
  }

  /**
   * 打开任务：目录缺失报 MISSING_DIR；会话还活着就复用，否则在同一目录新建一条会话。
   * 顺带自愈：节点被用户在侧边栏删掉时，重新按路径建回来。
   */
  async open(
    query: string,
  ): Promise<ApiResult<{ task: TaskView; sessionId: string; reused: boolean }>> {
    const resolved = this.resolveTask(query);
    if ('ok' in resolved) return resolved;
    const task = resolved.task;

    if (!existsSync(task.path)) {
      return failure(
        ERROR_CODES.missingDir,
        `任务目录不存在：${task.path}`,
        '该目录已被手动删除；可在清理里移除这条记录，之后再新建任务。',
      );
    }

    // 节点自愈：工作区记录可能被用户在侧边栏删掉了
    const ensured = await ensureTaskWorkspace(this.deps.ctx, task.path);
    if (!ensured.ok) return failure(ERROR_CODES.noWorkspace, ensured.message, ensured.hint);
    const workspace = ensured.workspace;
    if (task.workspaceId !== workspace.workspaceId) {
      await this.deps.store.mutate((draft) => {
        const target = draft.tasks.find((row) => row.id === task.id);
        if (target !== undefined) target.workspaceId = workspace.workspaceId;
      });
    }

    if (isSessionLive(this.deps.ctx, task.sessionId)) {
      const sessionId = task.sessionId as string;
      const attached = await attachSessionToWorkspace(
        this.deps.ctx,
        workspace.workspaceId,
        sessionId,
      );
      if (!attached.attached) {
        this.recordWarning(
          `会话 ${sessionId} 未能挂进任务节点（${attached.reason ?? '未知原因'}）；` +
            '若它已被另一个工作区记账，本插件不会把它挪走',
        );
      }
      const updated = await this.markActive(task.id);
      this.requestOpen(task.id, sessionId);
      return { ok: true, task: updated ?? this.toView(task), sessionId, reused: true };
    }

    const session = await createSessionInWorkspace(
      this.deps.ctx,
      workspace.workspaceId,
      workspace.path,
    );
    const sessionId = session.sessionId;
    if (sessionId === undefined) {
      return failure(
        ERROR_CODES.noSession,
        '无法为该任务创建会话',
        session.reason ?? '当前 DSH 未提供可用于创建会话的服务',
      );
    }
    if (session.attached !== true) {
      this.recordWarning(
        `会话已创建但未能挂进任务节点（${session.reason ?? '未知原因'}），它可能出现在「未分组」下`,
      );
    }

    const updated = await this.deps.store.mutate((draft) => {
      const target = draft.tasks.find((row) => row.id === task.id);
      if (target === undefined) return undefined;
      target.sessionId = sessionId;
      target.status = 'active';
      target.lastOpenedAt = Date.now();
      delete target.closedAt;
      return { ...target };
    });

    this.requestOpen(task.id, sessionId);
    return {
      ok: true,
      task: updated === undefined ? this.toView(task) : this.toView(updated),
      sessionId,
      reused: false,
    };
  }

  /**
   * 删除任务：**会话 → 目录 → 节点 → 记录**（手动删除与自动清理共用这一条路径）。
   *
   * 顺序与策略（对应「删任务后对话不会消失、而是掉进未分组」那个问题）：
   *   1. 先读会话账目（`workspace.sessionIds` = cwd==该目录的全部会话）——工作区一删就没了；
   *      只记着"最后一条 sessionId"是不够的，一个任务先后可能开过好几条会话；
   *   2. 若其中有会话还活着（运行中），best-effort `sessionController.cancel` 中止它的当轮，
   *      免得 agent 继续往即将消失的目录里写；
   *   3. 删目录；
   *   4. 按 `onDeleteSessions` 策略处理会话：`archive` → 逐条归档（从侧边栏隐藏，可取消归档）/ `keep` → 不动；
   *   5. 删工作区记录，最后删本插件记录。
   */
  async remove(
    id: string,
  ): Promise<
    ApiResult<{
      task: TaskView;
      dirRemoved: boolean;
      workspaceRemoved: boolean;
      sessionsArchived: number;
      sessionsCanceled: number;
    }>
  > {
    const task = this.deps.store.find(id);
    if (task === undefined) return failure(ERROR_CODES.notFound, `任务不存在：${id}`);

    const disposed = await this.disposeTask(task);
    if (disposed instanceof TaskError) return this.toFailure(disposed);

    await this.deps.store.mutate((draft) => {
      draft.tasks = draft.tasks.filter((row) => row.id !== id);
    });
    this.touchedAt.delete(id);
    this.deps.log(
      'info',
      `removed task ${id} (dir: ${String(disposed.dirRemoved)}, archived sessions: ${disposed.sessionsArchived}, policy: ${this.deps.config().onDeleteSessions})`,
    );
    return { ok: true, task: this.toView(task), ...disposed };
  }

  /**
   * 转正：临时任务 → 正式工作区（搬目录 + 在新家建节点 + 复刻对话）。
   *
   * 这里只做两件事——**解析任务**和**在成功后移除记录**；中间那 9 步编排全在 promote.ts，
   * 因为那部分需要同时面对文件系统、工作区注册表与会话种子，放在业务管理器里会糊成一团。
   */
  async promote(request: PromoteRequest): Promise<ApiResult<PromoteResult>> {
    const key = request.id.trim().length > 0 ? request.id.trim() : request.query;
    const resolved = this.resolveTask(key);
    if ('ok' in resolved) return resolved;

    return await promoteTask(
      {
        ctx: this.deps.ctx,
        log: this.deps.log,
        policy: () => this.deps.config().onDeleteSessions,
        home: this.deps.home,
        forget: async (taskId) => {
          await this.deps.store.mutate((draft) => {
            draft.tasks = draft.tasks.filter((row) => row.id !== taskId);
          });
          this.touchedAt.delete(taskId);
        },
      },
      this.toView(resolved.task),
      request,
    ).then((result) => {
      // 「完成后打开新会话」由管理器统一登记 pendingOpen —— 与 /temptask new|open 走同一条通道，
      // 客户端就不必为转正再学一种跳转方式。
      if (result.ok && request.open && result.sessionId !== undefined) {
        this.requestOpen(result.task.id, result.sessionId);
      }
      return result;
    });
  }

  /**
   * 转正候选：任务列表 + 每个任务的**会话标题 / 首条消息摘要**。
   *
   * 为什么单独开一条接口、而不是塞进 `/state`：读标题与摘要要逐条打开会话日志
   * （`sessionQuery.observeSession`），而 `/state` 是 2.5 秒轮询的热路径——放进去等于每
   * 2.5 秒把所有日志读一遍。这里只在转正模态打开时调一次，并且：
   *   - 最多读 `CANDIDATE_LIMIT` 条，其余如实报告 `skipped`；
   *   - 结果按会话 id 缓存 `DESCRIBE_TTL_MS`，反复开关模态不重复读盘；
   *   - 任何一条读失败都只让它自己退回时间戳，不影响整张列表，也不影响转正本身。
   */
  async candidates(options: { limit?: number } = {}): Promise<ApiResult<PromoteCandidates>> {
    const limit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(50, Math.trunc(options.limit)))
        : CANDIDATE_LIMIT;
    const views = await this.withRunning(this.listSorted());
    const sliced = views.slice(0, limit);
    const describeSessions = this.deps.ctx.get('sessionQuery') !== undefined;

    const tasks = await Promise.all(
      sliced.map(async (view): Promise<PromoteCandidate> => {
        const described = describeSessions ? await this.describeTask(view) : { scanned: 0 };
        const candidate: PromoteCandidate = { ...view, sessionCount: view.sessionIds.length };
        if (described.title !== undefined) candidate.sessionTitle = described.title;
        if (described.preview !== undefined) candidate.preview = described.preview;
        if (described.sessionId !== undefined) candidate.describedSessionId = described.sessionId;
        return candidate;
      }),
    );

    return { ok: true, tasks, skipped: Math.max(0, views.length - sliced.length), describeSessions };
  }

  /**
   * 给一个任务挑出"有内容"的那条会话并读它的标题/摘要。
   *
   * 顺序很重要：`sessionIds` 是"新→旧"（host 组装时把最近一条放最前），而**最新那条常常是空的**
   * ——本插件每次 `/temptask open` 都会在同一个目录里新开一条会话。所以这里按
   * 「第一条有标题 → 否则第一条有摘要 → 否则什么都没有」来挑（见 describe.ts 的说明）。
   * 每条会话的读取结果都进 `describeCached` 的 TTL 缓存，反复开模态不重复读盘。
   */
  private async describeTask(view: TaskView): Promise<TaskDescription> {
    const ids =
      view.sessionIds.length > 0
        ? view.sessionIds
        : view.sessionId === undefined
          ? []
          : [view.sessionId];
    const sliced = ids.slice(0, TASK_SESSION_SCAN_LIMIT);

    let withPreview: TaskDescription | undefined;
    let scanned = 0;
    for (const sessionId of sliced) {
      const described = await this.describeCached(sessionId);
      scanned += 1;
      if (described.title !== undefined) return { ...described, sessionId, scanned };
      if (withPreview === undefined && described.preview !== undefined) {
        withPreview = { ...described, sessionId, scanned };
      }
    }
    return withPreview === undefined ? { scanned } : { ...withPreview, scanned };
  }

  /** 带 TTL 的会话摘要缓存（键 = 会话 id）。 */
  private async describeCached(sessionId: string | undefined): Promise<SessionDescription> {
    if (sessionId === undefined || sessionId.length === 0) return {};
    const hit = this.described.get(sessionId);
    const now = Date.now();
    if (hit !== undefined && now - hit.at < DESCRIBE_TTL_MS) return hit.value;
    const value = await describeSession(this.deps.ctx, sessionId);
    this.described.set(sessionId, { at: now, value });
    // 缓存不无限长：超过上限时丢掉最旧的一批（按键里记的时间戳排序，不依赖插入顺序）。
    if (this.described.size > DESCRIBE_CACHE_MAX) {
      const oldest = [...this.described.entries()]
        .sort((left, right) => left[1].at - right[1].at)
        .slice(0, DESCRIBE_CACHE_MAX / 2);
      for (const [key] of oldest) this.described.delete(key);
    }
    return value;
  }

  /**
   * 修复：把一个**已经存在**的工作区与它的「孤儿」临时会话接上（只读旧日志，复刻成新会话）。
   *
   * 为什么需要它：早期转正只认任务记录里的**最后一条**会话，而本插件每次 `/temptask open`
   * 都会在同一个任务目录里新开一条会话——于是"最后一条是空会话"的任务会转正成功但历史没带
   * 过去（用户实测 `my-project` 就是这样：最后一条 0KB、真对话在更早那条 146KB 的会话里）。
   * 旧会话日志仍在磁盘上，所以可以事后补：找 `header.cwd` 落在任务根目录下、但目录已经不存在的
   * 会话（= 被转正搬走的那些），交给和转正同一条复刻路径。
   *
   * @param targetPath 目标工作区的绝对路径（必须已经登记为工作区）。
   */
  async repair(targetPath: string, sourceSessionId?: string): Promise<ApiResult<RepairResult>> {
    const { ctx } = this.deps;
    const registry = ctx.get<DshWorkspaceRegistryService>('workspaceRegistry');
    if (registry === undefined) {
      return failure(ERROR_CODES.noWorkspace, '当前宿主未提供 workspaceRegistry，无法按路径找节点');
    }
    const trimmed = targetPath.trim();
    if (trimmed.length === 0 || !isAbsolute(trimmed)) {
      return failure(ERROR_CODES.badRequest, '请填写工作区的绝对路径', '例如 D:\\work\\my-project');
    }
    let workspace: DshWorkspaceEntity | undefined;
    try {
      workspace = await registry.resolveByPath(resolve(trimmed));
    } catch (error) {
      return failure(ERROR_CODES.fs, `按路径查工作区失败：${trimmed}`, messageOf(error));
    }
    if (workspace === undefined) {
      return failure(
        ERROR_CODES.notFound,
        `这个路径不是已登记的工作区：${trimmed}`,
        '先把该目录添加为工作区（侧边栏「添加工作区」），再重试。',
      );
    }
    const workspacePath = workspaceDirectory(ctx, workspace);
    if (workspacePath === undefined) {
      return failure(
        ERROR_CODES.noWorkspace,
        `无法读取工作区主目录：${trimmed}`,
        '工作区记录可能已损坏（默认环境缺失）；可在侧边栏删除该节点后重新添加。',
      );
    }

    const query = ctx.get<DshSessionQueryService>('sessionQuery');
    if (query === undefined || typeof query.listSessions !== 'function') {
      return failure(ERROR_CODES.noSession, '当前宿主未提供 sessionQuery.listSessions，读不到孤儿会话');
    }

    let records: Awaited<ReturnType<DshSessionQueryService['listSessions']>>;
    try {
      records = await query.listSessions();
    } catch (error) {
      return failure(ERROR_CODES.fs, '列出会话失败', messageOf(error));
    }

    const root = this.rootDir();
    // 显式给了来源会话就只用它；否则把"孤儿"按创建时间从新到旧排，逐条试（空的会被跳过）。
    const pinned = sourceSessionId?.trim();
    const orphaned =
      pinned !== undefined && pinned.length > 0
        ? [{ id: pinned, cwd: '', createdAt: 0 }]
        : records
            .map((record) => record.header)
            .filter(
              (header): header is { id: string; cwd: string; createdAt?: number } =>
                typeof header.id === 'string' &&
                header.id.length > 0 &&
                typeof header.cwd === 'string' &&
                header.cwd.length > 0 &&
                // 「孤儿」= cwd 在任务根目录下，但那个目录已经不存在（被转正搬走/被手工删掉）。
                isInsideRoot(root, header.cwd) &&
                !existsSync(header.cwd),
            )
            .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));

    if (orphaned.length === 0) {
      return failure(
        ERROR_CODES.notFound,
        `没有找到孤儿会话（cwd 在 ${root} 下、但目录已不存在）`,
        '如果那次转正本来就没有可继承的已完成回合，说明不用修复。',
      );
    }

    const outcome = await replayHistoriesIntoWorkspace(
      { ctx, log: this.deps.log },
      orphaned.map((header) => header.id),
      workspacePath,
      workspace.id,
    );

    const result: RepairResult = {
      workspaceId: workspace.id,
      workspacePath,
      carried: outcome.carried.length > 0,
      sessionsCarried: outcome.carried,
      candidates: orphaned.length,
    };
    const primary = outcome.carried[0];
    if (primary !== undefined) {
      result.sessionId = primary.sessionId;
      result.sourceSessionId = primary.sourceSessionId;
      if (primary.sourceTitle !== undefined) result.sourceTitle = primary.sourceTitle;
    } else if (outcome.plainSessionId !== undefined) {
      result.sessionId = outcome.plainSessionId;
    }
    if (outcome.reason !== undefined) result.reason = outcome.reason;

    this.deps.log(
      'info',
      `repaired ${workspacePath} ← ${
        outcome.carried.map((row) => `${row.sourceSessionId}→${row.sessionId}`).join(',') || '-'
      } (carried: ${outcome.carried.length}, orphans: ${orphaned.length})`,
    );
    return { ok: true, ...result };
  }

  /** 清理任务：每条都走同一条 dispose 路径，所以手动删除/自动清理不会再有行为差。 */
  async clean(options: {
    ids?: string[];
    all?: boolean;
  }): Promise<
    ApiResult<{ removed: string[]; failed: Array<{ id: string; message: string }>; sessionsArchived: number }>
  > {
    const all = options.all === true;
    const ids = options.ids ?? [];
    if (!all && ids.length === 0) {
      return failure(ERROR_CODES.badRequest, '没有指定要清理的任务');
    }

    const targets = all
      ? this.deps.store.list()
      : ids
          .map((id) => this.deps.store.find(id))
          .filter((task): task is Task => task !== undefined);

    const removed: string[] = [];
    const failed: Array<{ id: string; message: string }> = [];
    let sessionsArchived = 0;
    for (const task of targets) {
      const disposed = await this.disposeTask(task);
      if (disposed instanceof TaskError) {
        failed.push({ id: task.id, message: disposed.message });
        continue;
      }
      sessionsArchived += disposed.sessionsArchived;
      removed.push(task.id);
      this.touchedAt.delete(task.id);
    }

    if (removed.length > 0) {
      await this.deps.store.mutate((draft) => {
        draft.tasks = draft.tasks.filter((row) => !removed.includes(row.id));
      });
    }
    this.deps.log(
      'info',
      `cleaned ${removed.length} task(s), ${failed.length} failed, archived ${sessionsArchived} session(s)`,
    );
    return { ok: true, removed, failed, sessionsArchived };
  }

  /** 单条任务的处置流程；失败返回 TaskError（目录没删掉时记录与节点都不动）。 */
  private async disposeTask(task: Task): Promise<
    | TaskError
    | {
        dirRemoved: boolean;
        workspaceRemoved: boolean;
        sessionsArchived: number;
        sessionsCanceled: number;
      }
  > {
    // 1) 会话账目必须在删工作区之前读
    const account = sessionAccountOf(this.deps.ctx, task.workspaceId);
    const sessionIds = account.length > 0 ? account : task.sessionId === undefined ? [] : [task.sessionId];

    // 2) 活着的会话先中止当轮
    let sessionsCanceled = 0;
    for (const sessionId of sessionIds) {
      if (!isSessionLive(this.deps.ctx, sessionId)) continue;
      if (await cancelSession(this.deps.ctx, sessionId)) sessionsCanceled += 1;
    }

    // 3) 删目录（失败则整体中止，不留半清理状态）
    const dirRemoved = await this.removeDirectory(task);
    if (dirRemoved instanceof TaskError) return dirRemoved;

    // 4) 按策略处理会话
    let sessionsArchived = 0;
    if (this.deps.config().onDeleteSessions === 'archive') {
      for (const sessionId of sessionIds) {
        if (await archiveSessionQuietly(this.deps.ctx, sessionId)) sessionsArchived += 1;
      }
    }

    // 5) 删节点记录
    const workspace = await removeTaskWorkspace(this.deps.ctx, task.workspaceId);
    if (task.workspaceId !== undefined && !workspace.removed) {
      this.recordWarning(
        `任务目录已删除，但侧边栏节点未能移除${workspace.reason === undefined ? '' : `（${workspace.reason}）`}；可在侧边栏手动删除该节点`,
      );
    }

    return { dirRemoved, workspaceRemoved: workspace.removed, sessionsArchived, sessionsCanceled };
  }

  /**
   * 安全删除任务目录。
   * @returns true 表示目录已删/本就不存在；TaskError 表示拒绝或失败。
   */
  private async removeDirectory(task: Task): Promise<true | TaskError> {
    const root = this.rootDir();
    let target: string;
    try {
      // 三重校验：记录里的 path 必须在根目录内，且必须与「根目录 + dirName」解析一致。
      const expected = resolveTaskPath(root, task.dirName);
      if (normalizeRoot(task.path) !== normalizeRoot(expected)) {
        throw new TaskError(
          ERROR_CODES.outsideRoot,
          `拒绝删除：任务路径与目录名不一致（${task.path} ≠ ${expected}）`,
        );
      }
      if (!isInsideRoot(root, expected) || normalizeRoot(expected) === normalizeRoot(root)) {
        throw new TaskError(ERROR_CODES.outsideRoot, `拒绝删除：${expected} 不在任务根目录内`);
      }
      target = expected;
    } catch (error) {
      return error instanceof TaskError
        ? error
        : new TaskError(ERROR_CODES.outsideRoot, `拒绝删除：${messageOf(error)}`);
    }

    if (!existsSync(target)) return true;
    try {
      await rm(target, { recursive: true, force: true });
      return true;
    } catch (error) {
      return new TaskError(ERROR_CODES.fs, `删除任务目录失败：${target}`, messageOf(error));
    }
  }

  /** 会话创建失败后的回滚：只用 rm 删掉刚刚创建的目录。 */
  private async rollbackDirectory(path: string): Promise<void> {
    try {
      if (existsSync(path)) await rm(path, { recursive: true, force: true });
      this.deps.log('warn', `rolled back task directory ${path}`);
    } catch (error) {
      this.deps.log('error', `回滚目录失败 ${path}: ${messageOf(error)}`);
    }
  }

  /* ─────────────────────── 钩子回调 ─────────────────────── */

  /**
   * `session/created`：cwd 落在任务根目录下且未登记 → 自动登记成任务并挂到它的节点上。
   * 这覆盖了「用户直接在这个目录里开了个会话」和「本插件重启后收养旧会话」两种情况。
   */
  async adoptSession(session: DshSessionLike): Promise<void> {
    const sessionId = typeof session.id === 'string' ? session.id : undefined;
    const cwd = session.header?.cwd;
    if (sessionId === undefined || typeof cwd !== 'string' || cwd.length === 0) return;
    if (!isInsideRoot(this.rootDir(), cwd)) return;

    const target = normalizeRoot(cwd);

    // 工作区先行：没有节点就没有「任务」这件事
    const ensured = await ensureTaskWorkspace(this.deps.ctx, target);
    const workspaceId = ensured.ok ? ensured.workspace.workspaceId : undefined;
    if (ensured.ok) {
      const attached = await attachSessionToWorkspace(this.deps.ctx, workspaceId, sessionId);
      if (!attached.attached) {
        this.recordWarning(
          `自动登记会话 ${sessionId} 未能挂进任务节点：${attached.reason ?? '未知原因'}`,
        );
      }
    } else {
      this.recordWarning(`自动登记会话 ${sessionId} 失败：${ensured.message}`);
    }

    const outcome = await this.deps.store.mutate((draft) => {
      const existing =
        draft.tasks.find((row) => row.sessionId === sessionId) ??
        draft.tasks.find((row) => normalizeRoot(row.path) === target);
      if (existing !== undefined) {
        existing.sessionId = sessionId;
        if (workspaceId !== undefined) existing.workspaceId = workspaceId;
        existing.status = 'active';
        existing.lastOpenedAt = Date.now();
        delete existing.closedAt;
        return { kind: 'adopted' as const, id: existing.id };
      }
      const task: Task = {
        id: mintTaskId(),
        dirName: basename(target),
        path: target,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        createdAt: Date.now(),
        lastOpenedAt: Date.now(),
        sessionId,
        status: 'active',
      };
      draft.tasks.push(task);
      return { kind: 'registered' as const, id: task.id };
    });

    this.deps.log(
      'info',
      outcome.kind === 'adopted'
        ? `adopted session ${sessionId} into task ${outcome.id}`
        : `auto-registered task ${outcome.id} for session ${sessionId} (cwd ${target})`,
    );
  }

  /** `session/disposed`：任务标记 closed（在锁内查找，兼容另一个进程登记的记录）。 */
  async markSessionClosed(sessionId: string): Promise<void> {
    const closedId = await this.deps.store.mutate((draft) => {
      const target = draft.tasks.find((row) => row.sessionId === sessionId);
      if (target === undefined || target.status === 'closed') return undefined;
      target.status = 'closed';
      target.closedAt = Date.now();
      return target.id;
    });
    if (closedId === undefined) return;
    this.deps.log('info', `session ${sessionId} disposed → task ${closedId} closed`);
  }

  /**
   * 会话活动 → 刷新 lastOpenedAt。
   * 说明：当前 DSH 没有 `session/focused` 事件（事件目录里只有 created/disposed/event/flush 等），
   * 因此「最后打开时间」由三处共同维护：本插件的打开动作、`session/created`、以及用户消息
   * （`session/event` 的 `user/message`）——后者等价于「用户正在使用这个任务」。
   */
  async touchSession(sessionId: string): Promise<void> {
    const cached = this.deps.store.findBySession(sessionId);
    if (cached === undefined) return;
    const now = Date.now();
    const last = this.touchedAt.get(cached.id) ?? 0;
    if (now - last < TOUCH_PERSIST_INTERVAL_MS) return;
    this.touchedAt.set(cached.id, now);

    await this.deps.store.mutate((draft) => {
      const target = draft.tasks.find((row) => row.sessionId === sessionId);
      if (target === undefined) return;
      target.lastOpenedAt = now;
      if (target.status === 'closed') {
        target.status = 'active';
        delete target.closedAt;
      }
    });
  }

  /**
   * 会话标题变化（`session/title`）——**本插件什么都不做**。
   *
   * 曾经这里会把 DSH 自动总结的会话标题 `setTitle` 写回工作区，结果是：
   * 每次标题刷新（每轮对话都可能发生）都把侧边栏节点改名一次，还会覆盖用户手动改的名字。
   * 而 DSH 的语义是「工作区标题默认取文件夹 basename，之后只有显式 rename 才变」——
   * 会话标题属于**会话行**，节点名属于目录。所以这里现在是一个显式的空实现：
   * 保留方法是为了让 hooks.ts 的调用点自解释，也方便日后要加"可选镜像"时有落点。
   */
  async onSessionTitleChanged(_session: DshSessionLike): Promise<void> {
    /* 有意留空：不碰工作区标题。 */
  }

  /** lastOpenedAt + status=active（打开动作调用，节流不适用）。 */
  private async markActive(id: string): Promise<TaskView | undefined> {
    const now = Date.now();
    this.touchedAt.set(id, now);
    const updated = await this.deps.store.mutate((draft) => {
      const target = draft.tasks.find((row) => row.id === id);
      if (target === undefined) return undefined;
      target.lastOpenedAt = now;
      target.status = 'active';
      delete target.closedAt;
      return { ...target };
    });
    return updated === undefined ? undefined : this.toView(updated);
  }

  /* ─────────────────────────── 待打开请求 ─────────────────────────── */

  /** 请求前端把某个会话切到前台（/temptask new、/temptask open 与 UI 新建都走这里）。 */
  requestOpen(taskId: string, sessionId: string): void {
    if (sessionId.length === 0) return;
    this.pendingOpen = { taskId, sessionId, at: Date.now() };
  }

  /** 查看待打开请求（**不消费**：客户端可能轮询多次，只有明确 ack 之后才清空）。 */
  private peekPendingOpen(): PendingOpen | undefined {
    const pending = this.pendingOpen;
    if (pending === undefined) return undefined;
    if (Date.now() - pending.at > PENDING_OPEN_TTL_MS) {
      this.pendingOpen = undefined;
      return undefined;
    }
    return pending;
  }

  /** 客户端消费完毕（或放弃）后调用。 */
  ackPendingOpen(): void {
    this.pendingOpen = undefined;
  }

  /* ─────────────────────────── 自动清理 ─────────────────────────── */

  /** 启动时的自动清理：仅处理「已关闭且最后使用超过 N 天」的任务（走与手动删除同一条 dispose 路径）。 */
  private async runAutoClean(): Promise<void> {
    const days = this.deps.config().autoCleanDays;
    if (!Number.isFinite(days) || days <= 0) return;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const stale = this.deps.store
      .list()
      .filter((task) => task.status === 'closed' && (task.lastOpenedAt ?? task.createdAt) < cutoff);
    if (stale.length === 0) return;
    const result = await this.clean({ ids: stale.map((task) => task.id) });
    if (result.ok && result.removed.length > 0) {
      this.recordWarning(
        `自动清理：已删除 ${result.removed.length} 个超过 ${days} 天未使用的已关闭任务` +
          `（归档了 ${result.sessionsArchived} 条会话）`,
      );
    }
  }

  /* ─────────────────────────── 内部工具 ─────────────────────────── */

  /**
   * 支持 ID / 目录名 / 节点标题的匹配：
   * ID 与目录名精确优先，其次标题/目录名/ID 片段；多个匹配时要求调用方消歧。
   */
  private resolveTask(query: string): { task: Task } | ApiError {
    const needle = query.trim();
    if (needle.length === 0) return failure(ERROR_CODES.badRequest, '请提供任务 ID、目录名或标题片段');

    const byId = this.deps.store.find(needle);
    if (byId !== undefined) return { task: byId };

    const lower = needle.toLowerCase();
    const exact = this.deps.store
      .list()
      .filter(
        (task) =>
          task.dirName.toLowerCase() === lower ||
          (this.toView(task).title ?? '').toLowerCase() === lower,
      );
    if (exact.length === 1) return { task: exact[0] as Task };
    if (exact.length > 1) {
      return failure(
        ERROR_CODES.ambiguous,
        `有 ${exact.length} 个任务同名：${exact.map((task) => task.id).join(', ')}`,
        '请改用任务 ID 精确指定',
      );
    }

    const partial = this.deps.store.list().filter((task) => {
      const title = (this.toView(task).title ?? '').toLowerCase();
      return (
        task.id.toLowerCase().includes(lower) ||
        task.dirName.toLowerCase().includes(lower) ||
        title.includes(lower)
      );
    });
    if (partial.length === 1) return { task: partial[0] as Task };
    if (partial.length > 1) {
      return failure(
        ERROR_CODES.ambiguous,
        `匹配到 ${partial.length} 个任务，请指定更精确的名称或 ID：\n` +
          partial
            .map((task) => `  • ${this.toView(task).title ?? task.dirName}（${task.id}）`)
            .join('\n'),
      );
    }
    return failure(ERROR_CODES.notFound, `任务不存在：${needle}`);
  }

  /** 供命令层展示用：解析任务，供 /temptask open、/temptask clean 复用。 */
  resolve(query: string): { task: Task } | ApiError {
    return this.resolveTask(query);
  }

  private toFailure(error: unknown): ApiError {
    if (error instanceof TaskError) return failure(error.code, error.message, error.hint);
    return failure(ERROR_CODES.fs, messageOf(error));
  }

  /** 当前告警快照。 */
  getWarnings(): string[] {
    return [...this.warnings];
  }
}

/** 任务 ID：可读、单调、无碰撞风险。 */
function mintTaskId(): string {
  return `task-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
}
