/**
 * dsh-temptask — 临时工作区（= 侧边栏上的任务节点）。
 *
 * 为什么任务要做成工作区：侧边栏的「工作区节点 → 它的会话」这棵树里，会话只能归到某个
 * 工作区名下；所以「任务节点 → 它的会话」最直接的实现就是：**任务目录本身就是工作区**。
 * 0.4 起成员归属改为显式记账（`attachSession` 不再比对 cwd），但把任务目录做成工作区仍然是
 * 让节点出现在侧边栏、新会话从任务目录起步的正确做法。
 *
 * 本模块只负责工作区一侧：建/查/改名/删 + 归档会话。
 * 目录与会话的编排在 tasks.ts。
 */
import { mkdir } from 'node:fs/promises';

import { messageOf } from './sessions.js';

/** 一个已就位的任务工作区。 */
export interface TaskWorkspace {
  workspaceId: string;
  /** 工作区默认环境的**主目录**（realpath 归一化后）。0.4 从 environments 读，旧宿主取 workspace.path。 */
  path: string;
  title: string;
  /** true = 本次新建；false = 复用了同一路径上已存在的工作区。 */
  created: boolean;
}

export type EnsureWorkspaceResult =
  | { ok: true; workspace: TaskWorkspace }
  | { ok: false; message: string; hint?: string };

function registryOf(ctx: DshContext): DshWorkspaceRegistryService | undefined {
  return ctx.get<DshWorkspaceRegistryService>('workspaceRegistry');
}

/**
 * 读取一个工作区的主目录（新会话从这里起步）。
 *
 * DSH 0.4（workspace 存储 v3）起工作区实体不再有 `.path`：目录移到默认环境的 resources 里，
 * 权威读法是 `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`。
 * 旧宿主（≤0.3.x）没有 `defaultEnvironmentId` / `environments`，退回 `workspace.path`。
 *
 * @returns 归一化后的主目录；宿主没给出可读目录时返回 undefined。
 */
export function workspaceDirectory(
  ctx: DshContext,
  workspace: DshWorkspaceEntity,
): string | undefined {
  const defaultEnvironmentId = workspace.defaultEnvironmentId;
  if (typeof defaultEnvironmentId === 'string' && defaultEnvironmentId.length > 0) {
    const environments = registryOf(ctx)?.environments;
    if (environments !== undefined && typeof environments.mainDirectory === 'function') {
      try {
        const directory = environments.mainDirectory(defaultEnvironmentId);
        if (typeof directory === 'string' && directory.length > 0) return directory;
      } catch {
        /* 环境记录损坏/缺失时退回旧字段（若宿主也给了的话） */
      }
    }
  }
  return typeof workspace.path === 'string' && workspace.path.length > 0 ? workspace.path : undefined;
}

/**
 * 确保某个目录对应一个任务工作区（幂等）。
 *
 * 顺序很重要：**先建目录 → 再建工作区 → 用工作区回传的归一化路径去建会话**。
 * 反过来做（拿自己拼的路径去建会话）会在路径含符号链接/Junction 时拿到非规范路径；
 * 旧宿主上这会让挂载因 realpath 不等而失败，新宿主上也会让任务记录与工作区主目录对不上。
 */
export async function ensureTaskWorkspace(
  ctx: DshContext,
  path: string,
): Promise<EnsureWorkspaceResult> {
  const registry = registryOf(ctx);
  if (registry === undefined) {
    return {
      ok: false,
      message: '当前宿主未提供 workspaceRegistry，无法把任务做成侧边栏节点',
      hint: '任务目录仍会创建，但不会出现在侧边栏；请升级 DSH 或改用 /temptask list 查看。',
    };
  }

  // create() 要求目标目录已经存在（内部 realpath 会对不存在的路径 ENOENT）。
  try {
    await mkdir(path, { recursive: true });
  } catch (error) {
    return { ok: false, message: `无法创建任务目录：${path}`, hint: messageOf(error) };
  }

  try {
    const existing = await registry.resolveByPath(path);
    if (existing !== undefined) {
      const directory = workspaceDirectory(ctx, existing);
      if (directory === undefined) {
        return {
          ok: false,
          message: `无法读取已有任务工作区的主目录：${path}`,
          hint: '工作区记录可能已损坏（默认环境缺失）；可在侧边栏删除该节点后重试。',
        };
      }
      return {
        ok: true,
        workspace: {
          workspaceId: existing.id,
          path: directory,
          title: existing.title,
          created: false,
        },
      };
    }
  } catch (error) {
    return { ok: false, message: `查找已有工作区失败：${path}`, hint: messageOf(error) };
  }

  try {
    // 不传 title：注册表会用目录 basename（也就是时间戳）当默认标题，
    // 之后只有用户显式 rename 才会变——本插件不会去改写它。
    const created = await registry.create(path);
    const directory = workspaceDirectory(ctx, created);
    if (directory === undefined) {
      return {
        ok: false,
        message: `无法读取新建任务工作区的主目录：${path}`,
        hint: '工作区已创建但默认环境不可读；可在侧边栏删除该节点后重试。',
      };
    }
    return {
      ok: true,
      workspace: {
        workspaceId: created.id,
        path: directory,
        title: created.title,
        created: true,
      },
    };
  } catch (error) {
    return { ok: false, message: `无法为任务创建临时工作区：${path}`, hint: messageOf(error) };
  }
}

