import { messageOf } from './sessions.js';
import { ERROR_CODES } from './types.js';
/** 路由前缀。 */
export const API_PREFIX = '/dsh-temptask/api';
/** 请求体上限（这些接口的载荷都很小）。 */
const MAX_BODY_BYTES = 16 * 1024;
/* ─────────────────────────── HTTP 工具 ─────────────────────────── */
function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8',
    });
    res.end(body);
}
async function readJsonBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > MAX_BODY_BYTES)
            throw new Error('请求体过大');
        chunks.push(buffer);
    }
    if (size === 0)
        return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function asObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function asString(value) {
    return typeof value === 'string' ? value : '';
}
function asBoolean(value) {
    return value === true;
}
/** 判断 Host 是否是 loopback authority。 */
function isLoopbackAuthority(host) {
    const lower = host.toLowerCase();
    const name = lower.startsWith('[')
        ? lower.slice(0, lower.indexOf(']') + 1)
        : (lower.split(':')[0] ?? '');
    return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}
/** 请求是否可信（无宿主鉴权服务时的同源 + loopback/trustedHosts 兜底围栏）。 */
function isTrustedRequest(req, trustedHosts) {
    const host = req.headers.host;
    if (typeof host !== 'string' || host.length === 0)
        return false;
    const trusted = isLoopbackAuthority(host) ||
        trustedHosts.some((entry) => entry.toLowerCase() === host.toLowerCase());
    if (!trusted)
        return false;
    if (req.headers['sec-fetch-site'] === 'cross-site')
        return false;
    const origin = req.headers.origin;
    // 浏览器一定会带 Origin；缺失说明请求不是页面发出的（中间层代理会剥离它）。
    if (origin === undefined)
        return true;
    try {
        return new URL(origin).host === host;
    }
    catch {
        return false;
    }
}
function authorizePeer(peer) {
    if (peer.signal?.aborted === true)
        return 401;
    return peer.principal?.kind === 'owner' ? 200 : 403;
}
/**
 * 校验请求身份（仅允许宿主 owner）：
 *   1. 0.3+ WebServer 默认 auth='required'，已完成来源与凭据校验并传入 peer → 仅核对 owner；
 *   2. 0.2.x WebServer 不做前置鉴权（peer 为空） → 调 connection.admit 校验来源与凭据并核对 owner；
 *   3. 离线测试桩等无 connection 服务的环境 → 退回同源与 Host 白名单围栏。
 */
