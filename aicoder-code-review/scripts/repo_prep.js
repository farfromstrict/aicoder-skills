#!/usr/bin/env node
'use strict';

// 审查准备：验证 base/target 候选 ref + 变更统计 + diff 落盘（整份或分块），输出极简清单到 stdout。
// 用法: node repo_prep.js "<base候选,逗号分隔|WORKTREE>" [target候选] [--focus "特殊要求"]
// base 传 WORKTREE 表示审查工作区（相对 HEAD，含未提交修改与未跟踪文件）；否则为 ref 对比。
// target 省略默认 HEAD；--focus 可独立出现（有 focus 无 target 时自动用 HEAD）。
// stdout 极简：单块给 divide:false + agentPrompt（完整 prompt 内容，直接传 Agent）；多块给 divide:true + chunkMap（块名→源文件名，供 LLM 预分组）。
// 完整清单落盘 manifest.json（仅脚本读，LLM 不读）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
// 解析 --focus（可独立出现，不占 target 位）
let focusArg = '';
const focusIdx = args.findIndex(a => a === '--focus');
if (focusIdx >= 0) {
  focusArg = args[focusIdx + 1] || '';
  args.splice(focusIdx, 2);
}
const [baseArg, targetArg] = args;

const THRESHOLD = 1500;
const MAX_BLOCK_LINES = 1800;
const projectRoot = process.cwd();
const skillRoot = path.resolve(__dirname, '..');
// config 解析结果（提前声明，分块判断与模板拼装都要用）
let subagentMode = 'multi';   // single / multi
let reviewLevel = 'standard'; // quick / standard / deep
let levelRule = '';
// 两脚本约定：uid → workDir = os.tmpdir()/review-prep-<uid>。stdout 只给 uid，不给路径。
const uid = `${process.pid}-${Date.now()}`;
const outRoot = path.join(os.tmpdir(), `review-prep-${uid}`);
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

// 读 config.yaml（简易 YAML 子集）：checklist.* 开关 + review.level/subagent + exclude
const configPath = path.join(projectRoot, '.aicoder', 'code-review', 'config.yaml');
let excludes = [];
const dims = { security: true, 'ai-pitfalls': true, performance: true, maintainability: true };
if (fs.existsSync(configPath)) {
  const txt = fs.readFileSync(configPath, 'utf8');
  const block = (name) => {
    const m = txt.match(new RegExp('^' + name + ':\\s*\\n([\\s\\S]*?)(?=^\\S|$)', 'm'));
    if (!m) return '';
    // (?=$) 在 m 模式会在行尾提前截断，取完整块：从块起点到下一个顶层 key 或文本末尾
    const start = m.index;
    const rest = txt.slice(start + name.length + 1);
    const next = rest.search(/^\S/m);
    return next < 0 ? rest : rest.slice(0, next);
  };
  const checklistBlock = block('checklist');
  for (const key of Object.keys(dims)) {
    const m = checklistBlock.match(new RegExp('^\\s+' + key + ':\\s*(true|false)', 'm'));
    if (m) dims[key] = m[1] === 'true';
  }
  const reviewBlock = block('review');
  const lv = reviewBlock.match(/^\s+level:\s*(quick|standard|deep)/m);
  if (lv) reviewLevel = lv[1];
  const sa = reviewBlock.match(/^\s+subagent:\s*(single|multi)/m);
  if (sa) subagentMode = sa[1];
  const ex = txt.match(/^exclude:\s*\[([^\]]*)\]/m);
  if (ex) excludes = ex[1].split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

