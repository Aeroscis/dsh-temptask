/**
 * dsh-temptask — `/temptask` 命令（host 侧）。
 *
 * `/temptask list | new | open <ID|目录名|标题> | clean [ID|目录名|标题] [--all] [--yes] | help`
 *
 * 定位：侧边栏已经是一棵树（任务节点 → 会话），所以命令是**补充入口**——
 * 用于脚本化、跨 profile 查看、以及不方便点鼠标的时候。
 *
 * 设计要点：
 *   - 参数解析支持引号包裹（例如 `/temptask open "2026-09-27"`）；
 *   - 破坏性操作（clean）必须显式带 `--yes` 才执行——这就是命令通道上的「二次确认」，
 *     第一次调用只打印将要删除的内容；
 *   - `/temptask new` / `/temptask open` 会登记 pendingOpen，前端轮询到后自动切到该会话
 *     （host 命令无法直接操作浏览器 UI）。
 */
import { messageOf } from './sessions.js';
/** 解析 `/temptask` 之后的参数，支持双引号/单引号包裹。 */
export function parseArgs(input) {
    const args = [];
    let current = '';
    let quote;
    let has = false;
    for (const char of input.trim()) {
        if (quote !== undefined) {
            if (char === quote)
                quote = undefined;
            else
                current += char;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            has = true;
            continue;
        }
        if (/\s/u.test(char)) {
            if (has || current.length > 0)
                args.push(current);
            current = '';
            has = false;
            continue;
        }
        current += char;
    }
    if (has || current.length > 0)
        args.push(current);
    return args;
}
/** 拼一个**展示用**的目标路径（只出现在命令回执里，不参与真正的路径运算）。 */
function joinPath(parent, name) {
    if (parent.endsWith('\\') || parent.endsWith('/'))
        return `${parent}${name}`;
    const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
    return `${parent}${separator}${name}`;
}
function formatTime(value) {
    if (value === undefined)
        return '—';
    const date = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return (`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`);
}
function statusLabel(task) {
    return task.status === 'active' ? '🟢 active' : '⚪ closed';
}
/** 一行的展示名：工作区标题（= 目录 basename，本插件不改写它）；工作区缺失时回落到目录名。 */
function labelOf(task) {
    return task.title !== undefined && task.title.length > 0 ? task.title : task.dirName;
}
function renderTask(task, index) {
    const lines = [
        `${index === undefined ? '•' : `${index + 1}.`} ${labelOf(task)}  [${statusLabel(task)}]`,
        `   ID：${task.id}`,
        `   目录：${task.path}`,
        `   节点：${task.workspacePresent ? (task.workspaceId ?? '—') : '已不存在（可在侧边栏重建）'}`,
        `   创建：${formatTime(task.createdAt)}　最后打开：${formatTime(task.lastOpenedAt)}`,
    ];
    if (task.sessionId !== undefined)
        lines.push(`   会话：${task.sessionId}`);
    return lines.join('\n');
}
function renderError(error) {
    return error.hint === undefined ? `❌ ${error.message}` : `❌ ${error.message}\n   ↳ ${error.hint}`;
}
/** 构造 `/temptask` 命令定义。 */
export function createTaskCommand(deps) {
    const { manager, ready } = deps;
    return {
        name: 'temptask',
        description: '临时任务：在 DSH 自己的目录里开一个隔离的临时工作区+会话（目录名=时间戳，不用起名）',
        input: { hint: '[list | new | open <ID|目录名|标题> | promote <任务> --dir <父目录> [--name <新名>] [--yes] | clean [ID|目录名|标题] [--all] [--yes] | help]' },
        async handler(invocation) {
            try {
                await ready;
                // 命令基于「刚读到的磁盘状态」作答：另一个 profile 新建的任务也能列出来。
                await manager.refresh();
                return await handle(invocation.rawInput);
            }
            catch (error) {
                return { kind: 'error', text: `❌ /temptask 执行失败：${messageOf(error)}` };
            }
        },
    };
    async function handle(rawInput) {
        const args = parseArgs(stripCommandName(rawInput));
        const sub = (args[0] ?? 'help').toLowerCase();
        const rest = args.slice(1);
        switch (sub) {
            case 'list':
            case 'ls':
                return { kind: 'success', text: listText() };
            case 'new':
            case 'create':
                return createText();
            case 'open':
                return openText(rest.join(' '));
            case 'promote':
            case 'upgrade':
                return promoteText(rest);
            case 'repair':
            case 'fix':
                return repairText(rest);
            case 'clean':
            case 'rm':
            case 'delete':
                return cleanText(rest);
            case 'help':
            case '--help':
            case '-h':
            default:
                return { kind: 'success', text: helpText() };
        }
    }
    /**
     * 修复（命令通道）：把某个已存在的工作区，与它那些「孤儿」临时会话接上。
     *
     * 为什么要它：早期转正只认任务记录里的最后一条会话，而本插件每次 `/temptask open` 都会新开
     * 一条会话——"最后一条是空会话"的任务就会转正成功但历史没带过去。旧日志还在磁盘上，这里补一次。
     * 自动挑候选：`cwd` 在任务根目录下、但目录已经不存在的会话，按创建时间从新到旧逐条复刻，
     * 跳过没有"已完成回合"的；显式给了来源会话 id 时只复刻那一条。
     */
    async function repairText(args) {
        const positional = args.filter((arg) => !arg.startsWith('-'));
        // 第一个位置参数是工作区路径；若给了第二个，就是显式指定的来源会话 id（有多个孤儿可选时用）。
        const explicitSession = positional.length > 1 ? positional.pop() : undefined;
        const target = positional.join(' ').trim();
        if (target.length === 0) {
            return {
                kind: 'error',
                text: '用法：/temptask repair <工作区绝对路径> [来源会话ID]\n' +
                    '  例：/temptask repair D:\\work\\my-project\n' +
                    '  作用：把该工作区与它的孤儿临时会话接上（只读旧日志，逐条复刻成带历史的新会话）。\n' +
                    '  有多个孤儿会话时会逐条复刻、跳过没有完整回合的；给了来源会话ID 时只复刻那一条。',
            };
        }
        const result = await manager.repair(target, explicitSession);
        if (!result.ok)
            return { kind: 'error', text: renderError(result) };
        if (!result.carried) {
            return {
                kind: 'success',
                text: `⚠️ 没带上历史：${result.reason ?? '未知原因'}\n` +
                    `   找到 ${result.candidates} 条孤儿会话，但都没有「已完成的一轮对话」可继承。`,
            };
        }
        const carried = result.sessionsCarried ?? [];
        if (carried.length <= 1) {
            return {
                kind: 'success',
                text: `🛠 已修复：${result.workspacePath}\n` +
                    `   历史来自 ${result.sourceSessionId ?? carried[0]?.sourceSessionId ?? '（未返回）'}` +
                    `${result.sourceTitle === undefined ? '' : `（标题：${result.sourceTitle}）`}\n` +
                    `   候选 ${result.candidates} 条（空的已跳过）\n` +
                    `   新会话：${result.sessionId ?? carried[0]?.sessionId ?? '（未返回）'}——打开它就能看到原来的对话；旧会话仍留在磁盘上。\n` +
                    `   工作区里原来那条空会话可以自己归档。` +
                    (result.reason === undefined ? '' : `\n   备注：${result.reason}`),
            };
        }
        return {
            kind: 'success',
            text: `🛠 已修复：${result.workspacePath}\n` +
                carried
                    .map((row) => `   历史来自 ${row.sourceSessionId}${row.sourceTitle === undefined ? '' : `（标题：${row.sourceTitle}）`} → 新会话 ${row.sessionId}`)
                    .join('\n') +
                `\n   候选 ${result.candidates} 条（空的已跳过；共复刻 ${carried.length} 条）\n` +
                `   旧会话仍留在磁盘上；工作区里原来那条空会话可以自己归档。` +
                (result.reason === undefined ? '' : `\n   备注：${result.reason}`),
        };
    }
    function listText() {
        const tasks = manager.listSorted();
        const root = manager.rootDir();
        const warnings = manager.getWarnings();
        const warn = warnings.length > 0 ? `\n\n⚠️ ${warnings.join('\n⚠️ ')}` : '';
        if (tasks.length === 0) {
            return `📋 暂无临时任务（根目录：${root}）\n\n用 /temptask new 创建第一个任务，或点侧边栏底部的「新建临时任务」。${warn}`;
        }
        const body = tasks.map((task, index) => renderTask(task, index)).join('\n\n');
        return (`📋 临时任务（${tasks.filter((task) => task.status === 'active').length} 个 active）\n\n${body}\n\n` +
            `共 ${tasks.length} 个　根目录：${root}\n` +
            `侧边栏里的「任务节点 → 会话」就是这些任务；清理：/temptask clean <ID|目录名|标题> --yes${warn}`);
    }
    async function createText() {
        const result = await manager.create();
        if (!result.ok)
            return { kind: 'error', text: renderError(result) };
        const task = result.task;
        return {
            kind: 'success',
            text: `✅ 已创建临时任务：${labelOf(task)}\n` +
                `   目录：${task.path}（会话 cwd，与其他任务隔离）\n` +
                `   节点：${result.workspaceCreated ? '新建' : '复用'} ${result.workspaceId}\n` +
                `   会话：${result.sessionId}\n` +
                `   已请求前端切到该会话；它也会出现在侧边栏的对应任务节点下。\n` +
                `   无需起名：会话标题由 DSH 根据第一条消息自动总结，节点名保持目录名不动。`,
        };
    }
    async function openText(query) {
        if (query.trim().length === 0) {
            return { kind: 'error', text: '用法：/temptask open <ID|目录名|标题>（可先用 /temptask list 查看）' };
        }
        const result = await manager.open(query.trim());
        if (!result.ok)
            return { kind: 'error', text: renderError(result) };
        const how = result.reused ? '复用已有会话' : '在该目录新建会话';
        return {
            kind: 'success',
            text: `📂 已打开任务：${labelOf(result.task)}（${how}）\n` +
                `   目录：${result.task.path}\n` +
                `   会话：${result.sessionId}`,
        };
    }
    /**
     * 转正（命令通道）。命令里没有对话框，所以三个决策全用开关表达：
     *   `--dir <父目录>`（必填）、`--name <新名>`（缺省用原目录名）、`--no-history`（不带对话）。
     * 与 clean 一样：不带 `--yes` 只打印「将要做什么」，带上才执行——这就是命令通道上的二次确认。
     */
    async function promoteText(args) {
        const confirmed = args.some((arg) => arg === '--yes' || arg === '-y');
        const carry = !args.some((arg) => arg === '--no-history' || arg === '--no-carry');
        const flagValue = (name) => {
            const index = args.indexOf(name);
            if (index >= 0)
                return args[index + 1];
            const inline = args.find((arg) => arg.startsWith(`${name}=`));
            return inline === undefined ? undefined : inline.slice(name.length + 1);
        };
        const parentDir = flagValue('--dir') ?? flagValue('--to') ?? '';
        const name = flagValue('--name') ?? '';
        // 位置参数 = 任务 ID / 目录名 / 标题片段（去掉所有开关与其取值）。
        const valueIndexes = new Set();
        for (const flag of ['--dir', '--to', '--name']) {
            const index = args.indexOf(flag);
            if (index >= 0) {
                valueIndexes.add(index);
                valueIndexes.add(index + 1);
            }
        }
        const query = args
            .filter((arg, index) => !valueIndexes.has(index) && !arg.startsWith('-'))
            .join(' ')
            .trim();
        if (query.length === 0 || parentDir.trim().length === 0) {
            return {
                kind: 'error',
                text: '用法：/temptask promote <ID|目录名|标题> --dir <目标父目录> [--name <新名>] [--no-history] [--yes]\n' +
                    '  不带 --yes 时只预览；--name 缺省时沿用原目录名（时间戳）。',
            };
        }
        const resolved = manager.resolve(query);
        if ('ok' in resolved)
            return { kind: 'error', text: renderError(resolved) };
        const view = manager.listSorted().find((row) => row.id === resolved.task.id);
        const label = view === undefined ? resolved.task.dirName : labelOf(view);
        const parent = parentDir.trim();
        const target = name.trim().length > 0 ? name.trim() : resolved.task.dirName;
        const destination = joinPath(parent, target);
        if (!confirmed) {
            return {
                kind: 'success',
                text: `⚠️ 转正预览（${label}）\n` +
                    `   目录：${resolved.task.path}\n` +
                    `     →   ${destination}\n` +
                    `   对话：${carry
                        ? '把所有有完成回合的对话逐条复刻到新工作区（空会话跳过；旧会话归档）'
                        : '不带过去（旧会话归档）'}\n\n` +
                    `确认请重新执行并加上 --yes：\n  /temptask promote "${query}" --dir "${parent}"${name.trim().length > 0 ? ` --name "${target}"` : ''}${carry ? '' : ' --no-history'} --yes`,
            };
        }
        const result = await manager.promote({
            id: resolved.task.id,
            query: '',
            name: target,
            parentDir: parentDir.trim(),
            carry,
            open: true,
        });
        if (!result.ok)
            return { kind: 'error', text: renderError(result) };
        const carried = result.sessionsCarried ?? [];
        const newSessionIds = carried.length > 0
            ? carried.map((row) => row.sessionId)
            : result.sessionId === undefined
                ? []
                : [result.sessionId];
        const history = result.historyCarried
            ? `已把 ${newSessionIds.length} 条对话复刻进新会话：${newSessionIds.join('、') || '（未返回 id）'}${result.historyReason === undefined ? '' : `（${result.historyReason}）`}`
            : `未带上旧对话${result.historyReason === undefined ? '' : `（${result.historyReason}）`}`;
        return {
            kind: 'success',
            text: `🎉 已转正：${labelOf(result.task)} → ${result.to}\n` +
                `   目录搬移：${result.moved === 'rename' ? '原地重命名' : '跨卷复制 + 删除'}\n` +
                `   新节点：${result.workspaceId}（标题 = 新目录名）\n` +
                `   ${history}\n` +
                `   旧会话：${manager.deleteSessionPolicy === 'archive'
                    ? `已归档 ${result.sessionsArchived} 条（日志仍在磁盘）`
                    : '按当前设置留在「未分组」'}${result.sessionsCanceled > 0 ? `；中止了 ${result.sessionsCanceled} 条会话的当轮` : ''}\n` +
                `   该任务已从临时任务清单移除，不会再被自动清理。`,
        };
    }
    /** 清理任务：每条都走同一条 dispose 路径，所以手动删除/自动清理不会再有行为差。 */
    async function cleanText(args) {
        const all = args.some((arg) => arg === '--all' || arg === '-a');
        const confirmed = args.some((arg) => arg === '--yes' || arg === '-y');
        const query = args.filter((arg) => !arg.startsWith('-')).join(' ').trim();
        if (!all && query.length === 0) {
            return {
                kind: 'error',
                text: '用法：/temptask clean <ID|目录名|标题> --yes　或　/temptask clean --all --yes（先不带 --yes 可预览）',
            };
        }
        let ids = [];
        if (all) {
            ids = manager.listSorted().map((task) => task.id);
        }
        else {
            const resolved = manager.resolve(query);
            if ('ok' in resolved)
                return { kind: 'error', text: renderError(resolved) };
            ids = [resolved.task.id];
        }
        if (ids.length === 0)
            return { kind: 'success', text: '📋 没有可清理的任务。' };
        if (!confirmed) {
            const byId = new Map(manager.listSorted().map((task) => [task.id, task]));
            const preview = ids
                .map((id) => byId.get(id))
                .filter((task) => task !== undefined)
                .map((task, index) => renderTask(task, index))
                .join('\n\n');
            return {
                kind: 'success',
                text: `⚠️ 将要删除以下 ${ids.length} 个任务（目录 + 侧边栏节点 + 记录，不可恢复）：\n\n${preview}\n\n` +
                    `确认请重新执行并加上 --yes：\n  /temptask clean ${all ? '--all' : `"${query}"`} --yes`,
            };
        }
        const result = await manager.clean({ ids });
        if (!result.ok)
            return { kind: 'error', text: renderError(result) };
        const failed = result.failed.length > 0
            ? `\n⚠️ 有 ${result.failed.length} 个删除失败：\n` +
                result.failed.map((item) => `   • ${item.id}：${item.message}`).join('\n')
            : '';
        const archivedNote = manager.deleteSessionPolicy === 'archive'
            ? `已归档 ${result.sessionsArchived} 条会话（从侧边栏隐藏；日志仍在磁盘，可在「全部对话（显示已归档）」里取消归档，DSH 0.1.7-rc.2 起）`
            : '会话按当前设置留在「未分组」（齿轮 → 设置里可改成归档）';
        return {
            kind: 'success',
            text: `🧹 已清理 ${result.removed.length} 个任务（只删除任务根目录下的对应子目录 + 侧边栏节点）。\n` +
                `   会话：${archivedNote}。${failed}`,
        };
    }
    function helpText() {
        return [
            '🗂 临时任务命令',
            '',
            '  /temptask list                       列出全部任务（ID / 目录 / 节点 / 状态 / 时间）',
            '  /temptask new                        新建任务并打开会话（目录名=时间戳，节点名就是它）',
            '  /temptask open <ID|目录名|标题>      打开任务；支持片段匹配，多个匹配会提示消歧',
            '  /temptask promote <任务> --dir <父目录> [--name <新名>] [--no-history] [--yes]',
            '                                       转正：目录搬到新位置 + 建正式工作区 + 把所有对话逐条复刻进新会话',
            '                                       不带 --yes 只预览；--name 缺省沿用原目录名（时间戳）',
            '  /temptask repair <工作区路径>        修复：把已存在的工作区与它的孤儿临时会话接上（逐条补回历史）',
            '  /temptask clean <ID|目录名|标题>     删除任务目录与节点（先预览，加 --yes 才执行）',
            '  /temptask clean --all --yes          删除全部任务',
            '  /temptask help                       显示本帮助',
            '',
            `任务根目录：${manager.rootDir()}`,
            `任务记录文件：${manager.dataFile}`,
            '',
            '日常使用不必敲命令：侧边栏底部有「新建临时任务」，任务会作为节点出现在侧边栏，',
            '像工作区一样展开就是它的会话；归档/重命名/搜索都用 DSH 自己的界面。',
            '提示：目录名是时间戳，/temptask list 里列出的片段直接粘即可；含空格时用引号，例如 /temptask open "2026-09-27"',
        ].join('\n');
    }
}
/** 命令的 rawInput 一般已是参数部分；万一带了命令名则剥掉。 */
function stripCommandName(rawInput) {
    const text = rawInput.replace(/^\s*\/?temptask\b/u, '').trim();
    return text.length > 0 ? text : rawInput.trim();
}
