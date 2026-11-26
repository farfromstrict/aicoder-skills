#!/usr/bin/env node
'use strict';

// 审查准备：锁定基线 + 变更统计 + diff 落盘（按阈值整份或分块），输出清单 JSON 到 stdout。
// 用法: node repo_prep.js <版本模式> <唯一输出目录> [变更行阈值=1500]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [, , rawVer, outArg, thresholdArg] = process.argv;

// 版本模式容错：从任意参数文本中提取版本号（兼容 "对比 v2.3.7 的修改" / "v2.3.7" / "2.3.7"）
const verMatch = (rawVer || '').match(/v?\d+\.\d+(?:\.\d+)?/);
const ver = verMatch ? verMatch[0] : '';
if (!ver) {
  process.stdout.write('错误：未能从参数中提取版本号。请传入形如 "2.3.7" 或 "对比 v2.3.7 的修改" 的文本。\n');
  process.exit(1);
}

// 输出目录缺省：未指定时使用系统临时目录下的唯一路径
const outDir = outArg || path.join(os.tmpdir(), `review-prep-${process.pid}`);

const THRESHOLD = Number.parseInt(thresholdArg || '1500', 10);
const MAX_BLOCK_LINES = 1800;
const diffDir = path.join(path.resolve(outDir), 'diffs');
fs.mkdirSync(diffDir, { recursive: true });

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}
function gitTry(args) {
  try { return git(args); } catch (_) { return ''; }
}
function diffToFile(name, paths) {
  const content = execFileSync('git', ['diff', range, '--', ...paths],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  fs.writeFileSync(path.join(diffDir, name), content);
  return content;
}
function countLines(content) {
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
}

// 1. 候选展开：固定字符串匹配（不用正则，避免版本号中的 . 被当通配）
const tags = gitTry(['tag', '-l', `*${ver}*`]).split('\n').filter(Boolean);
const branches = gitTry(['branch', '-a']).split('\n')
  .filter((line) => line.includes(ver))
  .map((line) => line.replace(/^[*\s]+/, '').replace(/^remotes\/[^/]+\//, ''))
  .filter(Boolean);
const candidates = [...new Set([...tags, ...branches])];

// 2. 基线锁定：逐个验证，取第一个有效 commit
let base = null;
let baseRef = null;
for (const ref of candidates) {
  try {
    base = git(['rev-parse', '--verify', `${ref}^{commit}`]);
    baseRef = ref;
    break;
  } catch (_) { /* 下一个候选 */ }
}
if (!base) {
  process.stdout.write(`错误：未找到与 "${ver}" 匹配的有效基线 ref（已尝试候选：${candidates.join(', ') || '无'}）。版本模式应形如 "2.3.7"。\n`);
  process.exit(1);
}

const range = `${base}...HEAD`;
const commits = Number(gitTry(['rev-list', '--count', `${base}..HEAD`])) || 0;
const log = gitTry(['log', '--format=%h %s', `${base}..HEAD`])
  .split('\n').filter(Boolean).slice(0, 10);

// 3. 变更清单：name-status + numstat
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

// 4. 落盘：≤阈值整份，>阈值按模块分块；超时长块按文件二次切分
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
  base, baseRef, commits, changedLines, log, files, chunks, outDir: diffDir,
}, null, 2) + '\n');
