/**
 * dsh-temptask — host 侧端到端冒烟测试（不依赖 DSH 进程）。
 *
 * 用一个「桩 Cordis 上下文」挂载 lib/index.js，然后直接打 HTTP 路由处理器。
 * 桩默认复刻 DSH 0.4（rc.1）的语义：工作区用 defaultEnvironmentId + environments.mainDirectory，
 * 没有 workspace.path；sessionController.create({ workspaceId }) 在主目录建会话并挂账；
 * attachSession 不再比对 cwd，但拒绝已被别的工作区记账的会话；agents.create 拒绝带种子的
 * 调用，带历史的会话要走 sessionData.create → agents.createFromData；活动中的会话归档需要
 * stopActivity: true。`workspaceV2: true` / `legacyHost: true` 退回旧宿主语义（0.2/0.3）。
 * 这样两种宿主的创建/复用/转正/修复/清理路径都能被抓住。
 *
 * 覆盖：任务=时间戳目录+临时工作区、无命名步骤、会话标题变化不改动节点名、清理/自动清理、
 * 路径穿越防护、清单损坏、跨进程并发、能力缺失时的回滚与降级。
 *
 * 运行：node scripts/smoke.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import plugin, * as entry from '../lib/index.js';
import * as configModule from '../lib/config.js';
import * as describeModule from '../lib/describe.js';
import * as seedModule from '../lib/seed.js';

/** host 半边报的版本必须等于包自己的版本（src/host.ts 现在从 package.json 现读）。 */
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const workspace = join(tmpdir(), `dsh-temptask-smoke-${Date.now()}`);
const rootDir = join(workspace, 'root');
const dataDir = join(workspace, 'data');
const storeFile = join(dataDir, 'tasks.json');

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${label}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 每个桩实例一套状态（模拟一个 host 进程）。 */
function newState(overrides = {}) {
  return {
    sessionCalls: [],
    liveSessions: new Set(),
    /** 这些会话当前"正在跑一轮"（`sessionController.state().running`）——B1 用它造两种状态。 */
    runningSessions: new Set(),
    sessionCwd: new Map(),
    titles: new Map(),
    attached: [],
    created: [],
    archived: [],
    canceled: [],
    opened: [],
    titleCalls: [],
    editorEdits: [],
    editorApplied: [],
    /** 「转正」用：agents.create 收到的全部参数（复刻会话走这条官方路径）。 */
    agentCreates: [],
    /** 会话 id → 事件流（sessionQuery.observeSession 的数据源）。 */
    sessionEvents: new Map(),
    /** 会话 id → 它当前的 Agent 预设（官方 fork 用它给子会话选预设）。 */
    sessionPresets: new Map(),
    /** 会话 id → DSH 折叠出来的标题（`/candidates` 用它在列表里认人）。 */
    sessionTitles: new Map(),
    /** 会话 id → 创建顺序（让 `listSessions` 的 createdAt 排序可预测；修复用例要用）。 */
    sessionOrder: new Map(),
    /** agentPresets.mount 的调用记录（证明复刻会话真的装配了预设）。 */
    presetMounts: [],
    /** true = observeSession 返回带 `[Symbol.dispose]` 的租约（宿主的真实形态）。 */
    leaseObservations: false,
    /** 观察过的会话 id（按调用顺序）。 */
    observedLeases: [],
    /** 已归还租约的会话 id（`[Symbol.dispose]()` 真的被调用过）。 */
    disposedLeases: [],
    /** 归档调用明细（0.4 的 stopActivity 选项要能被看到）。 */
    archiveCalls: [],
    /** 0.4：sessionData.create 收到的种子数据请求。 */
    sessionDataCreates: [],
    /** 0.4：试图走旧 agents.create 带种子的次数（应当恒为 0）。 */
    legacySeededCreates: 0,
    /** true = 退回旧宿主（≤0.3.x）的工作区/会话语义；默认 0.4 语义。 */
    workspaceV2: overrides.legacyHost === true,
    ...overrides,
  };
}

/**
 * 造一份 0.2.0 形态的行配置：每个字段都是 volatile 引用（`.get()` + 写符号）。
 * `apply(ctx, config)` 收到的就是这个东西，而不是普通对象。
 */
function volatileRow(values) {
  const refs = {};
  for (const [key, value] of Object.entries(values)) {
    let current = value;
    refs[key] = {
      get: () => current,
      set: (next) => {
        current = next;
      },
      [Symbol.for('cosmokit.volatile.write')]: (next) => {
        current = next;
      },
    };
  }
  return refs;
}

/** 读一个工作区的主目录：0.4 走 environments，旧宿主退回 entity.path。 */
function directoryOfWorkspace(registry, workspace) {
  if (workspace === undefined) return undefined;
  if (workspace.defaultEnvironmentId !== undefined && registry.environments !== undefined) {
    return registry.environments.mainDirectory(workspace.defaultEnvironmentId);
  }
  return workspace.path;
}

/** 桩工作区注册表：默认对齐 0.4（v3 环境 + 显式账目），workspaceV2 时退回旧语义。 */
function createWorkspaceRegistry(state) {
  const byId = new Map();
  const environments = new Map();
  const v3 = state.workspaceV2 !== true;
  let wsSeq = 0;
  let envSeq = 0;

  const directoryOfRecord = (record) =>
    v3 ? environments.get(record.defaultEnvironmentId)?.path : record.path;

  const bindEntity = (record) => {
    const base = {
      get id() {
        return record.id;
      },
      get title() {
        return record.title;
      },
      get sessionIds() {
        return [...record.sessionIds];
      },
      async setTitle(title) {
        record.title = title;
        state.titleCalls.push({ id: record.id, title });
      },
      async attachSession(sessionId) {
        if (!v3) {
          // 旧宿主：会话 header.cwd 的 realpath 必须等于工作区路径。
          const headerCwd = state.sessionCwd.get(sessionId);
          if (headerCwd === undefined) {
            throw new Error(`cannot attach session '${sessionId}': its stored header carries no cwd`);
          }
          const cwd = await realpath(headerCwd);
          if (cwd !== record.path) {
            throw new Error(
              `cannot attach session '${sessionId}' to workspace '${record.path}': its cwd resolves to '${cwd}'`,
            );
          }
        } else {
          // 0.4：不再比较 cwd；会话必须存在，且不能被另一个工作区记账。
          if (!state.sessionCwd.has(sessionId) && !state.liveSessions.has(sessionId)) {
            throw new Error(`cannot attach session '${sessionId}': no stored session header`);
          }
          for (const [ownerId, other] of byId) {
            if (ownerId !== record.id && other.sessionIds.includes(sessionId)) {
              const error = new Error(
                `cannot attach session '${sessionId}': workspace '${ownerId}' already accounts it`,
              );
              error.name = 'WorkspaceSessionOwnedError';
              error.code = 'WORKSPACE_SESSION_OWNED';
              throw error;
            }
          }
        }
        if (!record.sessionIds.includes(sessionId)) record.sessionIds.unshift(sessionId);
        state.attached.push({ workspaceId: record.id, sessionId });
      },
    };
    if (v3) {
      Object.defineProperty(base, 'defaultEnvironmentId', {
        enumerable: true,
        get: () => record.defaultEnvironmentId,
      });
    } else {
      base.path = record.path;
    }
    return base;
  };

  const registry = {
    async create(path, title) {
      const canonical = await realpath(path); // 目录不存在 → ENOENT，与 DSH 一致
      if (v3) {
        const existing = [...byId.values()].find((record) => directoryOfRecord(record) === canonical);
        if (existing !== undefined) return bindEntity(existing);
      }
      const id = `ws-${(wsSeq += 1)}`;
      if (v3) {
        const environmentId = `env-${(envSeq += 1)}`;
        const record = {
          id,
          defaultEnvironmentId: environmentId,
          title: title ?? basename(canonical),
          sessionIds: [],
        };
        environments.set(environmentId, { id: environmentId, path: canonical });
        byId.set(id, record);
        state.created.push({ id, defaultEnvironmentId: environmentId, directory: canonical, title: record.title });
        return bindEntity(record);
      }
      const record = {
        id,
        path: canonical,
        title: title ?? basename(canonical),
        sessionIds: [],
      };
      byId.set(record.id, record);
      state.created.push({ id: record.id, directory: canonical, title: record.title });
      return bindEntity(record);
    },
    get(id) {
      const record = byId.get(id);
      return record === undefined ? undefined : bindEntity(record);
    },
    list() {
      return [...byId.values()].map(bindEntity);
    },
    async delete(id) {
      const record = byId.get(id);
      if (record === undefined) return false;
      byId.delete(id);
      if (v3) environments.delete(record.defaultEnvironmentId);
      return true;
    },
    async resolveByPath(path) {
      const canonical = await realpath(path);
      const found = [...byId.values()].find((record) => directoryOfRecord(record) === canonical);
      return found === undefined ? undefined : bindEntity(found);
    },
    async archiveSession(sessionId, options = {}) {
      if (v3 && state.runningSessions.has(sessionId) && options?.stopActivity !== true) {
        const error = new Error(`cannot archive session '${sessionId}': it is active`);
        error.name = 'WorkspaceActiveSessionError';
        throw error;
      }
      state.archiveCalls.push({ sessionId, stopActivity: options?.stopActivity === true });
      state.archived.push(sessionId);
    },
  };
  if (v3) {
    registry.environments = {
      mainDirectory(id) {
        const environment = environments.get(id);
        if (environment === undefined) {
          const error = new Error(`no environment has the id '${id}'`);
          error.code = 'ENVIRONMENT_UNKNOWN';
          throw error;
        }
        return environment.path;
      },
      get(id) {
        const environment = environments.get(id);
        return environment === undefined
          ? undefined
          : { id: environment.id, resources: [{ kind: 'dir', path: environment.path }] };
      },
      require(id) {
        const environment = this.get(id);
        if (environment === undefined) {
          const error = new Error(`no environment has the id '${id}'`);
          error.code = 'ENVIRONMENT_UNKNOWN';
          throw error;
        }
        return environment;
      },
    };
  }
  return registry;
}

/** 桩实例序号：保证不同 peer（模拟不同 host 进程）拿到的 sessionId 不会撞车。 */
let stubSeq = 0;

