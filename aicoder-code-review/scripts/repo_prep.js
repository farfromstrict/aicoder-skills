#!/usr/bin/env node
'use strict';

// 审查准备：验证 base/target 候选 ref + 变更统计 + diff 落盘（整份或分块），输出清单 JSON 到 stdout。
// 用法: node repo_prep.js "<base候选,逗号分隔|WORKTREE>" [target候选] [特殊要求] [分组JSON] [复用outDir]
// base 传 WORKTREE 表示审查工作区（相对 HEAD，含未提交修改与未跟踪文件）；否则为 ref 对比。
// 两阶段（大变更）：第1次调用输出 needsGrouping + outDir；LLM 预分组后第2次调用传 groupsArg(JSON 数组，每项是一组的 chunk 文件名) + outDir，脚本按组拼 prompt 落盘并输出 agentPromptFiles。
// 单块/单变更：第1次调用即输出 agentPrompts，无需第2次。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [, , baseArg, targetArg, focusArg, groupsArg, outDirArg] = process.argv;

// 第2阶段：传入 outDir + groupsArg 时，只需按已有 diff 拼 prompt，不重复生成 diff。
// 但仍需 files/chunks 信息——从落盘的 manifest.json 读取。
const RESUME_DIR = outDirArg ? path.resolve(outDirArg) : null;
const THRESHOLD = 1500;
const MAX_BLOCK_LINES = 1800;
const outRoot = RESUME_DIR || path.join(os.tmpdir(), `review-prep-${process.pid}-${Date.now()}`);
const diffDir = path.join(outRoot, 'diffs');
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

// 4. 按场景输出：
// 小变更（单块）：直接拼好 agentPrompts（1 项），主会话零额外轮派发。
// 大变更（多块）：输出 needsGrouping + template + chunks/files，由主会话按契约链分组后自行拼 prompt 派发。
const projectRoot = process.cwd();
const skillRoot = path.resolve(__dirname, '..');
const template = fs.readFileSync(path.join(skillRoot, 'assets', 'subagent-prompt.md'), 'utf8');
const focusText = (focusArg || '').trim() || '（无特殊要求，按默认审查范围与关注点执行）';

const output = {
  base, baseRef, target, targetRef, normalized, commits, changedLines, log, files, chunks,
  outDir: diffDir, workDir: outRoot,
};
if (chunks.length === 1) {
  const c = chunks[0];
  const sourceLines = c.files.map((p) => `- ${path.join(projectRoot, p)}`).join('\n') || '（无）';
  output.agentPrompts = [template
    .replace('{{CHUNKS}}', `- ${path.join(diffDir, c.path)}`)
    .replace('{{SOURCES}}', sourceLines)
    .replace('{{FOCUS}}', focusText)];
} else {
  output.needsGrouping = true;
  output.focusText = focusText;
  output.diffDir = diffDir;
  output.projectRoot = projectRoot;
}

// 清单落盘 + 紧凑 stdout：清单以落盘文件为唯一权威来源，避免 Bash stdout 回显截断导致重复 ls 确认。
const manifestPath = path.join(path.dirname(diffDir), 'manifest.json');
output.manifestPath = manifestPath;
fs.writeFileSync(manifestPath, JSON.stringify(output, null, 2));
// 紧凑输出（单行）：美化缩进会让 Bash 把多行 JSON 逐行回显、prompt 内 \n 转义被误判为真实多行。
process.stdout.write(JSON.stringify(output) + '\n');