/** 读取工作区（用于列表展示与自愈检查）。 */
export function getTaskWorkspace(ctx: DshContext, workspaceId: string): DshWorkspaceEntity | undefined {
  return registryOf(ctx)?.get(workspaceId);
}

/** 读取工作区标题（列表展示用；工作区已不存在时返回 undefined）。 */
export function workspaceTitle(ctx: DshContext, workspaceId: string | undefined): string | undefined {
  if (workspaceId === undefined || workspaceId.length === 0) return undefined;
  try {
    return getTaskWorkspace(ctx, workspaceId)?.title;
  } catch {
    return undefined;
  }
}

/**
 * 本模块**刻意不提供**「改节点标题」的能力。
 *
 * 曾经这里有个 `mirrorTitle()`，把 DSH 自动总结的会话标题写回工作区标题。结果是：
 * 每次会话标题刷新（每轮对话都可能发生）都会给侧边栏节点改名一次，还会覆盖用户手动改的名字。
 * DSH 的语义是「工作区标题默认取文件夹 basename，之后只有显式 rename 才变」——
 * 会话标题属于**会话行**，节点名属于目录。所以这条路径被删掉了，而不是留个开关。
 */

/** 删除工作区记录（不删目录、不删会话日志——与 DSH 自己的删除语义一致）。 */
export async function removeTaskWorkspace(
  ctx: DshContext,
  workspaceId: string | undefined,
): Promise<{ removed: boolean; reason?: string }> {
  if (workspaceId === undefined || workspaceId.length === 0) return { removed: false };
  const registry = registryOf(ctx);
  if (registry === undefined) return { removed: false, reason: '宿主未提供 workspaceRegistry' };
  try {
    const removed = await registry.delete(workspaceId);
    return { removed };
  } catch (error) {
    return { removed: false, reason: messageOf(error) };
  }
}

/**
 * 该任务工作区名下的**全部**会话（删除前必须用这个，而不是只记着的最后一条）。
 *
 * 依据：`workspace.sessionIds` 是工作区的会话账目（0.3 及以前按 cwd 匹配，0.4 起是显式挂账）。
 * 工作区记录一旦删除，这份账目就没了，所以要在删工作区**之前**读。
 */
export function sessionAccountOf(ctx: DshContext, workspaceId: string | undefined): string[] {
  if (workspaceId === undefined || workspaceId.length === 0) return [];
  try {
    const workspace = getTaskWorkspace(ctx, workspaceId);
    return workspace === undefined ? [] : [...workspace.sessionIds];
  } catch {
    return [];
  }
}

/** 归档会话（清理任务时用，免得它的会话掉进「未分组」）。返回是否成功。 */
export async function archiveSessionQuietly(
  ctx: DshContext,
  sessionId: string | undefined,
): Promise<boolean> {
  if (sessionId === undefined || sessionId.length === 0) return false;
  const registry = registryOf(ctx);
  if (registry === undefined || typeof registry.archiveSession !== 'function') return false;
  try {
    // 0.4 起会话还有活动（运行中的回合等）时默认拒绝归档；清理/转正前本插件已经请求取消当轮，
    // 这里再传 stopActivity: true 让宿主停掉剩余活动并归档。旧宿主会忽略第二个参数。
    await registry.archiveSession(sessionId, { stopActivity: true });
    return true;
  } catch {
    /* 归档失败不影响清理本身 */
    return false;
  }
}