/** 创建一个桩 ctx，并记录插件注册的监听器、命令与路由。 */
function createStubContext(state) {
  const tag = (stubSeq += 1);
  const listeners = new Map();
  const routes = new Map();
  const commands = new Map();
  const v3 = state.workspaceV2 !== true;
  const workspaceRegistry = createWorkspaceRegistry(state);

  const sessionController = {
    async create(request) {
      state.sessionCalls.push(request);
      if (v3 && request.workspaceId !== undefined && request.cwd !== undefined) {
        throw new Error('session.create accepts workspaceId or cwd, not both');
      }
      const sessionId = `session-smoke-${tag}-${state.sessionCalls.length}`;
      state.sessionOrder.set(sessionId, state.sessionOrder.size + 1);
      if (v3) {
        if (request.workspaceId !== undefined) {
          const workspace = workspaceRegistry.get(request.workspaceId);
          if (workspace === undefined) {
            const error = new Error(`workspace "${request.workspaceId}" not found`);
            error.code = 'workspace/not-found';
            throw error;
          }
          state.liveSessions.add(sessionId);
          state.sessionCwd.set(sessionId, directoryOfWorkspace(workspaceRegistry, workspace));
          await workspace.attachSession(sessionId);
          return { sessionId };
        }
        // 只给 cwd = 未分组会话（旧行为/降级路径）。
        state.liveSessions.add(sessionId);
        state.sessionCwd.set(sessionId, request.cwd ?? process.cwd());
        return { sessionId };
      }
      // 旧宿主只认 cwd；绑定工作区由插件随后 attachSession 完成。
      state.liveSessions.add(sessionId);
      state.sessionCwd.set(sessionId, request.cwd);
      return { sessionId };
    },
    async cancel(request) {
      state.canceled.push(request.sessionId);
      return { canceled: true };
    },
    /**
     * 0.3.x 的被动执行状态：Agent 活着时直接读 `agent.status`（不读盘）。
     * 桩只复刻本插件用到的 `running`，并要求会话必须还在内存里（真实现对该 id 会 404）。
     */
    async state(request) {
      if (!state.liveSessions.has(request.sessionId)) throw new Error('session not found');
      return { running: state.runningSessions.has(request.sessionId), active: true };
    },
    canOpenWorkspacePath() {
      return state.noOpenPath !== true;
    },
    async openWorkspacePath(request, signal) {
      if (state.noOpenPath === true) throw new Error('宿主未接管文件管理器');
      // 复刻真实实现：它第一行就是 `signal.throwIfAborted()`。
      // 桩如果不校验这个，就抓不到"忘了传 signal"这类事故。
      if (signal === undefined) {
        throw new Error("Cannot read properties of undefined (reading 'throwIfAborted')");
      }
      signal.throwIfAborted();
      state.opened.push(request.path);
      return { opened: true };
    },
  };

  /**
   * 0.3.x 的桌面文件服务。默认提供（复刻当前宿主）；
   * `state.legacyHost === true` 时整个服务不存在，用来覆盖退回旧接口的那条路。
   */
  const desktopFiles = {
    canOpen() {
      return state.noOpenPath !== true;
    },
    async open(request, signal) {
      if (state.noOpenPath === true) throw new Error('宿主未接管文件管理器');
      // 与旧接口同样的契约：真实现第一行就 `signal.throwIfAborted()`。
      if (signal === undefined) {
        throw new Error("Cannot read properties of undefined (reading 'throwIfAborted')");
      }
      signal.throwIfAborted();
      state.opened.push(request.path);
      return { opened: true };
    },
  };

  const sessions = {
    get: (id) => (state.liveSessions.has(id) ? { id } : undefined),
    list: () => [...state.liveSessions].map((id) => ({ id })),
  };

  /**
   * 桩 `sessionQuery`（只读历史）。
   *
   * 「转正」要用它读来源会话的事件流来造 fork 种子，所以这里必须复刻真实语义：
   * 找不到会话要抛错（真实现是 `SESSION_QUERY_SESSION_NOT_FOUND`），
   * 默认投影里带 `agentPreset`（真实现：`observation.projections.values.agentPreset`）。
   */
  const sessionQuery = {
    async observeSession(sessionId) {
      const events = state.sessionEvents.get(sessionId);
      if (events === undefined) throw new Error(`session "${sessionId}" not found`);
      const cwd = state.sessionCwd.get(sessionId);
      const preset = state.sessionPresets.get(sessionId);
      const title = state.sessionTitles.get(sessionId);
      const observation = {
        header: { id: sessionId, ...(cwd === undefined ? {} : { cwd }) },
        events,
        inheritedEventCount: 0,
        // 真实现的默认投影里同时有 agentPreset 与 title（`dsh-session-title` 注册的 `title` 投影）。
        projections: {
          values: {
            ...(preset === undefined ? {} : { agentPreset: preset }),
            ...(title === undefined ? {} : { title }),
          },
        },
      };
      // observeSession 返回的是**租约**：对象自带 `[Symbol.dispose]`，
      // 调用方读完必须归还，否则冷会话会被 `SessionCorpus` 一直钉在内存里。
      // 桩复刻这个形状，才能测出插件有没有归还（见下方「观察租约」用例）。
      if (state.leaseObservations !== true) return observation;
      state.observedLeases.push(sessionId);
      let disposed = false;
      return {
        ...observation,
        [Symbol.dispose]() {
          if (disposed) return;
          disposed = true;
          state.disposedLeases.push(sessionId);
        },
      };
    },
    /** 真实现列出「含冷会话」的全部记录；桩从 sessionCwd 反推，createdAt 用创建顺序。 */
    async listSessions() {
      return [...state.sessionCwd.entries()].map(([id, cwd]) => ({
        header: { id, cwd, createdAt: state.sessionOrder.get(id) ?? 0 },
      }));
    },
  };

  /**
   * 0.4：带种子/继承历史的会话数据走 `sessionData.create()`，再交给 `agents.createFromData()`；
   * 旧宿主没有这个服务，继续由 `agents.create()` 直接吃 `seed`。
   */
  const sessionData = v3
    ? {
        async create(sessionId, meta = {}, options = {}) {
          const entry = {
            sessionId,
            meta,
            seed: options.seed ?? [],
            inheritedEventCount: options.inheritedEventCount ?? 0,
          };
          state.sessionDataCreates.push(entry);
          return { ...entry, header: { id: sessionId, ...meta }, close: async () => {} };
        },
      }
    : undefined;

  /**
   * 桩 `agents`（agent 工厂）。
   *
   * 与真实现的关键语义一致：
   *   1. 会话的 header.cwd 来自 `meta.cwd`；
   *   2. 建出来的会话立刻是 live 的；
   *   3. 0.4 起 `create()` 只接受空会话（带种子会抛 AGENT_INVALID_OPTIONS），
   *      带历史必须走 `createFromData(data, options)`。
   */
  const agents = {
    async create(options) {
      if (
        v3 &&
        (options?.meta?.isSeeded === true ||
          (Array.isArray(options?.seed) && options.seed.length > 0) ||
          (options?.inheritedEventCount ?? 0) > 0)
      ) {
        state.legacySeededCreates += 1;
        const error = new Error(
          'ctx.agents.create() starts an empty Session. Use ctx.agents.createFromData() to import or fork history.',
        );
        error.code = 'AGENT_INVALID_OPTIONS';
        throw error;
      }
      state.agentCreates.push(options);
      const cwd = options?.meta?.cwd;
      if (typeof cwd === 'string') state.sessionCwd.set(options.sessionId, cwd);
      // 真实现会在发布 agent 之前调用 setup（官方用它 mount 预设）；桩必须跟着调，
      // 否则「复刻出来的会话其实没装配预设」这种事故就抓不到。
      if (typeof options?.setup === 'function') {
        await options.setup({ get: () => undefined }, { id: options.sessionId });
      }
      state.liveSessions.add(options.sessionId);
      state.sessionOrder.set(options.sessionId, state.sessionOrder.size + 1);
      return { agent: { id: options.sessionId } };
    },
    ...(v3
      ? {
          async createFromData(data, options = {}) {
            state.agentCreates.push({
              sessionId: data.sessionId,
              seed: data.seed,
              inheritedEventCount: data.inheritedEventCount,
              meta: data.meta,
              ...(options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions }),
            });
            const cwd = data?.meta?.cwd;
            if (typeof cwd === 'string') state.sessionCwd.set(data.sessionId, cwd);
            if (typeof options.setup === 'function') {
              await options.setup({ get: () => undefined }, { id: data.sessionId });
            }
            state.liveSessions.add(data.sessionId);
            state.sessionOrder.set(data.sessionId, state.sessionOrder.size + 1);
            return { agent: { id: data.sessionId }, dispose: async () => {} };
          },
        }
      : {}),
    get: (id) => (state.liveSessions.has(id) ? { id } : undefined),
  };

  const agentPresets = {
    async resolve(presetId) {
      return { id: presetId ?? 'smoke-default-preset' };
    },
    async mount(agentCtx, presetId) {
      state.presetMounts.push(presetId);
    },
  };

  const agentDefaultModel = {
    currentSelection: () => ({ provider: 'deepseek', model: 'smoke-model' }),
  };

  const sessionTitle = {
    get: (session) => {
      const title = state.titles.get(session?.id);
      return title === undefined ? undefined : { title };
    },
  };

  const webServer = {
    ...(typeof state.webServerHost === 'string' ? { host: state.webServerHost } : {}),
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };

  const commandsService = {
    register(definition) {
      commands.set(definition.name, definition);
      return () => commands.delete(definition.name);
    },
  };

  /**
   * 桩 configEditor（0.2.0-rc.1）。
   *
   * 真实现把配置写进 profile 的 cordis 补丁，再让 Loader 把值灌进插件的 volatile 引用。
   * 桩直接把 change() 的结果写回 `state.rowRefs`——等价于「Loader 提交新值」那一步，
   * 于是能验出「插件写配置 → 引用更新 → 根目录立刻生效」这条链路。
   */
  const configEditor =
    state.withConfigEditor === true
      ? {
          async edit(entry, change) {
            state.editorEdits.push(entry);
            const current = {};
            for (const [key, ref] of Object.entries(state.rowRefs ?? {})) current[key] = ref.get();
            const next = change(current, {});
            state.editorApplied.push(next);
            for (const [key, value] of Object.entries(next ?? {})) state.rowRefs?.[key]?.set(value);
          },
        }
      : undefined;

  const stub = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    /** 插件自己的 fiber（配置写入要用 `fiber.entry` 当身份）。 */
    fiber: { entry: { id: 'dsh-temptask', options: { id: 'dsh-temptask', name: '@aeroscis/dsh-temptask' } } },
    get(name) {
      switch (name) {
        case 'desktopFiles':
          return state.legacyHost === true ? undefined : desktopFiles;
        case 'sessionController':
          return sessionController;
        case 'sessions':
          return sessions;
        case 'workspaceRegistry':
          return state.noWorkspaceRegistry === true ? undefined : workspaceRegistry;
        case 'sessionTitle':
          return sessionTitle;
        case 'sessionQuery':
          return state.noSessionQuery === true ? undefined : sessionQuery;
        case 'agents':
          return agents;
        case 'sessionData':
          return v3 ? sessionData : undefined;
        case 'agentPresets':
          return state.noAgentPresets === true ? undefined : agentPresets;
        case 'agentDefaultModel':
          return agentDefaultModel;
        case 'configEditor':
          return configEditor;
        case 'connection':
          return state.connection;
        case 'settings':
          return undefined;
        default:
          return undefined;
      }
    },
    inject(names, callback) {
      const map = { commands: commandsService, webServer };
      const child = { get: (name) => map[name], effect: (fn) => fn() };
      if (names.every((name) => map[name] !== undefined)) callback(child);
      return () => {};
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    effect(fn) {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
  };

  return { ctx: stub, listeners, routes, commands, workspaceRegistry };
}