function authorizeRequest(req, peer, host) {
    if (peer !== undefined)
        return authorizePeer(peer);
    const admission = host.admit?.(req);
    if (admission !== undefined) {
        return 'rejection' in admission ? admission.rejection : authorizePeer(admission.peer);
    }
    return isTrustedRequest(req, host.trustedHosts()) ? 200 : 403;
}
/** 统一异常 → ApiError，保证接口永远返回 JSON。 */
function toApiError(error) {
    return { ok: false, code: ERROR_CODES.badRequest, message: messageOf(error) };
}
/* ─────────────────────────── 路由构造 ─────────────────────────── */
export function createRoutes(host) {
    const { manager } = host;
    /** 统一的处理器包装：方法检查 + 同源检查 + 启动等待 + JSON 响应。 */
    function route(path, method, impl) {
        return {
            path,
            async handle(req, res, peer) {
                try {
                    const authStatus = authorizeRequest(req, peer, host);
                    if (authStatus !== 200) {
                        sendJson(res, authStatus, {
                            ok: false,
                            code: ERROR_CODES.badRequest,
                            message: authStatus === 401
                                ? 'unauthorized：缺少有效的宿主会话凭据'
                                : authStatus === 503
                                    ? 'service unavailable：宿主鉴权服务暂不可用'
                                    : 'forbidden：仅允许宿主 owner 或可信同源访问',
                        });
                        return;
                    }
                    if ((req.method ?? 'GET').toUpperCase() !== method) {
                        res.setHeader('allow', method);
                        sendJson(res, 405, { ok: false, code: ERROR_CODES.badRequest, message: `本接口只接受 ${method}` });
                        return;
                    }
                    const body = method === 'POST' ? asObject(await readJsonBody(req)) : {};
                    await host.ready;
                    const result = await impl(body, req);
                    sendJson(res, 200, result);
                }
                catch (error) {
                    host.log('warn', `${path} 处理失败：${messageOf(error)}`);
                    sendJson(res, 200, toApiError(error));
                }
            },
        };
    }
    return [
        route(`${API_PREFIX}/state`, 'GET', async () => await manager.state()),
        // 新建：没有命名参数——目录名是时间戳，节点标题就是它（DSH 对工作区的默认行为）。
        route(`${API_PREFIX}/create`, 'POST', async () => await manager.create()),
        // 打开：接受任务 ID / 目录名 / 节点标题片段（与 /temptask open 同一套匹配）。
        route(`${API_PREFIX}/open`, 'POST', async (body) => {
            const query = asString(body.id).trim() || asString(body.query).trim();
            if (query.length === 0) {
                return { ok: false, code: ERROR_CODES.badRequest, message: '缺少任务 ID' };
            }
            return manager.open(query);
        }),
        route(`${API_PREFIX}/delete`, 'POST', async (body) => {
            const id = asString(body.id).trim();
            if (id.length === 0) {
                return { ok: false, code: ERROR_CODES.badRequest, message: '缺少任务 ID' };
            }
            if (!asBoolean(body.confirm)) {
                return {
                    ok: false,
                    code: ERROR_CODES.confirm,
                    message: '删除是不可恢复操作，需要二次确认',
                    hint: '客户端应弹出确认框后带 confirm: true 重试。',
                };
            }
            return manager.remove(id);
        }),
        route(`${API_PREFIX}/clean`, 'POST', async (body) => {
            if (!asBoolean(body.confirm)) {
                return {
                    ok: false,
                    code: ERROR_CODES.confirm,
                    message: '清理是不可恢复操作，需要二次确认',
                    hint: '客户端应弹出确认框后带 confirm: true 重试。',
                };
            }
            const ids = Array.isArray(body.ids)
                ? body.ids.filter((value) => typeof value === 'string')
                : undefined;
            const result = await manager.clean({ ids, all: asBoolean(body.all) });
            return result;
        }),
        // 转正：临时任务 → 正式工作区（搬目录 + 建正式节点 + 复刻对话）。
        // 破坏性在于「目录会被搬走」，所以同样要求显式 confirm；带历史与否由 carry 决定（默认 true）。
        route(`${API_PREFIX}/promote`, 'POST', async (body) => {
            if (!asBoolean(body.confirm)) {
                return {
                    ok: false,
                    code: ERROR_CODES.confirm,
                    message: '转正会把任务目录搬到新位置（不可自动撤销），需要二次确认',
                    hint: '客户端应弹出确认框后带 confirm: true 重试。',
                };
            }
            return manager.promote({
                id: asString(body.id).trim(),
                query: asString(body.query).trim(),
                name: asString(body.name),
                parentDir: asString(body.parentDir),
                // 默认带历史：不传就是 true（少一个字段就少一种误解）。
                carry: body.carry === undefined ? true : asBoolean(body.carry),
                open: body.open === undefined ? true : asBoolean(body.open),
            });
        }),
        route(`${API_PREFIX}/ack-open`, 'POST', async () => {
            manager.ackPendingOpen();
            return { ok: true };
        }),
        // 打开任务根目录（走官方 openWorkspacePath；无 GUI 宿主会返回 opened:false + 原因，
        // 客户端据此退回「复制根目录」）。
        // 注意 `ok: true` 这层信封不能省：客户端按 ApiResult 解析，缺了它会把"打开成功"当失败。
        route(`${API_PREFIX}/open-root`, 'POST', async () => ({ ok: true, ...(await host.openRoot()) })),
        /*
         * 转正候选：任务 + 会话标题/首条消息摘要（转正模态打开时取一次）。
         * 它**不在** `/state` 里：读摘要是逐条打开会话日志的活儿，放进 2.5 秒轮询的热路径不合适。
         */
        route(`${API_PREFIX}/candidates`, 'POST', async (body) => manager.candidates({ limit: typeof body.limit === 'number' ? body.limit : undefined })),
        /*
         * 修复：把某个**已存在**的工作区与它的孤儿临时会话接上（只读旧日志，复刻成新会话）。
         * 用于补回"早期转正只认最后一条会话、而那条恰好是空会话"而没带过去的历史。
         */
        route(`${API_PREFIX}/repair`, 'POST', async (body) => manager.repair(asString(body.path))),
        route(`${API_PREFIX}/config`, 'POST', async (body) => host.writeLocalConfig({
            ...(typeof body.rootDir === 'string' ? { rootDir: body.rootDir } : {}),
            ...(typeof body.autoCleanDays === 'number' || typeof body.autoCleanDays === 'string'
                ? { autoCleanDays: Number(body.autoCleanDays) }
                : {}),
            ...(body.onDeleteSessions === 'archive' || body.onDeleteSessions === 'keep'
                ? { onDeleteSessions: body.onDeleteSessions }
                : {}),
        })),
    ];
}