// 按 review.level 生成额外读取规则文本
const LEVEL_RULES = {
  quick: '- 只读回源段列出的文件，禁止读取其他文件；基于已读内容审查，不追踪关联文件。',
  standard: '- **按风险分级控制额外读取**：若需读取回源段之外的文件，先评估风险等级，严格按下表上限执行——\n\n'
    + '  | 风险级别 | 额外读取上限 | 依据 | 典型场景 |\n'
    + '  |---|---|---|---|\n'
    + '  | 低 | 1 | 无运行时行为变化 | 文档、格式化、注释类变更 |\n'
    + '  | 中 | 2 | 影响构建/schema，范围可枚举 | 配置、构建脚本、schema 变更 |\n'
    + '  | 高 | 5 | 跨模块契约/并发需追踪 | 业务逻辑、鉴权、数据一致性相关代码 |\n\n'
    + '  上限是硬约束；每读一个回源段之外的文件前，须确认它能证实/证伪具体疑点，并在发现中说明为何必须读。',
  deep: '- 可自由追踪关联文件以坐实疑点；仍须与具体疑点关联，不做无关探查，纯静态审查约束不变。',
};
levelRule = LEVEL_RULES[reviewLevel];

// 2.5 惯例层：从 lessons.md 摘两段（项目惯例缓存 + 用户决策口径）注入子代理 prompt。
// 这是规律级事实/口径缓存，跨变更有效；子代理直接复用、跳过存量文件的惯例归纳式重读。
// 犯错模式不注入——它只在写回时计数、晋升后经 rules 生效（P3）。
// 历史项（issues.md）默认不注入；仅 P2 显式复核时由复核流程注入。
function lessonsExcerpt() {
  const p = path.join(projectRoot, '.aicoder', 'code-review', 'lessons.md');
  if (!fs.existsSync(p)) return '';
  const blocks = fs.readFileSync(p, 'utf8').split(/^## /m).slice(1);
  const section = (name) => {
    const b = blocks.find(x => x.startsWith(name));
    return b ? '## ' + b.trim() : '';
  };
  return [section('项目惯例缓存'), section('用户决策口径')].filter(Boolean).join('\n\n');
}
const lessonsText = lessonsExcerpt();

// 2.6 历史项层：从 issues.md 当前活跃条目摘「未决 + 决策不改」两类注入子代理 prompt。
// 目的：避免同文件同语义问题重复报。决策不改兜住未提炼成 lessons 口径的个案；
// 已修复/已失效不注入——前者属回归检测（P2 显式复核），后者代码已删是噪音。
function issuesExcerpt() {
  const p = path.join(projectRoot, '.aicoder', 'code-review', 'issues.md');
  if (!fs.existsSync(p)) return '';
  const txt = fs.readFileSync(p, 'utf8');
  // 主键推导与 review_state.js 同规则
  const hBranch = gitTry(['symbolic-ref', '--short', 'HEAD']) || baseRef || gitTry(['rev-parse', '--short', 'HEAD']) || 'HEAD';
  const hTopic = hBranch.replace(/^(feature|release|bugfix|hotfix|feat|fix|user)\//i, '');
  const active = txt.split(/^## /m).slice(1).map(b => '## ' + b).find(b => {
    if (b.includes('全终态')) return false;
    const t = (b.match(/^## \S+ · ([^·]+?) ·/) || [])[1] || '';
    const br = (b.match(/分支\s+(\S+)/) || [])[1] || '';
    return t.trim() === hTopic && (!br || br === hBranch);
  });
  if (!active) return '';
  const picked = [];
  for (const line of active.split(/\r?\n/)) {
    const m = line.match(/^-\s+(R\d+-\d+)\s+(🔴|🟡|🟢|💡)\s+(.+?)\s*\|\s*(.+)$/);
    if (!m) continue;
    const [, id, level, desc, status] = m;
    if (/^未决/.test(status)) picked.push(`- ${id} ${level} ${desc} | 未决`);
    else if (/^决策不改/.test(status)) picked.push(`- ${id} ${level} ${desc} | 决策不改（已表态不修，勿重复报）`);
  }
  return picked.join('\n');
}
const issuesText = issuesExcerpt();


// 3. 落盘：≤阈值整份，>阈值按模块分块；超时长块按文件二次切分
const chunks = [];
const chunkOf = new Map();
function addChunk(name, content, paths) {
  chunks.push({ path: name, lines: countLines(content), files: paths });
}

if (changedLines <= THRESHOLD || subagentMode === 'single') {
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

// 4. 完整清单落盘（仅脚本读，LLM 不读）；stdout 只给 LLM 决策必需的极简字段。
const template = fs.readFileSync(path.join(skillRoot, 'assets', 'subagent-prompt.md'), 'utf8');
const focusText = (focusArg || '').trim() || '（无特殊要求，按默认审查范围与关注点执行）';

// 按扩展名选语言清单，按开关加 ai/security；再读两级用户规则
const exts = new Set(files.map(f => path.extname(f.path).toLowerCase()));
const checklistFiles = [];
if (exts.has('.vue')) checklistFiles.push('vue-checklist.md');
if (exts.has('.js') || exts.has('.ts') || exts.has('.jsx') || exts.has('.tsx')) checklistFiles.push('js-ts-checklist.md');
if (exts.has('.java')) checklistFiles.push('java-checklist.md');
if (dims['ai-pitfalls']) checklistFiles.push('ai-code-pitfalls.md');
if (dims.security) checklistFiles.push('security-checklist.md');
// 按优先级从低到高拼：预置清单 → 用户级规则 → 项目级规则（高优先级在后，覆盖低优先级）
const readDir = (dir, prefix) => {
  let out = '';
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.md'))) {
      out += '\n### ' + prefix + '/' + f + '\n' + fs.readFileSync(path.join(dir, f), 'utf8');
    }
  }
  return out;
};
let presetText = '';
for (const f of checklistFiles) {
  const p = path.join(skillRoot, 'references', f);
  if (fs.existsSync(p)) presetText += '\n### ' + f + '\n' + fs.readFileSync(p, 'utf8');
}
const userRules = readDir(path.join(skillRoot, 'references', 'rules'), 'user-rules');
const projectRules = readDir(path.join(projectRoot, '.aicoder', 'code-review', 'rules'), 'project-rules');
const checklistPath = path.join(outRoot, 'checklist.md');
const header = '# 审查清单与规则\n\n优先级（高覆盖低）：项目级规则 > 用户级规则 > 预置清单。\n'
  + '同一检查点冲突时以高优先级为准；高优先级明确「允许 / 不算问题」的，不得按低优先级报告。\n';
const body = presetText + userRules + projectRules;
fs.writeFileSync(checklistPath, (body.trim() ? header + body : '（无适用清单与规则）'));

const manifest = {
  base, baseRef, target, targetRef, normalized, commits, changedLines, log, files, chunks,
  diffDir, workDir: outRoot, focusText, projectRoot, checklistPath, excludes, levelRule, reviewLevel, subagentMode,
  lessonsText, issuesText,
};
const manifestPath = path.join(outRoot, 'manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

// stdout 极简输出（含变更范围摘要，供主会话写报告简介）
const added = files.reduce((a, f) => a + (f.added || 0), 0);
const deleted = files.reduce((a, f) => a + (f.deleted || 0), 0);
const summary = `${files.length} 文件 / +${added}−${deleted}` + (commits ? ` / ${commits} 提交` : '');
const brief = { divide: chunks.length > 1, uid, summary };
if (chunks.length <= 1) {
  // 单块：直接拼好 prompt 放进 stdout（内容，不是路径），子代理首轮即可读源码、无需先读任务包
  const c = chunks[0];
  const sourceLines = c.files.map((p) => `- ${path.join(projectRoot, p)}`).join('\n') || '（无）';
  brief.agentPrompt = template
    .replace('{{CHUNKS}}', `- ${path.join(diffDir, c.path)}`)
    .replace('{{SOURCES}}', sourceLines)
    .replace('{{CHECKLIST}}', `- ${checklistPath}`)
    .replace('{{LEVEL_RULE}}', levelRule)
    .replace('{{FOCUS}}', focusText)
    .replace('{{LESSONS}}', lessonsText || '（无惯例缓存）')
    .replace('{{ISSUES}}', issuesText || '（无历史未决/决策项）');
} else {
  // 多块：给 LLM 块名→源文件名映射（供预分组），不含完整路径/行号
  brief.chunkMap = chunks.map(c => [c.path, c.files.map(f => f.split('/').pop())]);
}
process.stdout.write(JSON.stringify(brief) + '\n');