/** 造一个够用的 IncomingMessage（异步可迭代 + method/headers）。 */
function makeRequest(method, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  return {
    method,
    headers: { host: '127.0.0.1:43120' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function makeResponse() {
  const state = { status: 0, body: '' };
  return {
    state,
    setHeader() {},
    writeHead(status) {
      state.status = status;
    },
    end(payload) {
      state.body = typeof payload === 'string' ? payload : '';
    },
  };
}

/** 调一个已注册的路由。 */
async function call(routes, path, method = 'GET', body) {
  const route = routes.get(path);
  assert.ok(route !== undefined, `route ${path} 未注册`);
  const res = makeResponse();
  await route.handler(makeRequest(method, body), res);
  assert.equal(res.state.status, 200, `${path} 期望 200，实际 ${res.state.status}：${res.state.body}`);
  return JSON.parse(res.state.body);
}

const API = '/dsh-temptask/api';

/**
 * 模拟 DSH 的会话销毁：先从 store 里移除（live 集合），再发 `session/disposed`。
 * 真实 DSH 里 disposed 事件正是"会话已离开 store"的公告，顺序反过来会让
 * `open` 的复用/新建分支判断失真。
 */
function disposeSession(stub, state, sessionId) {
  state.liveSessions.delete(sessionId);
  stub.listeners.get('session/disposed')({ id: sessionId });
}

/* ─────────────────────── 测试主体 ─────────────────────── */

console.log(`dsh-temptask smoke @ ${workspace}`);

const state = newState();
const { ctx, listeners, routes, commands, workspaceRegistry } = createStubContext(state);

plugin.apply(ctx, { rootDir, dataDir, autoCleanDays: 0 });

const taskCmd = () => commands.get('temptask');

try {
  /* 1. 空清单与根目录 */
  const initial = await call(routes, `${API}/state`);
  check('GET /state：空清单 + 根目录 + 能力探测（含 workspaceRegistry）', () => {
    assert.equal(initial.ok, true);
    assert.equal(
      initial.pluginVersion,
      pkg.version,
      'state 应带 host 版本，且必须等于 package.json 的 version（手写常量漂移过一次，现在只有一个真相来源）',
    );
    assert.equal(initial.capabilities.canOpenPath, true, '宿主能打开文件夹时能力位应为 true');
    assert.equal(initial.tasks.length, 0);
    assert.equal(initial.rootDir, rootDir);
    assert.equal(initial.dataFile, storeFile);
    assert.equal(initial.capabilities.workspaceRegistry, true);
    assert.equal(initial.capabilities.sessionController, true);
    assert.equal(initial.capabilities.settings, false);
  });

  /* 2. 创建：目录（时间戳）+ 工作区 + 会话 + 挂载 */
  const first = await call(routes, `${API}/create`, 'POST', {});
  check('POST /create：目录名=时间戳，目录真实存在于根目录下', () => {
    assert.equal(first.ok, true);
    assert.ok(
      /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d+)?$/u.test(first.task.dirName),
      `目录名应为时间戳：${first.task.dirName}`,
    );
    assert.ok(existsSync(first.task.path), '任务目录应已创建');
    assert.equal(first.task.path, join(rootDir, first.task.dirName));
    assert.equal(first.task.status, 'active');
  });

  const canonicalFirst = await realpath(first.task.path);
  check('任务目录被做成临时工作区（节点路径 = realpath 归一化后的目录）', () => {
    const created = state.created[0];
    assert.ok(created !== undefined, '应创建工作区');
    assert.equal(created.directory, canonicalFirst);
    assert.equal(created.title, basename(canonicalFirst), '占位标题 = 目录 basename（时间戳）');
    assert.equal(first.workspaceId, created.id);
    assert.equal(first.workspaceCreated, true);
    const entity = workspaceRegistry.get(first.workspaceId);
    assert.equal(directoryOfWorkspace(workspaceRegistry, entity), canonicalFirst);
    assert.equal(entity.defaultEnvironmentId, created.defaultEnvironmentId, '0.4 工作区带默认环境 id');
  });

  check('0.4 建会话：只传 workspaceId（不传 cwd），宿主在主目录建会话并挂进工作区账目', () => {
    assert.equal(state.sessionCalls.length, 1);
    assert.deepEqual(Object.keys(state.sessionCalls[0]), ['workspaceId']);
    assert.equal(state.sessionCalls[0].workspaceId, first.workspaceId);
    assert.equal(state.sessionCwd.get(first.sessionId), first.task.path, '会话 cwd = 工作区主目录');
    assert.match(first.sessionId, /^session-smoke-\d+-1$/u);
  });

  check('会话被挂进该工作区（侧边栏才归到这个节点下）', () => {
    assert.equal(state.attached.length, 1);
    assert.equal(state.attached[0].sessionId, first.sessionId);
    assert.equal(state.attached[0].workspaceId, first.workspaceId);
    assert.ok(
      workspaceRegistry.get(first.workspaceId).sessionIds.includes(first.sessionId),
      '工作区账目里要有这条会话',
    );
  });

  const afterCreate = await call(routes, `${API}/state`);
  check('GET /state 暴露 pendingOpen（供前端自动切会话）', () => {
    assert.equal(afterCreate.tasks.length, 1);
    assert.equal(afterCreate.pendingOpen.sessionId, first.sessionId);
    assert.equal(afterCreate.pendingOpen.taskId, first.task.id);
    assert.equal(afterCreate.tasks[0].workspacePresent, true);
  });

  /*
   * B1 回归（0.3.0 语义变化）：会话由存储持有，回合结束后仍留在内存里（live=true），
   * 所以「运行中」不能再用 live 当判据，必须看 sessionController.state().running。
   */
  state.runningSessions.add(first.sessionId);
  const runningView = await call(routes, `${API}/state`);
  state.runningSessions.delete(first.sessionId);
  const idleView = await call(routes, `${API}/state`);
  check('B1：/state 的「运行中」看会话是否真在跑，而不是看在不在内存里', () => {
    const runningTask = runningView.tasks.find((task) => task.id === first.task.id);
    assert.equal(runningTask.running, true, '回合进行中 → running=true');
    assert.equal(runningTask.live, true);

    const idleTask = idleView.tasks.find((task) => task.id === first.task.id);
    assert.equal(idleTask.live, true, '0.3.x 的常态：会话回合结束后仍在内存里');
    assert.equal(idleTask.running, false, '回合结束后不应再报运行中');
  });

  /* 3. 第二次创建：目录不冲突，各自有独立工作区 */
  const second = await call(routes, `${API}/create`, 'POST', {});
  check('第二个任务：独立目录 + 独立工作区（隔离）', () => {
    assert.equal(second.ok, true);
    assert.notEqual(second.task.path, first.task.path);
    assert.notEqual(second.workspaceId, first.workspaceId);
    assert.ok(existsSync(first.task.path) && existsSync(second.task.path));
    assert.equal(state.created.length, 2);
  });

  /* 4. 命名相关的东西已经彻底移除 */
  check('已移除命名相关接口：没有 preview / rename 路由', () => {
    assert.equal(routes.has(`${API}/preview`), false);
    assert.equal(routes.has(`${API}/rename`), false);
    assert.equal(routes.has(`${API}/create`), true);
  });

  /* 5. 会话标题变化**不**应改动工作区标题 */
  // 回归用例：曾经插件监听 session/title 并把 DSH 总结的标题写回工作区，
  // 于是每轮对话都可能给侧边栏节点改名，还会覆盖用户手动改的名字。
  state.titles.set(first.sessionId, '修复登录 bug');
  listeners.get('session/event')({ id: first.sessionId }, { type: 'session/title' });
  await sleep(60);
  const titled = await call(routes, `${API}/state`);
  check('会话标题变化不改工作区标题（节点名保持目录名，且不调用 setTitle）', () => {
    const row = titled.tasks.find((task) => task.id === first.task.id);
    assert.equal(row.title, first.task.dirName, '节点标题应仍是目录名');
    assert.deepEqual(state.titleCalls, [], '不应该调用 workspace.setTitle');
  });

  /* 6. 打开：目录缺失 → MISSING_DIR */
  await rm(second.task.path, { recursive: true, force: true });
  const openMissing = await call(routes, `${API}/open`, 'POST', { id: second.task.id });
  check('打开目录已被删除的任务 → MISSING_DIR', () => {
    assert.equal(openMissing.ok, false);
    assert.equal(openMissing.code, 'MISSING_DIR');
  });

  /* 7. 打开：复用活会话 */
  const reopened = await call(routes, `${API}/open`, 'POST', { id: first.task.id });
  check('POST /open 复用仍然活着的会话（reused=true）', () => {
    assert.equal(reopened.ok, true);
    assert.equal(reopened.reused, true);
    assert.equal(reopened.sessionId, first.sessionId);
  });

  /* 8. 删除：confirm 语义 + 目录/节点/记录三样都清 */
  const deleteWithoutConfirm = await call(routes, `${API}/delete`, 'POST', { id: second.task.id });
  check('删除缺 confirm → CONFIRM_REQUIRED', () => {
    assert.equal(deleteWithoutConfirm.ok, false);
    assert.equal(deleteWithoutConfirm.code, 'CONFIRM_REQUIRED');
  });

  const removed = await call(routes, `${API}/delete`, 'POST', { id: second.task.id, confirm: true });
  check('带 confirm 删除 → 目录 + 节点 + 记录都清掉', () => {
    assert.equal(removed.ok, true);
    assert.equal(removed.workspaceRemoved, true);
    assert.equal(workspaceRegistry.get(second.workspaceId), undefined);
    assert.ok(!existsSync(second.task.path));
  });

  /* 9. /temptask 命令 */
  check('/temptask 命令已注册', () => {
    assert.ok(taskCmd() !== undefined, '/temptask 未被注册');
    assert.equal(
      taskCmd().name,
      'temptask',
      '命令名应由包名派生（dsh-temptask → temptask）：官方是 compact/feedback/goal 这种单词，不带连字符',
    );
    assert.equal(
      commands.get('task'),
      undefined,
      '不该占用通用词 /task——DSH 或别的插件将来可能要用，占住它既误导又会打架',
    );
  });

  const listText = await taskCmd().handler({ agent: { id: 'session-x' }, rawInput: 'list' });
  check('/temptask list 输出目录、节点、状态', () => {
    assert.equal(listText.kind, 'success');
    assert.ok(listText.text.includes(first.task.path), listText.text);
    assert.ok(listText.text.includes(first.task.dirName), listText.text);
    assert.equal(
      listText.text.includes('修复登录 bug'),
      false,
      '会话标题不该被写到任务/节点名上',
    );
  });

  const newText = await taskCmd().handler({ agent: { id: 'session-x' }, rawInput: 'new' });
  check('/temptask new 无需命名：建目录+工作区+会话，并说明节点名=目录名', () => {
    assert.equal(newText.kind, 'success');
    assert.ok(newText.text.includes('无需起名'), newText.text);
    assert.ok(newText.text.includes(rootDir), newText.text);
  });

  const cleanPreview = await taskCmd().handler({ agent: { id: 'session-x' }, rawInput: 'clean --all' });
  check('/temptask clean 不带 --yes 只预览', () => {
    assert.equal(cleanPreview.kind, 'success');
    assert.ok(cleanPreview.text.includes('将要删除'), cleanPreview.text);
    assert.ok(existsSync(first.task.path), '预览阶段不得真删');
  });

  /* 10. 会话关闭 → closed */
  check('已注册 session/created / disposed / event 钩子', () => {
    assert.equal(typeof listeners.get('session/created'), 'function');
    assert.equal(typeof listeners.get('session/disposed'), 'function');
    assert.equal(typeof listeners.get('session/event'), 'function');
  });

  disposeSession({ listeners }, state, first.sessionId);
  await sleep(50);
  const closed = await call(routes, `${API}/state`);
  check('session/disposed → 任务状态 closed', () => {
    const row = closed.tasks.find((task) => task.id === first.task.id);
    assert.equal(row.status, 'closed');
    assert.ok(typeof row.closedAt === 'number');
  });

  /* 11. 自动登记（外部会话的 cwd 落在任务根目录下） */
  const adoptedDir = join(rootDir, '2026-01-01-00-00-00');
  await mkdir(adoptedDir, { recursive: true });
  // 桩的 sessionCwd 扮演 DSH 里「会话已持久化的 header」——attachSession 校验的是它，
  // 而不是 sessionController.create 的调用参数（真实 DSH 走 host.readSessionHeader）。
  state.sessionCwd.set('session-adopted', adoptedDir);
  listeners.get('session/created')({ id: 'session-adopted', header: { cwd: adoptedDir } });
  await sleep(60);
  const adoptedState = await call(routes, `${API}/state`);
  check('session/created 自动登记成任务并建出它的节点', () => {
    const row = adoptedState.tasks.find((task) => task.sessionId === 'session-adopted');
    assert.ok(row !== undefined, '外部会话应被自动登记');
    assert.equal(row.path, adoptedDir);
    assert.equal(row.workspacePresent, true);
    assert.ok(
      state.attached.some((entry) => entry.sessionId === 'session-adopted'),
      '自动登记也要挂进工作区',
    );
  });

  /* 12. 片段命中多个任务时要求消歧（节点标题=目录名之后，用时间戳前缀来制造歧义） */
  const manyTasks = (await call(routes, `${API}/state`)).tasks;
  assert.ok(manyTasks.length >= 2, '本用例需要至少两个任务');
  const sharedPrefix = manyTasks[0].dirName.slice(0, 4); // 例如 "2026"
  const ambiguous = await taskCmd().handler({
    agent: { id: 'session-x' },
    rawInput: `open ${sharedPrefix}`,
  });
  check('/temptask open 片段命中多个任务 → 提示消歧而不是猜一个', () => {
    assert.equal(ambiguous.kind, 'error');
    assert.ok(/匹配到|同名/u.test(ambiguous.text), ambiguous.text);
  });

  const exactOpen = await taskCmd().handler({ agent: { id: 'session-x' }, rawInput: `open ${first.task.id}` });
  check('/temptask open <ID> 精确指定可打开', () => {
    assert.equal(exactOpen.kind, 'success');
    assert.ok(exactOpen.text.includes(first.task.path), exactOpen.text);
  });

  /* 13. 清理全部：只删子目录/节点，根目录保留 */
  const cleanAll = await taskCmd().handler({ agent: { id: 'session-x' }, rawInput: 'clean --all --yes' });
  const afterClean = await call(routes, `${API}/state`);
  check('/temptask clean --all --yes：清空任务但保留根目录', () => {
    assert.equal(cleanAll.kind, 'success');
    assert.equal(afterClean.tasks.length, 0);
    assert.ok(existsSync(rootDir), '任务根目录本身绝不能被删除');
    assert.ok(!existsSync(adoptedDir), '任务子目录应被删除');
    assert.equal(workspaceRegistry.list().length, 0, '侧边栏节点也应清理干净');
  });

  /* 14. 路径穿越防护 */
  const victim = join(workspace, 'victim');
  await mkdir(victim, { recursive: true });
  await writeFile(join(victim, 'keep.txt'), 'do not delete', 'utf8');
  await writeFile(
    storeFile,
    JSON.stringify({
      version: 1,
      rootDir,
      tasks: [
        {
          id: 'task-evil',
          dirName: '../victim',
          path: victim,
          createdAt: Date.now(),
          status: 'active',
        },
      ],
    }),
    'utf8',
  );

  const evil = createStubContext(newState());
  plugin.apply(evil.ctx, { rootDir, dataDir, autoCleanDays: 0 });
  const evilDelete = await call(evil.routes, `${API}/delete`, 'POST', { id: 'task-evil', confirm: true });
  check('拒绝删除根目录之外的路径（路径穿越防护）', () => {
    assert.equal(evilDelete.ok, false);
    assert.equal(evilDelete.code, 'OUTSIDE_ROOT');
    assert.ok(existsSync(join(victim, 'keep.txt')), '根目录外的文件必须毫发无损');
  });

  /* 15. 清单损坏 → 备份 + 重建 */
  await writeFile(storeFile, '{ this is not json', 'utf8');
  const corrupt = createStubContext(newState());
  plugin.apply(corrupt.ctx, { rootDir, dataDir, autoCleanDays: 0 });
  const corruptState = await call(corrupt.routes, `${API}/state`);
  check('清单损坏 → 备份 tasks.json.bak 并重建空清单', () => {
    assert.equal(corruptState.tasks.length, 0);
    assert.ok(existsSync(`${storeFile}.bak`), '损坏清单应被备份');
    assert.ok(
      corruptState.warnings.some((line) => line.includes('损坏')),
      `应有损坏告警：${JSON.stringify(corruptState.warnings)}`,
    );
  });

  /* 16. 目录被手工删除 → 启动对账丢弃记录 */
  await rm(rootDir, { recursive: true, force: true });
  await mkdir(rootDir, { recursive: true });
  const ghost = join(rootDir, '2020-01-01-00-00-00');
  await writeFile(
    storeFile,
    JSON.stringify({
      version: 1,
      rootDir,
      tasks: [
        {
          id: 'task-ghost',
          dirName: '2020-01-01-00-00-00',
          path: ghost,
          createdAt: Date.now(),
          status: 'closed',
        },
      ],
    }),
    'utf8',
  );
  const reconcile = createStubContext(newState());
  plugin.apply(reconcile.ctx, { rootDir, dataDir, autoCleanDays: 0 });
  const reconcileState = await call(reconcile.routes, `${API}/state`);
  check('目录已不存在的记录在启动时被丢弃并告警', () => {
    assert.equal(reconcileState.tasks.length, 0);
    assert.ok(
      reconcileState.warnings.some((line) => line.includes('目录已不存在')),
      JSON.stringify(reconcileState.warnings),
    );
  });

  /* 17. autoCleanDays 启动清理（顺带归档会话） */
  const staleDir = join(rootDir, '2019-01-01-00-00-00');
  await mkdir(staleDir, { recursive: true });
  await writeFile(
    storeFile,
    JSON.stringify({
      version: 1,
      rootDir,
      tasks: [
        {
          id: 'task-stale',
          dirName: '2019-01-01-00-00-00',
          path: staleDir,
          sessionId: 'session-stale',
          createdAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
          lastOpenedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
          status: 'closed',
        },
      ],
    }),
    'utf8',
  );
  const autoState = newState();
  const auto = createStubContext(autoState);
  plugin.apply(auto.ctx, { rootDir, dataDir, autoCleanDays: 30 });
  const afterAuto = await call(auto.routes, `${API}/state`);
  check('autoCleanDays=30 启动清理 40 天前已关闭任务，并归档它的会话', () => {
    assert.equal(afterAuto.tasks.length, 0);
    assert.ok(!existsSync(staleDir));
    assert.deepEqual(autoState.archived, ['session-stale'], '自动清理应归档会话而不是丢进未分组');
  });

  /* 18. 能力缺失：没有 workspaceRegistry 时回滚目录 */
  const noWs = createStubContext(newState({ noWorkspaceRegistry: true }));
  plugin.apply(noWs.ctx, { rootDir, dataDir, autoCleanDays: 0 });
  const before = (await call(noWs.routes, `${API}/state`)).tasks.length;
  const noWsCreate = await call(noWs.routes, `${API}/create`, 'POST', {});
  const noWsState = await call(noWs.routes, `${API}/state`);
  check('宿主缺 workspaceRegistry → 拒绝建任务并回滚目录（不留半成品）', () => {
    assert.equal(noWsCreate.ok, false);
    assert.equal(noWsCreate.code, 'WORKSPACE_UNAVAILABLE');
    assert.equal(noWsState.tasks.length, before);
    assert.equal(noWsState.capabilities.workspaceRegistry, false);
  });

  /* 19. 跨进程并发：同一个 DSH_HOME 下两个 profile（两个 host 进程）同时运行 */
  const sharedData = join(workspace, 'shared-data');
  const peerA = createStubContext(newState());
  const peerB = createStubContext(newState());
  plugin.apply(peerA.ctx, { rootDir, dataDir: sharedData, autoCleanDays: 0 });
  plugin.apply(peerB.ctx, { rootDir, dataDir: sharedData, autoCleanDays: 0 });

  const peerATask = await call(peerA.routes, `${API}/create`, 'POST', {});
  const peerBTask = await call(peerB.routes, `${API}/create`, 'POST', {});
  const sharedStore = JSON.parse(await readFile(join(sharedData, 'tasks.json'), 'utf8'));
  check('两个 host 并发写清单不会互相覆盖（写入前重读磁盘）', () => {
    const paths = sharedStore.tasks.map((row) => row.path);
    assert.ok(paths.includes(peerATask.task.path), 'B 的整份覆盖把 A 刚写的记录抹掉了');
    assert.ok(paths.includes(peerBTask.task.path));
    assert.equal(sharedStore.tasks.length, 2);
  });

  const peerAView = await call(peerA.routes, `${API}/state`);
  check('GET /state 会先重读磁盘，看得到另一个 host 建的任务', () => {
    assert.ok(peerAView.tasks.some((task) => task.id === peerBTask.task.id));
  });

  const beforeDisposed = await readFile(join(sharedData, 'tasks.json'), 'utf8');
  peerB.listeners.get('session/disposed')({ id: 'session-not-a-task-at-all' });
  await sleep(80);
  const afterDisposed = await readFile(join(sharedData, 'tasks.json'), 'utf8');
  check('非任务会话事件不产生清单变更（幂等写会跳过落盘）', () => {
    assert.equal(afterDisposed, beforeDisposed);
  });

  await call(peerA.routes, `${API}/clean`, 'POST', { all: true, confirm: true });

  /* 20. 完全缺少相关服务时的优雅降级 */
  const bareCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    get: () => undefined,
    inject: () => () => {},
    on: () => () => {},
    effect: (fn) => {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
  };
  check('宿主缺少全部相关服务时 apply 不抛错（优雅降级）', () => {
    assert.doesNotThrow(() => plugin.apply(bareCtx, { rootDir, dataDir }));
  });

  /* 21. 删除策略 archive（默认）：连旧会话一起归档，不再掉进未分组 */
  const polState = newState();
  const pol = createStubContext(polState);
  plugin.apply(pol.ctx, { rootDir, dataDir: join(workspace, 'policy-data'), autoCleanDays: 0, onDeleteSessions: 'archive' });

  const archivedTask = await call(pol.routes, `${API}/create`, 'POST', {});
  disposeSession(pol, polState, archivedTask.sessionId); // 第一条会话结束
  await sleep(40);
  const secondSession = await call(pol.routes, `${API}/open`, 'POST', { id: archivedTask.task.id });
  const archivedDelete = await call(pol.routes, `${API}/delete`, 'POST', {
    id: archivedTask.task.id,
    confirm: true,
  });
  const polView = await call(pol.routes, `${API}/state`);
  check('删除任务（archive 策略）：该任务的全部会话都被归档，目录/节点/记录照清', () => {
    assert.equal(polView.config.onDeleteSessions, 'archive', '策略应出现在 /state 的配置里');
    assert.equal(archivedDelete.ok, true);
    assert.equal(
      archivedDelete.sessionsArchived,
      2,
      '应归档工作区账目里的每一条会话，而不是只归档最后一条',
    );
    assert.deepEqual(
      [...polState.archived].sort(),
      [archivedTask.sessionId, secondSession.sessionId].sort(),
    );
    assert.equal(
      archivedDelete.sessionsCanceled,
      1,
      '第二条会话是 open 新建的、仍然活着，删除前应先中止它的当轮',
    );
    assert.equal(pol.workspaceRegistry.get(archivedTask.workspaceId), undefined);
    assert.equal(existsSync(archivedTask.task.path), false);
    assert.equal(polView.tasks.length, 0);
  });

  /* 22. 运行中的任务：删除前先中止当轮 */
  const canceledBefore = polState.canceled.length;
  const liveTask = await call(pol.routes, `${API}/create`, 'POST', {});
  // 0.4：运行中的会话默认拒绝归档（WorkspaceActiveSessionError），除非带 stopActivity: true。
  polState.runningSessions.add(liveTask.sessionId);
  const liveDelete = await call(pol.routes, `${API}/delete`, 'POST', {
    id: liveTask.task.id,
    confirm: true,
  });
  check('删除仍在运行的任务：先 cancel 当轮再删目录（不让 agent 往已消失的目录写）', () => {
    assert.equal(liveDelete.ok, true);
    assert.equal(liveDelete.sessionsCanceled, 1);
    assert.equal(liveDelete.sessionsArchived, 1, '活动中的会话用 stopActivity: true 归档成功');
    assert.deepEqual(polState.canceled.slice(canceledBefore), [liveTask.sessionId]);
    assert.deepEqual(
      polState.archiveCalls[polState.archiveCalls.length - 1],
      { sessionId: liveTask.sessionId, stopActivity: true },
    );
  });

  /* 23. 删除策略 keep：不归档，会话留在官方的「未分组」 */
  const keepState = newState();
  const keep = createStubContext(keepState);
  plugin.apply(keep.ctx, { rootDir, dataDir: join(workspace, 'keep-data'), autoCleanDays: 0, onDeleteSessions: 'keep' });
  const keepTask = await call(keep.routes, `${API}/create`, 'POST', {});
  const keepDelete = await call(keep.routes, `${API}/delete`, 'POST', {
    id: keepTask.task.id,
    confirm: true,
  });
  check('删除策略 keep：目录/节点/记录照删，但一条会话都不归档', () => {
    assert.equal(keepDelete.ok, true);
    assert.equal(keepDelete.sessionsArchived, 0);
    assert.deepEqual(keepState.archived, []);
  });

  /* 24. 打开任务根目录（0.3.x 的 desktopFiles，旧宿主退回 openWorkspacePath）+ 宿主不支持时如实降级 */
  const openOk = await call(routes, `${API}/open-root`, 'POST', {});
  check('POST /open-root：用官方 desktopFiles.open 打开任务根目录', () => {
    assert.equal(openOk.ok, true);
    assert.equal(openOk.opened, true);
    assert.equal(openOk.path, rootDir);
    assert.deepEqual(state.opened, [rootDir], '应把任务根目录交给宿主的文件管理器');
  });

  // 桩已把「没传 signal」做成抛错（复刻真实现第一行），所以上一条通过就说明传了；
  // 这里再用一个干净实例复验一次，把这条约束显式写下来。
  const probeState = newState();
  const probe = createStubContext(probeState);
  plugin.apply(probe.ctx, { rootDir, dataDir: join(workspace, 'probe-data'), autoCleanDays: 0 });
  const probeResult = await call(probe.routes, `${API}/open-root`, 'POST', {});
  check('调用 desktopFiles.open 必须带 AbortSignal（真实现会立刻 signal.throwIfAborted）', () => {
    assert.equal(probeResult.opened, true);
    assert.deepEqual(probeState.opened, [rootDir]);
  });

  // 旧宿主（0.2.x）没有 desktopFiles，退回 sessionController.openWorkspacePath；
  // 那条路也要能用，否则范围里保留 0.2.x 就是空话。
  const legacyHostState = newState({ legacyHost: true });
  const legacyHost = createStubContext(legacyHostState);
  plugin.apply(legacyHost.ctx, { rootDir, dataDir: join(workspace, 'legacy-host-data'), autoCleanDays: 0 });
  const legacyHostView = await call(legacyHost.routes, `${API}/state`);
  const legacyHostResult = await call(legacyHost.routes, `${API}/open-root`, 'POST', {});
  check('旧宿主（无 desktopFiles）：退回 sessionController.openWorkspacePath', () => {
    assert.equal(legacyHostView.capabilities.canOpenPath, true);
    assert.equal(legacyHostResult.opened, true);
    assert.deepEqual(legacyHostState.opened, [rootDir]);
  });

  const noOpenState = newState({ noOpenPath: true });
  const noOpen = createStubContext(noOpenState);
  plugin.apply(noOpen.ctx, { rootDir, dataDir: join(workspace, 'noopen-data'), autoCleanDays: 0 });
  const noOpenView = await call(noOpen.routes, `${API}/state`);
  const noOpenResult = await call(noOpen.routes, `${API}/open-root`, 'POST', {});
  check('宿主不能打开文件夹时：能力位为 false，且接口如实返回原因（客户端退回复制）', () => {
    assert.equal(noOpenView.capabilities.canOpenPath, false);
    assert.equal(noOpenResult.ok, true);
    assert.equal(noOpenResult.opened, false);
    assert.ok(typeof noOpenResult.reason === 'string' && noOpenResult.reason.length > 0, noOpenResult);
  });

  /* 25. 数据安全：任务根目录里的**未登记**内容必须毫发无损 */
  // 这是全插件唯一"一错就丢用户数据"的地方，所以用真文件系统正反两面各验一次：
  //   - clean --all 只删**记录在案**的任务目录；
  //   - autoCleanDays 启动清理同理。
  const safetyData = join(workspace, 'safety-data');
  const safetyState = newState();
  const safety = createStubContext(safetyState);
  plugin.apply(safety.ctx, { rootDir, dataDir: safetyData, autoCleanDays: 0 });

  const bystander = join(rootDir, 'my-important-stuff');
  await mkdir(join(bystander, 'nested'), { recursive: true });
  await writeFile(join(bystander, 'keep.txt'), 'do not touch', 'utf8');
  const bystanderSibling = join(rootDir, 'another-personal-dir');
  await mkdir(bystanderSibling, { recursive: true });
  await writeFile(join(bystanderSibling, 'notes.md'), 'mine', 'utf8');

  const safetyTask = await call(safety.routes, `${API}/create`, 'POST', {});
  const safetyClean = await call(safety.routes, `${API}/clean`, 'POST', { all: true, confirm: true });
  check('clean --all：只删登记在案的任务目录，根目录里的无关目录/文件毫发无损', () => {
    assert.equal(safetyClean.ok, true);
    assert.equal(safetyClean.removed.length, 1);
    assert.equal(existsSync(safetyTask.task.path), false, '任务目录应被删除');
    assert.ok(existsSync(join(bystander, 'keep.txt')), '根目录里未登记的目录不能被碰');
    assert.ok(existsSync(join(bystander, 'nested')), '未登记目录的子目录同样不能被碰');
    assert.ok(existsSync(join(bystanderSibling, 'notes.md')), '另一个无关目录也不能被碰');
    assert.ok(existsSync(rootDir), '任务根目录本身永远不能删');
  });

  // 自动清理走的是同一条 disposeTask，用「已关闭且过期」的记录再验一次
  const staleSafetyTask = await call(safety.routes, `${API}/create`, 'POST', {});
  disposeSession(safety, safetyState, staleSafetyTask.sessionId);
  await sleep(40);
  await writeFile(
    join(safetyData, 'tasks.json'),
    JSON.stringify({
      version: 1,
      rootDir,
      tasks: [
        {
          id: 'task-stale-safety',
          dirName: staleSafetyTask.task.dirName,
          path: staleSafetyTask.task.path,
          workspaceId: staleSafetyTask.workspaceId,
          createdAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
          lastOpenedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
          status: 'closed',
        },
      ],
    }),
    'utf8',
  );
  const safetyAuto = createStubContext(newState());
  plugin.apply(safetyAuto.ctx, { rootDir, dataDir: safetyData, autoCleanDays: 30 });
  await call(safetyAuto.routes, `${API}/state`);
  check('autoCleanDays 清理：同样不碰根目录里未登记的内容', () => {
    assert.ok(existsSync(join(bystander, 'keep.txt')), '自动清理也不能碰未登记的目录');
    assert.ok(existsSync(join(bystanderSibling, 'notes.md')));
  });

  /* ── 0.2.0-rc.1 的配置模型：volatile 引用 + configEditor ── */

  const refRoot = join(workspace, 'ref-root');
  const refNextRoot = join(workspace, 'ref-root-next');
  const refData = join(workspace, 'ref-data');
  const refState = newState({
    withConfigEditor: true,
    rowRefs: volatileRow({
      rootDir: refRoot,
      dataDir: refData,
      autoCleanDays: 0,
      onDeleteSessions: 'archive',
    }),
  });
  const refHost = createStubContext(refState);
  plugin.apply(refHost.ctx, refState.rowRefs);

  const refInitial = await call(refHost.routes, `${API}/state`);
  check('0.2.0：行配置是 volatile 引用时，apply 取到的是引用里的当前值', () => {
    assert.equal(refInitial.ok, true);
    assert.equal(refInitial.config.rootDir, refRoot, '引用要能读出根目录');
    assert.equal(refInitial.config.dataDir, refData);
    assert.equal(refInitial.config.onDeleteSessions, 'archive');
  });

  check('0.2.0：有 configEditor 时配置来源标为 plugin-config（官方「设置 → 插件」那一份）', () => {
    assert.equal(refInitial.configSource, 'plugin-config');
    assert.equal(refInitial.capabilities.settings, true, '有 configEditor 就是「宿主托管配置」');
  });

  const refWritten = await call(refHost.routes, `${API}/config`, 'POST', { rootDir: refNextRoot });
  check('0.2.0：/api/config 写入走 configEditor.edit（写 profile 补丁，而不是 config.json）', () => {
    assert.equal(refWritten.ok, true, JSON.stringify(refWritten));
    assert.equal(refState.editorEdits.length, 1, '应当调用一次 configEditor.edit');
    assert.equal(refState.editorEdits[0].options.id, 'dsh-temptask', 'edit 的 entry 必须是本插件那一行');
    const applied = refState.editorApplied[0];
    assert.equal(applied.rootDir, refNextRoot, 'change() 要给出完整的新行配置');
    assert.equal(applied.dataDir, refData, '未改动的字段必须原样保留（不能整体覆盖成 patch）');
    assert.equal(applied.onDeleteSessions, 'archive');
    assert.equal(existsSync(join(refData, 'config.json')), false, '走 configEditor 时不该再落 config.json');
  });

  check('0.2.0：改完配置立刻换根目录（引用更新后重新载入清单）', () => {
    // 上一项已把 rootDir 改成 refNextRoot；返回体里的 config 应当已是新值。
    assert.equal(refWritten.config.rootDir, refNextRoot);
  });

  const refTask = await call(refHost.routes, `${API}/create`, 'POST', {});
  check('0.2.0：新任务落在「改后的根目录」下（热更新真的生效）', () => {
    assert.equal(refTask.ok, true, JSON.stringify(refTask));
    assert.equal(refTask.task.path.startsWith(refNextRoot), true, refTask.task.path);
  });

  // Loader 在 volatile 值变化后往插件自己的 ctx 上发 loader/volatile-update
  const refRootThird = join(workspace, 'ref-root-third');
  refState.rowRefs.rootDir.set(refRootThird);
  const volatileListener = refHost.listeners.get('loader/volatile-update');
  check('0.2.0：已注册 loader/volatile-update 监听（官方表单改配置时靠它同步）', () => {
    assert.equal(typeof volatileListener, 'function');
  });
  volatileListener();
  await sleep(80);
  const refTask2 = await call(refHost.routes, `${API}/create`, 'POST', {});
  check('0.2.0：volatile-update 事件后重新读引用（根目录再次切换）', () => {
    assert.equal(refTask2.ok, true, JSON.stringify(refTask2));
    assert.equal(refTask2.task.path.startsWith(refRootThird), true, refTask2.task.path);
  });

  // 没有 configEditor 的宿主：仍写 config.json（旧行为不回退）
  const fileData = join(workspace, 'file-data');
  const fileState = newState();
  const fileHost = createStubContext(fileState);
  plugin.apply(fileHost.ctx, { rootDir, dataDir: fileData, autoCleanDays: 0 });
  const fileWritten = await call(fileHost.routes, `${API}/config`, 'POST', { autoCleanDays: 5 });
  const fileStateAfter = await call(fileHost.routes, `${API}/state`);
  check('没有 configEditor 的宿主：/api/config 仍写 config.json（降级通道保留）', () => {
    assert.equal(fileWritten.ok, true, JSON.stringify(fileWritten));
    assert.equal(fileWritten.config.autoCleanDays, 5);
    assert.equal(existsSync(join(fileData, 'config.json')), true);
    assert.equal(fileStateAfter.configSource, 'config-file');
  });

  // 字段 schema：schemastery 3.18.4 才有 volatile()，3.18.2 上必须退化成普通字段
  const fakeZ = (withVolatile) => {
    const calls = { volatile: 0, description: 0, default: 0 };
    const field = () => {
      const api = {
        default: () => {
          calls.default += 1;
          return api;
        },
        description: () => {
          calls.description += 1;
          return api;
        },
      };
      if (withVolatile) {
        api.volatile = () => {
          calls.volatile += 1;
          return api;
        };
      }
      return api;
    };
    return { calls, z: { string: field, number: field, const: field, union: field, object: (shape) => ({ shape }) } };
  };
  const modern = fakeZ(true);
  const legacy = fakeZ(false);
  check('插件 Config：4 个字段；有 volatile() 就标热更新，没有（旧 schemastery）就不标', async () => {
    const fields = configModule.buildPluginConfigFields(modern.z);
    assert.deepEqual(Object.keys(fields), ['rootDir', 'autoCleanDays', 'onDeleteSessions', 'dataDir']);
    assert.equal(modern.calls.volatile, 4, 'schemastery 3.18.4：四个字段都应标 volatile');
    assert.equal(modern.calls.description, 4, '官方设置表单要显示说明文字');
    const legacyFields = configModule.buildPluginConfigFields(legacy.z);
    assert.deepEqual(Object.keys(legacyFields), ['rootDir', 'autoCleanDays', 'onDeleteSessions', 'dataDir']);
    assert.equal(legacy.calls.volatile, 0, 'schemastery 3.18.2 没有 volatile()，不能调用它');
  });

  check('包入口导出 Config（加载器按这个字段渲染插件设置表单）', () => {
    assert.equal(Object.hasOwn(entry, 'Config'), true, 'lib/index.js 必须再导出 Config');
  });

  /* ─────────────── 转正：seed 纯函数（官方 fork 语义的守门人） ─────────────── */

  check('seed：空日志 / 只有半轮 → 没有可继承的边界', () => {
    assert.equal(seedModule.buildSeed([]), undefined);
    assert.equal(seedModule.buildSeed([{ type: 'turn/start', seq: 0, time: 1 }]), undefined);
    assert.equal(seedModule.completedPrefixBoundary([]), undefined);
  });

  check('seed：一整轮 → 前缀 + session/end-seed，inheritedEventCount = 前缀长度', () => {
    const events = [
      { type: 'turn/start', seq: 0, time: 10 },
      { type: 'assistant/message', seq: 1, time: 11 },
      { type: 'turn/end', seq: 2, time: 12 },
    ];
    const built = seedModule.buildSeed(events);
    assert.ok(built !== undefined);
    assert.equal(built.inheritedEventCount, 3);
    assert.equal(built.seed.length, 4, '三条前缀 + 一条 end-seed');
    assert.equal(built.seed[3].type, 'session/end-seed');
    assert.equal(built.seed[3].seq, 3, 'end-seed 的 seq 紧接边界之后');
    assert.equal(built.seed[3].time, 12, '时间戳复用边界事件，不发明"未来时间"');
    assert.deepEqual(built.seed[3].data, { inherited: true });
    assert.equal(built.seed[0].type, 'turn/start', '前缀原样保留');
  });

  check('seed：边界之后只吞「不开新回合」的事件（对齐官方 latestCompletedPrefixBoundary）', () => {
    const tail = seedModule.buildSeed([
      { type: 'turn/start', seq: 0, time: 1 },
      { type: 'turn/end', seq: 1, time: 2 },
      { type: 'session/title', seq: 2, time: 3 },
      { type: 'tool/result', seq: 3, time: 4 },
    ]);
    assert.equal(tail?.inheritedEventCount, 4, '收尾之后的杂项事件仍属已完成前缀');

    const nextTurn = seedModule.buildSeed([
      { type: 'turn/start', seq: 0, time: 1 },
      { type: 'turn/end', seq: 1, time: 2 },
      { type: 'turn/start', seq: 2, time: 3 },
    ]);
    assert.equal(nextTurn?.inheritedEventCount, 2, '新回合一旦开始就不再往前缀里吞');

    const nextUser = seedModule.buildSeed([
      { type: 'turn/start', seq: 0, time: 1 },
      { type: 'turn/end', seq: 1, time: 2 },
      { type: 'user/message', seq: 2, time: 3, surfaceOp: 'append' },
    ]);
    assert.equal(nextUser?.inheritedEventCount, 2, '用户又说话 = 边界');

    const spliced = seedModule.buildSeed([
      { type: 'turn/start', seq: 0, time: 1 },
      { type: 'turn/end', seq: 1, time: 2 },
      { type: 'agent/inbox/spliced', seq: 2, time: 3 },
    ]);
    assert.equal(spliced?.inheritedEventCount, 2, '收件箱被改写 = 边界');
  });

  check('seed：seq 与下标不一致 → 拒绝造种子（不猜，交给降级链）', () => {
    assert.equal(
      seedModule.buildSeed([
        { type: 'turn/start', seq: 5, time: 1 },
        { type: 'turn/end', seq: 6, time: 2 },
      ]),
      undefined,
    );
  });

  /* ─────────────── 转正：端到端 ─────────────── */
  // 独立作用域：这一节的变量名（first/second…）与前面的流程重名，包起来互不干扰。
  {

  const promoteRoot = join(workspace, 'promote-root');
  const formalDir = join(workspace, 'formal');
  await mkdir(formalDir, { recursive: true });
  const formalReal = await realpath(formalDir);

  const prState = newState();
  const pr = createStubContext(prState);
  plugin.apply(pr.ctx, {
    rootDir: promoteRoot,
    dataDir: join(workspace, 'promote-data'),
    autoCleanDays: 0,
    onDeleteSessions: 'archive',
  });
  const prCmd = () => pr.commands.get('temptask');

  const first = await call(pr.routes, `${API}/create`, 'POST', {});
  // 给这条会话造一段「已收尾」的历史，并让它结束：转正要在已完成的一轮对话上做边界。
  prState.sessionEvents.set(first.sessionId, [
    { type: 'turn/start', seq: 0, time: 10, data: { turn: 't1' } },
    { type: 'assistant/message', seq: 1, time: 11, data: {} },
    { type: 'turn/end', seq: 2, time: 12, data: { turn: 't1' } },
  ]);
  prState.sessionPresets.set(first.sessionId, 'preset-smoke');
  disposeSession(pr, prState, first.sessionId);

  const noConfirm = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'my-project',
    parentDir: formalDir,
  });
  check('POST /promote 缺 confirm → CONFIRM_REQUIRED（一个字节都没动）', () => {
    assert.equal(noConfirm.ok, false);
    assert.equal(noConfirm.code, 'CONFIRM_REQUIRED');
    assert.ok(existsSync(first.task.path), '预览阶段不得真搬目录');
  });

  /* 校验矩阵：全部必须在「搬目录」之前被拦住，所以原目录必须毫发无损 */
  await writeFile(join(workspace, 'not-a-dir.txt'), 'x', 'utf8');
  await mkdir(join(formalDir, 'taken'), { recursive: true });
  const badName = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'nested/name',
    parentDir: formalDir,
    confirm: true,
  });
  const taken = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'taken',
    parentDir: formalDir,
    confirm: true,
  });
  const fileParent = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'whatever',
    parentDir: join(workspace, 'not-a-dir.txt'),
    confirm: true,
  });
  const insideRoot = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'sneaky',
    parentDir: promoteRoot,
    confirm: true,
  });
  const emptyParent = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'whatever',
    parentDir: '',
    confirm: true,
  });
  const missingParentDir = join(workspace, 'does-not-exist-yet');
  const missingParent = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'whatever',
    parentDir: missingParentDir,
    confirm: true,
  });
  check('转正校验：非法名字 / 目标已存在 / 父目录是文件 / 父目录不存在 / 落在任务根目录内 / 父目录为空', () => {
    assert.equal(badName.code, 'BAD_REQUEST');
    assert.equal(taken.code, 'TARGET_EXISTS');
    assert.equal(fileParent.code, 'BAD_REQUEST');
    assert.equal(insideRoot.code, 'BAD_REQUEST');
    assert.ok(
      String(insideRoot.hint).includes(promoteRoot),
      '落在任务根目录里必须解释清楚为什么不行（那会被当成临时任务重新登记）',
    );
    assert.equal(emptyParent.code, 'BAD_REQUEST');
    assert.equal(missingParent.code, 'BAD_REQUEST');
    assert.ok(
      String(missingParent.message).includes('不存在'),
      '父目录不存在要明说，而不是替用户造一个（少写一层是最常见的手误）',
    );
    assert.equal(existsSync(missingParentDir), false, '绝不能顺手把父目录建出来');
    for (const row of [badName, taken, fileParent, insideRoot, emptyParent, missingParent]) {
      assert.equal(row.ok, false);
    }
    assert.ok(existsSync(first.task.path), '任何校验失败都不许动原目录');
    assert.equal(prState.agentCreates.length, 0, '校验阶段不该建任何会话');
    assert.ok(!existsSync(join(formalDir, 'sneaky')), '不许在任务根目录里留下目标目录');
  });

  const promotesBefore = prState.agentCreates.length;
  const promoted = await call(pr.routes, `${API}/promote`, 'POST', {
    id: first.task.id,
    name: 'my-project',
    parentDir: formalDir,
    carry: true,
    open: true,
    confirm: true,
  });
  const promotedPath = join(formalReal, 'my-project');
  const seeded = prState.agentCreates[prState.agentCreates.length - 1];
  const prView = await call(pr.routes, `${API}/state`);
  check('转正成功：目录搬到新家，原目录消失（rename，不是复制）', () => {
    assert.equal(promoted.ok, true, JSON.stringify(promoted));
    assert.equal(promoted.moved, 'rename');
    assert.equal(promoted.from, first.task.path);
    assert.equal(promoted.to, promotedPath);
    assert.ok(existsSync(promotedPath), '新目录应存在');
    assert.ok(!existsSync(first.task.path), '原目录应已被搬走');
    assert.ok(existsSync(promoteRoot), '任务根目录本身不能被动');
  });

  check('转正成功：新节点 = 新目录名（标题就是目录 basename），旧节点被移除', () => {
    const list = pr.workspaceRegistry.list();
    assert.equal(list.length, 1, '旧节点必须删掉，否则侧边栏会留一个指向空路径的死节点');
    assert.equal(directoryOfWorkspace(pr.workspaceRegistry, list[0]), promotedPath);
    assert.equal(list[0].title, 'my-project', '标题 = 新目录名（DSH 对工作区的默认语义）');
    assert.equal(promoted.workspaceId, list[0].id);
    assert.equal(pr.workspaceRegistry.get(first.workspaceId), undefined);
  });

  check('转正成功：0.4 经 sessionData.create → agents.createFromData 把对话复刻进新 cwd 下的新会话', () => {
    assert.equal(prState.agentCreates.length, promotesBefore + 1, '应当恰好建一条会话');
    assert.equal(prState.legacySeededCreates, 0, '0.4 上不能走会抛 AGENT_INVALID_OPTIONS 的 agents.create 种子路径');
    assert.equal(prState.sessionDataCreates.length, 1, '种子要先写进 sessionData.create');
    assert.equal(prState.sessionDataCreates[0].sessionId, seeded.sessionId);
    assert.equal(prState.sessionDataCreates[0].inheritedEventCount, 3);
    assert.equal(promoted.historyCarried, true);
    assert.equal(promoted.sessionsCarried?.length, 1, '结果里应带上复刻明细');
    assert.equal(promoted.sessionsCarried[0].sessionId, seeded.sessionId);
    assert.equal(promoted.sessionsCarried[0].sourceSessionId, first.sessionId);
    assert.equal(seeded.sessionId, promoted.sessionId);
    assert.equal(seeded.meta.cwd, promotedPath, '新会话的 cwd 必须是新家（不是旧路径）');
    assert.equal(seeded.meta.parentSession, first.sessionId, '父会话指回旧的，留下血缘');
    assert.equal(seeded.meta.isSeeded, true);
    assert.equal(seeded.meta.agentPreset, 'preset-smoke', '预设跟着来源会话走');
    assert.deepEqual(seeded.agentOptions, { provider: 'deepseek', model: 'smoke-model' });
    assert.equal(seeded.inheritedEventCount, 3);
    assert.equal(seeded.seed.length, 4);
    assert.equal(seeded.seed[3].type, 'session/end-seed');
    assert.deepEqual(prState.presetMounts, ['preset-smoke'], '预设必须真的 mount，否则会话没有工具');
    const attached = prState.attached[prState.attached.length - 1];
    assert.deepEqual(attached, { workspaceId: promoted.workspaceId, sessionId: seeded.sessionId });
  });

  check('转正成功：旧会话归档、任务记录移除、pendingOpen 指向新会话', () => {
    assert.deepEqual(prState.archived, [first.sessionId], '旧会话按现有策略归档（不是丢进未分组）');
    assert.equal(promoted.sessionsArchived, 1);
    assert.equal(promoted.sessionsCanceled, 0, '这条会话早已 disposed');
    assert.equal(prView.tasks.length, 0, '任务记录应被移除：它不再是临时任务，也不会被自动清理');
    assert.equal(prView.pendingOpen.sessionId, seeded.sessionId, 'open:true 时前端应切到新会话');
  });

  /* 不带历史：走官方 sessionController（无种子） */
  const second = await call(pr.routes, `${API}/create`, 'POST', {});
  const secondView = await call(pr.routes, `${API}/state`);
  const sessionCallsBefore = prState.sessionCalls.length;
  const createsBefore = prState.agentCreates.length;
  const plain = await call(pr.routes, `${API}/promote`, 'POST', {
    id: second.task.id,
    name: 'plain-move',
    parentDir: formalDir,
    carry: false,
    open: false,
    confirm: true,
  });
  check('carry=false：只搬目录，新会话走官方 sessionController（不碰种子）', () => {
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.equal(plain.historyCarried, false);
    assert.equal(prState.agentCreates.length, createsBefore, '不该走 agents.create');
    assert.equal(prState.sessionCalls.length, sessionCallsBefore + 1);
    assert.deepEqual(
      prState.sessionCalls[prState.sessionCalls.length - 1],
      { workspaceId: plain.workspaceId },
      '0.4 上按 workspaceId 建会话（宿主自己取新家主目录并挂账）',
    );
    assert.equal(
      prState.sessionCwd.get(plain.sessionId),
      join(formalReal, 'plain-move'),
      '新会话的 cwd 必须是新家',
    );
    assert.equal(prState.canceled.includes(second.sessionId), true, '活着的会话先中止当轮再搬');
    assert.equal(plain.sessionsCanceled, 1);
  });
  check('/state 带 sessionIds：客户端据此把「转正」挂到正确的会话行上', () => {
    const row = secondView.tasks.find((task) => task.id === second.task.id);
    assert.deepEqual(row.sessionIds, [second.sessionId]);
  });

  /* 降级链：读不到历史（sessionQuery 抛错）与没有已完成回合，都不能阻断转正 */
  const third = await call(pr.routes, `${API}/create`, 'POST', {});
  const degraded = await call(pr.routes, `${API}/promote`, 'POST', {
    id: third.task.id,
    name: 'no-history',
    parentDir: formalDir,
    carry: true,
    open: false,
    confirm: true,
  });
  check('读不到来源事件流 → 降级成「不带历史的新会话」，转正照常完成', () => {
    assert.equal(degraded.ok, true, JSON.stringify(degraded));
    assert.equal(degraded.historyCarried, false);
    // 新实现的措辞：逐条试过候选会话，都造不出种子（读不到/没完成回合），并如实说明。
    assert.ok(
      String(degraded.historyReason).includes('可继承'),
      degraded.historyReason,
    );
    assert.ok(typeof degraded.sessionId === 'string' && degraded.sessionId.length > 0);
    assert.ok(existsSync(join(formalReal, 'no-history')));
  });

  const fourth = await call(pr.routes, `${API}/create`, 'POST', {});
  prState.sessionEvents.set(fourth.sessionId, [{ type: 'turn/start', seq: 0, time: 1 }]);
  const noTurn = await call(pr.routes, `${API}/promote`, 'POST', {
    id: fourth.task.id,
    name: 'half-turn',
    parentDir: formalDir,
    carry: true,
    open: false,
    confirm: true,
  });
  check('没有「已完成的一轮」→ 降级并如实说明原因（不假装搬了历史）', () => {
    assert.equal(noTurn.ok, true, JSON.stringify(noTurn));
    assert.equal(noTurn.historyCarried, false);
    assert.ok(String(noTurn.historyReason).includes('已完成'), noTurn.historyReason);
    assert.ok(existsSync(join(formalReal, 'half-turn')));
  });

  /* 命令通道：先预览后执行（命令没有对话框，--yes 就是二次确认） */
  const fifth = await call(pr.routes, `${API}/create`, 'POST', {});
  const cmdPreview = await prCmd().handler({
    agent: { id: 'a' },
    rawInput: `promote "${fifth.task.id}" --dir "${formalDir}" --name from-command`,
  });
  const cmdPreviewKeptDir = existsSync(fifth.task.path);
  const cmdRun = await prCmd().handler({
    agent: { id: 'a' },
    rawInput: `promote "${fifth.task.id}" --dir "${formalDir}" --name from-command --yes`,
  });
  const afterCmd = await call(pr.routes, `${API}/state`);
  check('/temptask promote：不带 --yes 只预览（目录不动），带 --yes 才执行', () => {
    assert.equal(cmdPreview.kind, 'success');
    assert.ok(cmdPreview.text.includes('转正预览'), cmdPreview.text);
    assert.ok(cmdPreview.text.includes(join(formalReal, 'from-command').replace(formalReal, formalDir)), cmdPreview.text);
    assert.ok(cmdPreview.text.includes('--yes'), cmdPreview.text);
    assert.equal(cmdPreviewKeptDir, true, '预览不得搬目录');
    assert.equal(cmdRun.kind, 'success', cmdRun.text);
    assert.ok(cmdRun.text.includes('已转正'), cmdRun.text);
    assert.ok(existsSync(join(formalReal, 'from-command')));
    assert.equal(afterCmd.tasks.length, 0, '命令转正后任务记录同样被移除');
  });

  }

  /* ─────────────── 转正：任务名下有多条对话时逐条复刻（0.8.2 回归） ─────────────── */
  {
    const multiState = newState();
    const multi = createStubContext(multiState);
    plugin.apply(multi.ctx, {
      rootDir: join(workspace, 'multi-root'),
      dataDir: join(workspace, 'multi-data'),
      autoCleanDays: 0,
    });

    const eventsOf = (label) => [
      {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: { content: [{ type: 'text', text: label }] },
      },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 't1' } },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 't1' } },
    ];

    // 同一个任务目录里先后开三条会话（本插件每次 /open 都会新开一条）：
    // A、B 各有一轮已完成对话；C 是空会话且最新（账目顺序 C → B → A）。
    const created = await call(multi.routes, `${API}/create`, 'POST', {});
    const taskId = created.task.id;
    const sessionA = created.sessionId;
    multiState.sessionEvents.set(sessionA, eventsOf('第一条对话'));
    multiState.sessionTitles.set(sessionA, '第一条对话标题');
    multiState.sessionPresets.set(sessionA, 'preset-a');
    disposeSession(multi, multiState, sessionA);

    const openedB = await call(multi.routes, `${API}/open`, 'POST', { id: taskId });
    const sessionB = openedB.sessionId;
    multiState.sessionEvents.set(sessionB, eventsOf('第二条对话'));
    multiState.sessionTitles.set(sessionB, '第二条对话标题');
    multiState.sessionPresets.set(sessionB, 'preset-b');
    disposeSession(multi, multiState, sessionB);

    const openedC = await call(multi.routes, `${API}/open`, 'POST', { id: taskId });
    const sessionC = openedC.sessionId;
    disposeSession(multi, multiState, sessionC);

    const before = multiState.agentCreates.length;
    await mkdir(join(workspace, 'multi-formal'), { recursive: true });
    const multiFormalReal = await realpath(join(workspace, 'multi-formal'));
    const promoted = await call(multi.routes, `${API}/promote`, 'POST', {
      id: taskId,
      name: 'all-talks',
      parentDir: join(workspace, 'multi-formal'),
      carry: true,
      open: false,
      confirm: true,
    });
    const newPath = join(multiFormalReal, 'all-talks');
    check('转正：任务名下两条有内容的对话都逐条复刻，只跳过空会话（不再只带一条）', () => {
      assert.equal(promoted.ok, true, JSON.stringify(promoted));
      assert.equal(promoted.historyCarried, true);
      assert.equal(
        multiState.agentCreates.length,
        before + 2,
        '两条有内容的对话各建一条新会话，空会话不建',
      );
      const carried = promoted.sessionsCarried ?? [];
      assert.equal(carried.length, 2);
      assert.deepEqual(
        carried.map((row) => row.sourceSessionId),
        [sessionB, sessionA],
        '按工作区账目顺序（新→旧）复刻，且两条都在',
      );
      assert.deepEqual(
        carried.map((row) => row.sourceTitle),
        ['第二条对话标题', '第一条对话标题'],
      );
      const createdSeeds = multiState.agentCreates.slice(before);
      assert.deepEqual(
        createdSeeds.map((row) => row.meta.parentSession),
        [sessionB, sessionA],
      );
      assert.deepEqual(
        createdSeeds.map((row) => row.meta.cwd),
        [newPath, newPath],
        '两条复刻会话的 cwd 都是新家',
      );
      assert.deepEqual(
        createdSeeds.map((row) => row.meta.agentPreset),
        ['preset-b', 'preset-a'],
        '各自沿用来源会话的预设',
      );
      assert.equal(promoted.sessionId, carried[0].sessionId, '主会话取第一条复刻结果（最近那条对话）');
      const attached = multiState.attached
        .filter((row) => row.workspaceId === promoted.workspaceId)
        .map((row) => row.sessionId);
      assert.deepEqual(
        attached.sort(),
        carried.map((row) => row.sessionId).sort(),
        '两条新会话都挂进了新工作区',
      );
      assert.deepEqual(
        multiState.archived,
        [sessionC, sessionB, sessionA],
        '旧会话全部归档（含没有可继承内容的空会话）',
      );
      assert.ok(
        String(promoted.historyReason ?? '').includes('跳过 1 条'),
        `应说明空会话被跳过：${promoted.historyReason}`,
      );
    });
  }

  /* ─────────────── 转正候选：会话标题 / 首条消息摘要（"认不出是哪个对话"的解法） ─────────────── */

  check('describe 纯函数：标题取官方投影、摘要跳过空消息、超长截断', () => {
    assert.equal(describeModule.projectedTitle({ values: { title: '修复登录 bug' } }), '修复登录 bug');
    assert.equal(describeModule.projectedTitle({ values: { title: null } }), undefined);
    assert.equal(describeModule.projectedTitle({ values: {} }), undefined);
    assert.equal(describeModule.projectedTitle(undefined), undefined);

    const events = [
      { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'image' }] } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: { content: [{ type: 'text', text: '  第一条\n有内容  ' }] },
      },
    ];
    assert.equal(describeModule.firstUserExcerpt(events), '第一条 有内容', '空白要压平、空消息要跳过');
    assert.equal(
      describeModule.firstUserExcerpt([{ type: 'turn/start', seq: 0, time: 1 }]),
      undefined,
      '没有用户消息时不给摘要',
    );
    const long = 'x'.repeat(300);
    const excerpt = describeModule.firstUserExcerpt(
      [{ type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: long }] } }],
      20,
    );
    assert.equal(excerpt.length, 20);
    assert.ok(excerpt.endsWith('…'), excerpt);
  });

  {
    const candState = newState();
    const cand = createStubContext(candState);
    plugin.apply(cand.ctx, {
      rootDir: join(workspace, 'cand-root'),
      dataDir: join(workspace, 'cand-data'),
      autoCleanDays: 0,
    });

    const first = await call(cand.routes, `${API}/create`, 'POST', {});
    const second = await call(cand.routes, `${API}/create`, 'POST', {});
    candState.sessionTitles.set(first.sessionId, '修复登录 bug');
    candState.sessionEvents.set(first.sessionId, [
      {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: { content: [{ type: 'text', text: '  帮我修一下登录页的 500  \n\n 谢谢 ' }] },
      },
    ]);
    candState.sessionEvents.set(second.sessionId, [
      { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'image' }] } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: { content: [{ type: 'text', text: '第二个任务的真实内容' }] },
      },
    ]);

    const candidates = await call(cand.routes, `${API}/candidates`, 'POST', {});
    const byId = new Map((candidates.tasks ?? []).map((task) => [task.id, task]));
    check('POST /candidates：每条任务都带上会话标题与首条消息摘要', () => {
      assert.equal(candidates.ok, true, JSON.stringify(candidates));
      assert.equal(candidates.describeSessions, true);
      assert.equal(candidates.tasks.length, 2);
      const withTitle = byId.get(first.task.id);
      assert.equal(withTitle.sessionTitle, '修复登录 bug');
      assert.equal(withTitle.preview, '帮我修一下登录页的 500 谢谢');
      assert.equal(withTitle.sessionCount, 1);
      const noTitle = byId.get(second.task.id);
      assert.equal(noTitle.sessionTitle, undefined, '没有标题时不能编一个');
      assert.equal(noTitle.preview, '第二个任务的真实内容', '图片消息要跳过，取第一条有文字的消息');
      assert.equal(noTitle.workspacePresent, true);
    });

    const limited = await call(cand.routes, `${API}/candidates`, 'POST', { limit: 1 });
    check('/candidates 有上限：只读前 N 条，其余如实报告 skipped', () => {
      assert.equal(limited.ok, true);
      assert.equal(limited.tasks.length, 1);
      assert.equal(limited.skipped, 1);
    });

    /*
     * 用户实测过的那种情况：任务记录里的"最后一条会话"是**空的**（本插件每次 open 都会在同一个
     * 任务目录里新开一条），真对话躺在同一个任务更早的会话里。这时必须拿更早那条来认人。
     */
    const third = await call(cand.routes, `${API}/create`, 'POST', {});
    disposeSession(cand, candState, third.sessionId);
    const reopened = await call(cand.routes, `${API}/open`, 'POST', { id: third.task.id });
    candState.sessionTitles.set(third.sessionId, '我听说 dsh 的仓库里事无巨细');
    candState.sessionEvents.set(third.sessionId, [
      {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: { content: [{ type: 'text', text: '我听说 dsh 的仓库里事无巨细' }] },
      },
    ]);
    const scanned = await call(cand.routes, `${API}/candidates`, 'POST', {});
    const picked = scanned.tasks.find((task) => task.id === third.task.id);
    check('候选列表：最新那条会话是空的时候，用同一任务里更早的会话认人', () => {
      assert.equal(picked.sessionId, reopened.sessionId, '记录里最后一条就是那条空会话');
      assert.equal(picked.sessionCount, 2);
      assert.equal(
        picked.sessionTitle,
        '我听说 dsh 的仓库里事无巨细',
        '不能只看 task.sessionId——用户真对话在更早那条会话里',
      );
      assert.equal(picked.describedSessionId, third.sessionId, '要说清信息取自哪条会话');
    });

    candState.noSessionQuery = true;
    const degraded = await call(cand.routes, `${API}/candidates`, 'POST', {});
    check('宿主没有 sessionQuery → describeSessions=false，列表照常给（只能显示时间戳）', () => {
      assert.equal(degraded.ok, true);
      assert.equal(degraded.describeSessions, false);
      assert.equal(degraded.tasks.length, 3, '前面已经建了三个任务');
      for (const task of degraded.tasks) {
        assert.equal(task.sessionTitle, undefined);
        assert.equal(task.preview, undefined);
        assert.ok(typeof task.dirName === 'string' && task.dirName.length > 0);
      }
    });
  }

  /* ─── 转正：任务记录里最后一条会话是空的时，要用更早那条有内容的 ─── */
  {
    const emptyState = newState();
    const empty = createStubContext(emptyState);
    plugin.apply(empty.ctx, {
      rootDir: join(workspace, 'empty-root'),
      dataDir: join(workspace, 'empty-data'),
      autoCleanDays: 0,
    });
    const target = await call(empty.routes, `${API}/create`, 'POST', {});
    // 第一条会话：有内容、有完成回合、有标题
    emptyState.sessionEvents.set(target.sessionId, [
      { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: '真实对话' }] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 't1' } },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 't1' } },
    ]);
    emptyState.sessionTitles.set(target.sessionId, '老对话');
    disposeSession(empty, emptyState, target.sessionId);
    // 再 open 一次 → 任务记录里的"最后一条"变成一条空会话
    const reopened = await call(empty.routes, `${API}/open`, 'POST', { id: target.task.id });
    const before = emptyState.agentCreates.length;
    await mkdir(join(workspace, 'empty-formal'), { recursive: true });
    const promoted = await call(empty.routes, `${API}/promote`, 'POST', {
      id: target.task.id,
      name: 'kept-history',
      parentDir: join(workspace, 'empty-formal'),
      carry: true,
      open: false,
      confirm: true,
    });
    const seeded = emptyState.agentCreates[emptyState.agentCreates.length - 1];
    check('转正：最后一条会话是空的 → 自动改用同任务里更早那条有内容的当种子', () => {
      assert.equal(promoted.ok, true, JSON.stringify(promoted));
      assert.equal(promoted.historyCarried, true, '不能因为最后一条是空会话就放弃历史');
      assert.equal(emptyState.agentCreates.length, before + 1);
      assert.equal(seeded.meta.parentSession, target.sessionId, '种子来源必须是有内容的那条');
      assert.ok(seeded.inheritedEventCount >= 2, String(seeded.inheritedEventCount));
      assert.equal(promoted.sessionId, seeded.sessionId);
      assert.notEqual(reopened.sessionId, seeded.meta.parentSession);
    });

    const repaired = await empty.commands
      .get('temptask')
      .handler({ agent: { id: 'a' }, rawInput: `repair "${join(workspace, 'empty-formal', 'kept-history')}"` });
    check('/temptask repair：给已存在的工作区补回孤儿会话的历史', () => {
      assert.equal(repaired.kind, 'success', repaired.text);
      assert.ok(repaired.text.includes('已修复'), repaired.text);
      assert.ok(repaired.text.includes('标题：老对话'), repaired.text);
      const ws = empty.workspaceRegistry
        .list()
        .find((row) => directoryOfWorkspace(empty.workspaceRegistry, row).endsWith('kept-history'));
      assert.ok(ws !== undefined, '修复后工作区仍在');
      assert.ok(ws.sessionIds.length >= 2, `修复后应有至少 2 条会话，实际 ${ws.sessionIds.length}`);
    });
  }

  /* ─── 观察租约：observeSession 的返回值必须归还 ─── */
  {
    const leaseState = newState({ leaseObservations: true });
    const lease = createStubContext(leaseState);
    plugin.apply(lease.ctx, {
      rootDir: join(workspace, 'lease-root'),
      dataDir: join(workspace, 'lease-data'),
      autoCleanDays: 0,
    });

    // 造一个任务，再往它的会话里塞一轮完整对话。
    const first = await call(lease.routes, `${API}/create`, 'POST', {});
    leaseState.sessionEvents.set(first.sessionId, [
      { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: '租约那次的对话' }] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 't1' } },
      { type: 'turn/end', seq: 2, time: 3, data: { turn: 't1' } },
    ]);
    leaseState.sessionTitles.set(first.sessionId, '租约对话');

    // /candidates 会读会话标题与摘要（每条一条观察）。
    await call(lease.routes, `${API}/candidates`, 'POST', {});
    check('观察租约：/candidates 读过的会话全部归还了租约（引用计数不会攒着）', () => {
      assert.ok(leaseState.observedLeases.includes(first.sessionId), '应当观察过这条会话');
      assert.deepEqual(
        [...new Set(leaseState.observedLeases)].sort(),
        [...new Set(leaseState.disposedLeases)].sort(),
        `观察过的会话都该归还；观察 ${JSON.stringify(leaseState.observedLeases)}，归还 ${JSON.stringify(leaseState.disposedLeases)}`,
      );
    });

    // 转正会逐条试候选会话（同样每条一次观察）。
    await mkdir(join(workspace, 'lease-formal'), { recursive: true });
    leaseState.observedLeases.length = 0;
    leaseState.disposedLeases.length = 0;
    const promoted = await call(lease.routes, `${API}/promote`, 'POST', {
      id: first.task.id,
      name: 'lease-promoted',
      parentDir: join(workspace, 'lease-formal'),
      carry: true,
      open: false,
      confirm: true,
    });
    check('观察租约：转正逐条试候选时，每读一条都当场归还', () => {
      assert.equal(promoted.ok, true, JSON.stringify(promoted));
      assert.ok(leaseState.observedLeases.length >= 1, '至少要读过一条来源会话');
      assert.deepEqual(leaseState.disposedLeases, leaseState.observedLeases, '读一条就该还一条');
    });
  }

  /* ─── 0.4 成员语义：会话已被别的工作区记账时不重复归属 ─── */
  {
    const ownedState = newState();
    const owned = createStubContext(ownedState);
    plugin.apply(owned.ctx, {
      rootDir: join(workspace, 'owned-root'),
      dataDir: join(workspace, 'owned-data'),
      autoCleanDays: 0,
    });
    const task = await call(owned.routes, `${API}/create`, 'POST', {});
    // 模拟用户删了任务节点：目录与会话都还在，工作区账目没了。
    await owned.workspaceRegistry.delete(task.workspaceId);
    const otherDir = join(workspace, 'owned-other-workspace');
    await mkdir(otherDir, { recursive: true });
    const other = await owned.workspaceRegistry.create(otherDir);
    await other.attachSession(task.sessionId);
    const reopened = await call(owned.routes, `${API}/open`, 'POST', { id: task.task.id });
    const ownedView = await call(owned.routes, `${API}/state`);
    const row = ownedView.tasks.find((item) => item.id === task.task.id);
    check('0.4 打开任务：会话已被别的工作区记账 → 不重复归属、不复用报错，如实告警', () => {
      assert.equal(reopened.ok, true, JSON.stringify(reopened));
      assert.equal(reopened.reused, true);
      assert.equal(reopened.sessionId, task.sessionId);
      assert.deepEqual(other.sessionIds, [task.sessionId], '原归属工作区保留这条会话');
      const rebuilt = owned.workspaceRegistry.get(row.workspaceId);
      assert.ok(rebuilt !== undefined);
      assert.notEqual(rebuilt.id, other.id);
      assert.equal(rebuilt.sessionIds.includes(task.sessionId), false, '不能被两个工作区同时记账');
      assert.ok(
        ownedView.warnings.some((line) => line.includes('另一个工作区记账') || line.includes('未能挂进任务节点')),
        `应有归属冲突告警：${JSON.stringify(ownedView.warnings)}`,
      );
    });
  }

  /* ─── 旧宿主（≤0.3.x / v2 工作区）回退路径 ─── */
  {
    const legacyState = newState({ workspaceV2: true });
    const legacy = createStubContext(legacyState);
    plugin.apply(legacy.ctx, {
      rootDir: join(workspace, 'legacy-root'),
      dataDir: join(workspace, 'legacy-data'),
      autoCleanDays: 0,
    });
    const task = await call(legacy.routes, `${API}/create`, 'POST', {});
    check('旧宿主（v2 工作区）：建任务退回 create({cwd}) + attachSession，工作区实体带 .path', () => {
      assert.equal(task.ok, true, JSON.stringify(task));
      assert.deepEqual(Object.keys(legacyState.sessionCalls[0]), ['cwd']);
      assert.equal(legacyState.sessionCalls[0].cwd, task.task.path);
      const entity = legacy.workspaceRegistry.get(task.workspaceId);
      assert.equal(entity.path, task.task.path);
      assert.equal(entity.defaultEnvironmentId, undefined);
      assert.equal(legacy.workspaceRegistry.environments, undefined);
      assert.equal(legacyState.attached.length, 1);
      assert.equal(legacyState.attached[0].workspaceId, task.workspaceId);
      assert.equal(legacyState.attached[0].sessionId, task.sessionId);
    });

    legacyState.sessionEvents.set(task.sessionId, [
      { type: 'turn/start', seq: 0, time: 10, data: { turn: 't1' } },
      { type: 'assistant/message', seq: 1, time: 11, data: {} },
      { type: 'turn/end', seq: 2, time: 12, data: { turn: 't1' } },
    ]);
    disposeSession(legacy, legacyState, task.sessionId);
    const legacyFormal = join(workspace, 'legacy-formal');
    await mkdir(legacyFormal, { recursive: true });
    const promoted = await call(legacy.routes, `${API}/promote`, 'POST', {
      id: task.task.id,
      name: 'legacy-project',
      parentDir: legacyFormal,
      carry: true,
      open: false,
      confirm: true,
    });
    const seeded = legacyState.agentCreates[legacyState.agentCreates.length - 1];
    check('旧宿主（v2 工作区）：转正仍走 agents.create({seed}) 旧路径，不碰 sessionData', () => {
      assert.equal(promoted.ok, true, JSON.stringify(promoted));
      assert.equal(promoted.historyCarried, true);
      assert.equal(legacyState.sessionDataCreates.length, 0);
      assert.equal(legacyState.legacySeededCreates, 0);
      assert.equal(seeded.sessionId, promoted.sessionId);
      assert.ok(Array.isArray(seeded.seed) && seeded.seed.length === 4);
      assert.equal(seeded.meta.cwd, promoted.to);
      assert.equal(seeded.meta.isSeeded, true);
      assert.equal(seeded.meta.parentSession, task.sessionId);
      assert.equal(seeded.inheritedEventCount, 3);
      assert.ok(
        legacyState.attached.some(
          (entry) => entry.workspaceId === promoted.workspaceId && entry.sessionId === seeded.sessionId,
        ),
        '复刻出的会话要挂进新工作区',
      );
    });
  }

  /* HTTP 路由鉴权：0.3/0.4 WebServer 传入 peer（仅放行 owner），0.2.x 走 connection.admit */
  {
    const invokeRaw = async (routeMap, path, headers, peer) => {
      const route = routeMap.get(path);
      assert.ok(route !== undefined, `route ${path} 未注册`);
      const res = makeResponse();
      await route.handler(
        {
          method: 'GET',
          headers,
          async *[Symbol.asyncIterator]() {},
        },
        res,
        peer,
      );
      return res.state;
    };

    const peerHost = createStubContext(newState());
    plugin.apply(peerHost.ctx, {
      rootDir,
      dataDir: join(workspace, 'peer-auth-data'),
      autoCleanDays: 0,
    });
    const ownerOk = await invokeRaw(
      peerHost.routes,
      `${API}/state`,
      { host: '10.0.0.5:3000' },
      { principal: { kind: 'owner' }, signal: new AbortController().signal },
    );
    const guestDenied = await invokeRaw(
      peerHost.routes,
      `${API}/state`,
      { host: '127.0.0.1:43120' },
      { principal: { kind: 'guest' }, signal: new AbortController().signal },
    );
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedDenied = await invokeRaw(
      peerHost.routes,
      `${API}/state`,
      { host: '127.0.0.1:43120' },
      { principal: { kind: 'owner' }, signal: abortedController.signal },
    );
    const missingHostDenied = await invokeRaw(peerHost.routes, `${API}/state`, {}, undefined);
    check('0.3/0.4 HTTP 路由：WebServer 已准入的 owner 放行，非 owner / 已销毁 Peer / 缺 Host 拒绝', () => {
      assert.equal(ownerOk.status, 200, `已准入 owner 不应被自建 Host 白名单误拒：${ownerOk.body}`);
      assert.equal(guestDenied.status, 403, `非 owner Peer 必须拒绝：${guestDenied.body}`);
      assert.equal(abortedDenied.status, 401, `已销毁 Peer 必须拒绝：${abortedDenied.body}`);
      assert.equal(missingHostDenied.status, 403, `缺 Host 请求必须拒绝：${missingHostDenied.body}`);
    });

    const admitHost = createStubContext(
      newState({
        connection: {
          trustedHosts: ['example.com'],
          admit(req) {
            const token = req.headers['x-test-auth'];
            if (token === 'owner') {
              return { peer: { principal: { kind: 'owner' }, signal: new AbortController().signal } };
            }
            if (token === 'guest') {
              return { peer: { principal: { kind: 'guest' }, signal: new AbortController().signal } };
            }
            if (token === 'untrusted') return { rejection: 403 };
            return { rejection: 401 };
          },
        },
      }),
    );
    plugin.apply(admitHost.ctx, {
      rootDir,
      dataDir: join(workspace, 'admit-auth-data'),
      autoCleanDays: 0,
    });
    const unauth = await invokeRaw(admitHost.routes, `${API}/state`, { host: 'example.com' }, undefined);
    const untrusted = await invokeRaw(
      admitHost.routes,
      `${API}/state`,
      { host: 'evil.example', 'x-test-auth': 'untrusted' },
      undefined,
    );
    const nonOwner = await invokeRaw(
      admitHost.routes,
      `${API}/state`,
      { host: '127.0.0.1:3080', 'x-test-auth': 'guest' },
      undefined,
    );
    const admittedOwner = await invokeRaw(
      admitHost.routes,
      `${API}/state`,
      { host: 'example.com:8443', 'x-test-auth': 'owner' },
      undefined,
    );
    const unauthWrongMethod = await invokeRaw(
      admitHost.routes,
      `${API}/create`,
      { host: 'example.com' },
      undefined,
    );
    const bootingCarrier = createStubContext(newState({ webServerHost: '127.0.0.1' }));
    plugin.apply(bootingCarrier.ctx, {
      rootDir,
      dataDir: join(workspace, 'booting-auth-data'),
      autoCleanDays: 0,
    });
    const bootingUnavailable = await invokeRaw(
      bootingCarrier.routes,
      `${API}/state`,
      { host: '127.0.0.1:3080' },
      undefined,
    );
    check('0.2.x HTTP 路由：未传入 peer 时调 connection.admit 校验凭据并要求 owner（鉴权未就绪时 503 拒绝）', () => {
      assert.equal(unauth.status, 401, `未携带凭据应返回 401：${unauth.body}`);
      assert.equal(unauthWrongMethod.status, 401, `未授权请求不应先暴露 405 方法检查：${unauthWrongMethod.body}`);
      assert.equal(untrusted.status, 403, `不可信来源应返回 403：${untrusted.body}`);
      assert.equal(nonOwner.status, 403, `非 owner 凭据应返回 403：${nonOwner.body}`);
      assert.equal(admittedOwner.status, 200, `connection.admit 放行的 owner 应返回 200：${admittedOwner.body}`);
      assert.equal(
        bootingUnavailable.status,
        503,
        `真实 WebServer 载体上 connection 尚未就绪时必须 fail-closed 返回 503：${bootingUnavailable.body}`,
      );
    });
  }

  console.log(`\n✅ 全部 ${passed} 项通过`);
} finally {
  await rm(workspace, { recursive: true, force: true }).catch(() => {});
}
