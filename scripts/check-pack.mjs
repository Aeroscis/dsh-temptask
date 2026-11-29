/**
 * dsh-temptask — 发布形态自检（`npm run check:pack`，也挂在 `prepack` 上）。
 *
 * 为什么需要它：`npm pack` 只按 package.json 的 `files` 白名单取文件——
 * 少写一条，装到你插件的人就会遇到"包能装上但运行时报模块找不到"，
 * 而这类错误在源码目录里跑 `npm run check` 是**发现不了**的（源码目录里什么都在）。
 *
 * 所以这里做两件事，都不依赖网络、也不启动子进程（沙箱里管道 stdio 会失败）：
 *   1. 运行时入口与 `files` 覆盖：入口文件存在、且被 `files` 覆盖；
 *   2. 你要发布出去的东西必须真的在清单里（含 `src/` 与 `scripts/`，否则别人无法复核/重建）。
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${label}`);
}

/** 某个相对路径是否被 `files` 里的某一条覆盖（条目可以是文件、目录或带 `*` 的通配）。 */
function covered(relPath) {
  const entries = Array.isArray(pkg.files) ? pkg.files : [];
  return entries.some((entry) => {
    const clean = String(entry).replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (!clean.includes('*')) return relPath === clean || relPath.startsWith(`${clean}/`);
    // 通配按 files 的语义处理：`*` 不跨目录分隔符，例如 locale/*.json 覆盖 locale/en.json
    const pattern = new RegExp(`^${clean.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '[^/]*')}$`, 'u');
    return pattern.test(relPath);
  });
}

check('package.json 声明了 files 白名单', () => {
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'files 必须存在且非空');
});

check('运行时入口存在，且都被 files 覆盖', () => {
  const entries = [
    pkg.main, // lib/index.js
    pkg.exports?.['./client'], // client/client.js
    pkg.dsh?.bundle?.patch, // cordis.patch.yml
    pkg.exports?.['./cordis.patch.yml'],
  ].filter((value) => typeof value === 'string');

  assert.ok(entries.length >= 3, `入口声明不完整：${JSON.stringify(pkg.exports)}`);
  for (const entry of entries) {
    const rel = entry.replace(/^\.\//u, '');
    assert.ok(existsSync(join(root, rel)), `入口文件不存在：${rel}`);
    assert.ok(covered(rel), `入口未被 files 覆盖，装包后会缺失：${rel}`);
  }
});

check('lib/ 下每个编译产物都在 files 覆盖范围内', () => {
  const dir = join(root, 'lib');
  assert.ok(existsSync(dir), 'lib/ 不存在，请先 npm run build');
  const files = readdirSync(dir).filter((name) => name.endsWith('.js'));
  assert.ok(files.length > 0, 'lib/ 里没有编译产物');
  for (const name of files) {
    assert.ok(covered(`lib/${name}`), `lib/${name} 未被 files 覆盖`);
  }
});

check('发布物包含源码与构建脚本（别人要能复核、能重建）', () => {
  for (const required of ['src', 'scripts', 'tsconfig.json', 'tsconfig.client.json']) {
    assert.ok(
      (Array.isArray(pkg.files) ? pkg.files : []).includes(required),
      `files 缺少 ${required}：装包者将看不到${required === 'src' ? '源码' : '构建脚本'}，也无法复核`,
    );
    assert.ok(existsSync(join(root, required)), `${required} 在磁盘上不存在`);
  }
});

check('市场展示元数据齐备：locale 标题/描述 + 图标', () => {
  // Plugin Manager 与市场读的是 locale 里的 meta.title / meta.description 与 ./icon 导出；
  // 缺一个就退回 package.json 的 name/description 与默认图案，列表里认不出这是什么。
  // 0.7.2 及以前这三项都没有，插件行一直是默认图案——这条检查就是为了不再静默漏掉。
  const text = (rel) => {
    assert.ok(existsSync(join(root, rel)), `缺少 ${rel}`);
    assert.ok(covered(rel), `${rel} 未被 files 覆盖，装包后会缺失`);
    return readFileSync(join(root, rel), 'utf8');
  };

  assert.equal(pkg.exports?.['./icon'], './icon.svg', 'exports 缺少 "./icon"');
  assert.ok(pkg.exports?.['./locale/*.json'] !== undefined, 'exports 缺少 "./locale/*.json"');

  for (const lang of ['en', 'zh']) {
    const source = text(`locale/${lang}.json`);
    let meta;
    try {
      meta = JSON.parse(source).meta;
    } catch (error) {
      assert.fail(`locale/${lang}.json 不是合法 JSON：${error.message}`);
    }
    assert.ok(typeof meta?.title === 'string' && meta.title.trim() !== '', `locale/${lang}.json 缺少 meta.title`);
    assert.ok(
      typeof meta?.description === 'string' && meta.description.trim().length >= 40,
      `locale/${lang}.json 的 meta.description 太短，说明不了能力与用法`,
    );
    // 声明了 detail 就必须真的存在，否则详情区会显示错误与「重试」，而不是退回 README。
    if (meta.detail !== undefined) text(meta.detail);
  }

  const icon = text('icon.svg');
  const iconBytes = Buffer.byteLength(icon, 'utf8');
  assert.ok(iconBytes <= 256 * 1024, `icon.svg 超过 256 KiB（${iconBytes} 字节）`);
  assert.ok(icon.includes('<svg'), 'icon.svg 不是 SVG');
  assert.ok(!/<text|<image|foreignObject|<style|<script/u.test(icon), 'icon.svg 里不许有文字、外链图片、样式或脚本');
});

check('插件清单（dsh 字段）完整：bundle patch + client platform', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.equal(
    pkg.dsh?.client?.inject,
    undefined,
    '行内图标是自绘的，不再需要把宿主图标包排在本包之前；' +
      'inject 只影响「先加载哪个 client 包」，留一个用不到的条目会在宿主改名/移除该包时拖垮加载',
  );
});

check('cordis.patch.yml 真的插入本插件行', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');
  assert.ok(patch.includes('insert:'), 'patch 里没有 insert 段');
  assert.ok(patch.includes(`name: '${pkg.name}'`) || patch.includes(`name: "${pkg.name}"`), patch);
});

check('已提交的 client/client.js 是用当前 package.json 的版本构建的', () => {
  const rel = 'client/client.js';
  const bundle = readFileSync(join(root, rel), 'utf8');
  assert.ok(
    !bundle.includes('__DSH_PLUGIN_VERSION__'),
    `${rel} 里还留着版本占位符：npm run build:client 没有跑过，或跑失败了`,
  );
  const match = /CLIENT_VERSION\s*=\s*['"]([^'"]+)['"]/u.exec(bundle);
  assert.ok(match !== null, `${rel} 里找不到 CLIENT_VERSION，构建契约已变化`);
  assert.equal(
    match[1],
    pkg.version,
    `${rel} 里的 CLIENT_VERSION 是 ${match[1]}，package.json 是 ${pkg.version}——` +
      '这正是 0.4.0「两半版本不一致」告警的成因：发布前先 npm run build:client 并提交产物',
  );
});

console.log(`\n✅ 发布形态自检 ${passed} 项通过`);
