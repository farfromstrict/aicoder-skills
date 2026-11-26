#!/usr/bin/env node
'use strict';

// 审查准备：验证 base/target 候选 ref + 变更统计 + diff 落盘（整份或分块），输出清单 JSON 到 stdout。
// 用法: node repo_prep.js "<base候选,逗号分隔>" "<target候选,逗号分隔|HEAD>" "<唯一输出目录>" [变更行阈值=1500]
// 候选由 LLM 按置信度排序给出；脚本只做验证与版本号展开，不做中文语义分词。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [, , baseArg, targetArg, outArg, thresholdArg] = process.argv;

if (baseArg === '--help' || baseArg === '-h') {
  process.stdout.write([
    '用法: node repo_prep.js "<base候选>" "<target候选|HEAD>" "<输出目录>" [阈值=1500]',
    '',
    '参数:',
    '  base候选   : 逗号分隔的 ref 列表，按置信度排序，如 "cr_base" 或 "cb_base,cr_base"',
    '  target候选 : 逗号分隔的 ref 列表，单个 ref 时传 HEAD；如 "2.3.7" 或 "HEAD"',
    '  输出目录   : 唯一目录，如 /tmp/review-<时间戳>',
    '  阈值       : 可选，默认 1500 行；超过则按模块分块落盘',
    '',
    '说明: 脚本逐个验证候选（取第一个有效），含版本号时自动展开 tag/branch（v2.3.7 → release/v2.3.7）。',
    '      不做中文语义分词，语义判断由调用方完成。',
  ].join('\n') + '\n');
  process.exit(0);
}

// 参数个数防御：第 2 个参数像是输出目录时，提示缺 target
if (targetArg && !outArg && /[/\\]|\/tmp|review-/.test(targetArg)) {
  process.stdout.write(`错误：参数数量不对。检测到第 2 个参数 "${targetArg}" 像输出目录，但缺 target 候选。\n正确用法: node repo_prep.js "<base候选>" "<target候选|HEAD>" "<输出目录>"。可用 --help 查看说明。\n`);
  process.exit(1);
}

// 输出目录缺省：未指定时使用系统临时目录下的唯一路径
const outDir = outArg || path.join(os.tmpdir(), `review-prep-${process.pid}`);
const THRESHOLD = Number.parseInt(thresholdArg || '1500', 10);
const MAX_BLOCK_LINES = 1800;
const diffDir = path.join(path.resolve(outDir), 'diffs');
fs.mkdirSync(diffDir, { recursive: true });

function git(args, quiet) {
  return execFileSync('git', args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: quiet ? ['ignore', 'pipe', 'ignore'] : undefined,
  }).trim();
}
function gitTry(args) {
  try { return git(args); } catch (_) { return ''; }
}
function commitOf(ref) {
  try { return git(['rev-parse', '--verify', `${ref}^{commit}`], true); }
  catch (_) { return null; }
}
function countLines(content) {
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
}

// 候选解析：逐个验证；含版本号时做 tag/branch 模糊展开后再验证；取第一个有效 commit
function resolveRef(arg, label) {
  const candidates = (arg || '').split(',').map((s) => s.trim()).filter(Boolean);
  const tried = [];
  for (const c of candidates) {
    let commit = commitOf(c);
    tried.push(c);
    if (commit) return { commit, ref: c, tried };

    // 版本号模糊展开：v2.3.7 / 2.3.7 → release/v2.3.7 等
    const ver = c.match(/v?\d+\.\d+(?:\.\d+)?/);
    if (ver) {
      const v = ver[0];
      const tags = gitTry(['tag', '-l', `*${v}*`]).split('\n').filter(Boolean);
      const branches = gitTry(['branch', '-a']).split('\n')
        .filter((line) => line.includes(v))
        .map((line) => line.replace(/^[*\s]+/, '').replace(/^remotes\/[^/]+\//, ''))
        .filter(Boolean);
      for (const ref of [...tags, ...branches]) {
        if (tried.includes(ref)) continue;
        tried.push(ref);
        commit = commitOf(ref);
        if (commit) return { commit, ref, tried };
      }
    }
  }
  process.stdout.write(`错误：${label} 候选均无效（已尝试：${tried.join(', ') || '无'}）。请传入 tag/branch/SHA 或版本号。\n`);
  process.exit(1);
}

// 1. 解析 base 与 target（target 缺省 HEAD）
const baseRes = resolveRef(baseArg, '基线');
const targetRes = resolveRef(targetArg && targetArg.trim() ? targetArg : 'HEAD', '目标');
const base = baseRes.commit;
const target = targetRes.commit;
const baseRef = baseRes.ref;
const targetRef = targetRes.ref;
const range = `${base}...${target}`;
const commits = Number(gitTry(['rev-list', '--count', `${base}..${target}`])) || 0;
const log = gitTry(['log', '--format=%h %s', `${base}..${target}`])
  .split('\n').filter(Boolean).slice(0, 10);

function diffToFile(name, paths) {
  const content = execFileSync('git', ['diff', range, '--', ...paths],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  fs.writeFileSync(path.join(diffDir, name), content);
  return content;
}

// 2. 变更清单：name-status + numstat
const statusMap = new Map();
gitTry(['diff', '--name-status', range]).split('\n').filter(Boolean).forEach((line) => {
  const [st, ...rest] = line.split('\t');
  statusMap.set(rest.join('\t'), st);
});

const files = [];
let changedLines = 0;
gitTry(['diff', '--numstat', range]).split('\n').filter(Boolean).forEach((line) => {
  const [a, d, ...rest] = line.split('\t');
  const filePath = rest.join('\t');
  const added = a === '-' ? 0 : Number.parseInt(a, 10);
  const deleted = d === '-' ? 0 : Number.parseInt(d, 10);
  changedLines += added + deleted;
  files.push({ path: filePath, status: statusMap.get(filePath) || '?', added, deleted });
});

// 3. 落盘：≤阈值整份，>阈值按模块分块；超时长块按文件二次切分
const chunks = [];
const chunkOf = new Map();
function addChunk(name, content, paths) {
  chunks.push({ path: name, lines: countLines(content), files: paths });
}

if (changedLines <= THRESHOLD) {
  const content = diffToFile('all.diff', []);
  addChunk('all.diff', content, files.map((f) => f.path));
  files.forEach((f) => chunkOf.set(f.path, 'all.diff'));
} else {
  const byMod = new Map();
  files.forEach((f) => {
    const mod = f.path.split('/')[0];
    if (!byMod.has(mod)) byMod.set(mod, []);
    byMod.get(mod).push(f.path);
  });
  for (const [mod, paths] of byMod) {
    const name = `${mod}.diff`;
    const content = diffToFile(name, [mod]);
    if (countLines(content) <= MAX_BLOCK_LINES) {
      addChunk(name, content, paths);
      paths.forEach((p) => chunkOf.set(p, name));
    } else {
      paths.forEach((p, i) => {
        const subName = `${mod}__${i + 1}.diff`;
        const subContent = diffToFile(subName, [p]);
        addChunk(subName, subContent, [p]);
        chunkOf.set(p, subName);
      });
    }
  }
}

files.forEach((f) => { f.chunk = chunkOf.get(f.path) || ''; });
process.stdout.write(JSON.stringify({
  base, baseRef, target, targetRef, commits, changedLines, log, files, chunks, outDir: diffDir,
}, null, 2) + '\n');
