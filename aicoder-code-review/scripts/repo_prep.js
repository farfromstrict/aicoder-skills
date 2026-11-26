#!/usr/bin/env node
'use strict';

// 审查准备：验证 base/target 候选 ref + 变更统计 + diff 落盘（整份或分块），输出清单 JSON 到 stdout。
// 用法: node repo_prep.js "<base候选,逗号分隔|WORKTREE>" [target候选,逗号分隔]
// base 传 WORKTREE 表示审查工作区（相对 HEAD，含未提交修改与未跟踪文件）；否则为 ref 对比。
// 固定参数：base 必填，target 可省略（默认 HEAD）；候选由 LLM 按置信度排序、逗号分隔给出；脚本只做验证与版本号展开，不做中文语义分词。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [, , baseArg, targetArg] = process.argv;
const THRESHOLD = 1500;
const MAX_BLOCK_LINES = 1800;
const diffDir = path.join(os.tmpdir(), `review-prep-${process.pid}-${Date.now()}`, 'diffs');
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

// 1. 模式判定：WORKTREE（工作区）或 REF（ref 对比）
const worktree = (baseArg || '').trim().toUpperCase() === 'WORKTREE';
let base, target, baseRef, targetRef, range, commits = 0, log = [];
let normalized = false;
const files = [];
let changedLines = 0;

// contentOf(paths)：取指定路径的 diff 文本。WORKTREE 用 git diff HEAD + --no-index（未跟踪文件）。
function untrackedFiles() {
  return gitTry(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
}
function contentOf(paths) {
  if (!worktree) {
    return execFileSync('git', ['diff', range, '--', ...paths],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  }
  // 工作区：已跟踪修改（相对 HEAD）
  let out = execFileSync('git', ['diff', 'HEAD', '--', ...paths],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // 未跟踪文件：--no-index /dev/null <file>，生成「新增文件」diff（零副作用）
  const untracked = untrackedFiles().filter((f) => !paths.length || paths.includes(f));
  for (const f of untracked) {
    try {
      out += execFileSync('git', ['diff', '--no-index', '--', '/dev/null', f],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (e) { /* --no-index 有差异时退出码 1，stdout 仍有效 */ out += (e.stdout || ''); }
  }
  return out;
}

if (worktree) {
  base = target = 'WORKTREE';
  baseRef = targetRef = 'WORKTREE';
  // 已跟踪修改：name-status + numstat（相对 HEAD）
  const statusMap = new Map();
  gitTry(['diff', '--name-status', 'HEAD']).split('\n').filter(Boolean).forEach((line) => {
    const [st, ...rest] = line.split('\t');
    statusMap.set(rest.join('\t'), st);
  });
  gitTry(['diff', '--numstat', 'HEAD']).split('\n').filter(Boolean).forEach((line) => {
    const [a, d, ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    const added = a === '-' ? 0 : Number.parseInt(a, 10);
    const deleted = d === '-' ? 0 : Number.parseInt(d, 10);
    changedLines += added + deleted;
    files.push({ path: filePath, status: statusMap.get(filePath) || '?', added, deleted });
  });
  // 未跟踪文件：整文件算新增行
  for (const f of untrackedFiles()) {
    const text = fs.readFileSync(f, 'utf8');
    const added = countLines(text);
    changedLines += added;
    files.push({ path: f, status: 'A', added, deleted: 0 });
  }
} else {
  // REF 模式：解析候选 + committer date 规范化
  const baseRes0 = resolveRef(baseArg, '基线');
  const targetRes0 = resolveRef(targetArg && targetArg.trim() ? targetArg : 'HEAD', '目标');
  function committerTime(commit) {
    const n = Number(gitTry(['log', '-1', '--format=%ct', commit]));
    return Number.isFinite(n) ? n : 0;
  }
  let baseRes = baseRes0;
  let targetRes = targetRes0;
  if (committerTime(baseRes0.commit) > committerTime(targetRes0.commit)) {
    [baseRes, targetRes] = [targetRes0, baseRes0];
    normalized = true;
  }
  base = baseRes.commit;
  target = targetRes.commit;
  baseRef = baseRes.ref;
  targetRef = targetRes.ref;
  range = `${base}...${target}`;
  commits = Number(gitTry(['rev-list', '--count', `${base}..${target}`])) || 0;
  log = gitTry(['log', '--format=%h %s', `${base}..${target}`])
    .split('\n').filter(Boolean).slice(0, 10);

  const statusMap = new Map();
  gitTry(['diff', '--name-status', range]).split('\n').filter(Boolean).forEach((line) => {
    const [st, ...rest] = line.split('\t');
    statusMap.set(rest.join('\t'), st);
  });
  gitTry(['diff', '--numstat', range]).split('\n').filter(Boolean).forEach((line) => {
    const [a, d, ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    const added = a === '-' ? 0 : Number.parseInt(a, 10);
    const deleted = d === '-' ? 0 : Number.parseInt(d, 10);
    changedLines += added + deleted;
    files.push({ path: filePath, status: statusMap.get(filePath) || '?', added, deleted });
  });
}

function diffToFile(name, paths) {
  const content = contentOf(paths);
  fs.writeFileSync(path.join(diffDir, name), content);
  return content;
}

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

// 4. 生成任务包 task.md（供子代理 Read 的唯一输入；主会话不碰正文）
const projectRoot = process.cwd();
const taskPath = path.join(path.dirname(diffDir), 'task.md');
const chunkLines = chunks.map((c) => `- ${path.join(diffDir, c.path)}`).join('\n');
const sourceLines = files.map((f) => `- ${path.join(projectRoot, f.path)}`).join('\n');
const task = [
  '# 审查任务',
  '',
  '## 回源',
  '- 变更 diff 分块：',
  chunkLines || '（无）',
  '- 回源文件列表（绝对路径）：',
  sourceLines || '（无）',
  '',
  '## 审查要求',
  '- 逐条回源文件验证，确认真实代码与行号后才报告，禁止凭 diff 印象',
  '- 分级：🔴 合入即事故无兜底 / 🟡 生产行为异常的逻辑错误 / 🟢 风格命名注释 / 💡 建议',
  '- 源码位置用 `行号:行号:路径` 代码块（例 `76:80:src/a.vue`，IDE 可点击跳转），修复方案用代码块',
  '- 结论：任一 🔴 → 必须修改；仅 🟡🟢💡 → 建议修改；架构分歧 → 需先讨论；无问题 → 通过',
  '',
  '## 返回格式（严格按下方模板，标题层级与编号逐字照抄）',
  '````markdown',
  '# 简介和说明',
  '<变更范围与整体评价>',
  '',
  '# 问题列表',
  '## 🔴 阻塞',
  '### 1. 问题名称',
  '```起始行:结束行:路径',
  '<逐字源码>',
  '```',
  '<影响说明>',
  '修复方案：',
  '```语言',
  '<修复代码>',
  '```',
  '## 🟡 严重',
  '无',
  '## 🟢 一般',
  '### 2. 问题名称',
  '## 💡 建议',
  '无',
  '',
  '# 结论汇总',
  '评审结论：<必须修改 / 建议修改 / 需先讨论 / 通过>',
  '问题汇总表：| 编号 | 级别 | 文件 | 问题 |',
  '````',
  '硬性规则：标题层级 # 分块 → ## 分级 → ### N. 问题名；编号全局连续；四个级别分节固定、无问题写「无」；源码用「行号:行号:路径」代码块；汇总表含「文件」列（取路径最后一段文件名）；禁止结论前置或 --- 分隔；报告须正文呈现。',
].join('\n') + '\n';
fs.writeFileSync(taskPath, task, 'utf8');

process.stdout.write(JSON.stringify({
  base, baseRef, target, targetRef, normalized, commits, changedLines, log, files, chunks, outDir: diffDir, taskFile: taskPath,
}, null, 2) + '\n');
