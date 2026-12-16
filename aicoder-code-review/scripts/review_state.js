#!/usr/bin/env node
'use strict';

// issues.md 台账写回（唯一写者）。主会话只给精简 delta，脚本内部重读最新台账后合并写回。
//
// 用法：
//   node review_state.js write <uid> <deltaFile|->
//   uid 取自 repo_prep.js stdout；两脚本约定 workDir = os.tmpdir()/review-prep-<uid>，
//   manifest.json 在其下，含 projectRoot。deltaFile 传 - 表示从 stdin 读 JSON。
//
// delta JSON（topic/branch/base/round 均可省，脚本从 git+manifest 推导）：
// {
//   "verdicts": [
//     { "id": "R1-1", "status": "fixed" },
//     { "id": "R1-3", "status": "decided", "reason": "复用枚举是 admin 惯例" }
//   ],
//   "new": [ { "level": "🟡", "title": "续期未校验过期", "path": "src/a.java" } ]
// }
// status: fixed → 已修复(第N轮) / decided → 决策不改：<reason>（保留原路径）
//         invalid → 已失效(代码已删) / still → 原样保留（无变化不写）
//
// 规则：按 topic+branch 定位主条目（未找到则新建）；verdict 按 ID 匹配，ID 对不上则告警、
//       不静默丢弃也不另开条目；new 追加为 R<N>-<k>；全终态压缩存根（决策明细与 🔴🟡
//       已修复明细保留作回归锚点，🟢💡 已修复与已失效压计数）；200 行软上限 + 30 天老化。
//
// stdout 一行紧凑 JSON brief；错误写 stderr 并 exit 1。

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

function die(msg) { process.stderr.write('ERROR: ' + msg + '\n'); process.exit(1); }

const args = process.argv.slice(2);
if (args[0] !== 'write' || !args[1] || !args[2]) {
  die('usage: node review_state.js write <uid> <deltaFile|->');
}
const [cmd, uid, deltaArg] = args;

const workDir = path.join(os.tmpdir(), `review-prep-${uid}`);
const manifestPath = path.join(workDir, 'manifest.json');
let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
catch (e) { die('manifest 读取失败: ' + e.message); }
const projectRoot = manifest.projectRoot || process.cwd();

let deltaText;
try {
  deltaText = deltaArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(deltaArg, 'utf8');
} catch (e) { die('delta 读取失败: ' + e.message); }
let delta;
try { delta = JSON.parse(deltaText); }
catch (e) { die('delta JSON 解析失败: ' + e.message); }
if (!delta.new && !delta.verdicts && !delta.lessons) die('delta 缺 new/verdicts/lessons');

function gitOut(args) {
  try {
    return cp.execFileSync('git', args,
      { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) { return ''; }
}
// 主键由脚本从 git/manifest 推导，不信任主会话传参（避免主题随用户措辞漂移）。
// branch：当前分支名；detached HEAD 用基线 ref（跨轮稳定），无 manifest 时回退 HEAD 短 SHA。
const gitBranch = gitOut(['symbolic-ref', '--short', 'HEAD']);
const branch = gitBranch || manifest.baseRef || gitOut(['rev-parse', '--short', 'HEAD']) || 'HEAD';
// topic：branch 去掉常见 git 分支前缀；detached 下即基线 ref，保留可辨识度。
const topic = branch.replace(/^(feature|release|bugfix|hotfix|feat|fix|user)\//i, '');
const base = delta.base || manifest.baseRef || '';
let round = Number(delta.round) || 0;

const reviewDir = path.join(projectRoot, '.aicoder', 'code-review');
const reviewPath = path.join(reviewDir, 'issues.md');

// 写回前重读最新台账（防并行会话交叉覆盖）——本脚本持有唯一读点，不复用旧副本
let text = fs.existsSync(reviewPath) ? fs.readFileSync(reviewPath, 'utf8') : '';
const lines = text.split(/\r?\n/);
const entries = [];
let cur = null;
for (const line of lines) {
  if (line.startsWith('## ')) {
    cur = { header: line, issues: [], raw: [line] };
    entries.push(cur);
  } else if (cur) {
    cur.raw.push(line);
    const m = line.match(/^-\s+(R(\d+)-(\d+))\s+(🔴|🟡|🟢|💡)\s+(.+?)\s*\|\s*(.+)$/);
    if (m) {
      cur.issues.push({
        id: m[1], round: Number(m[2]), level: m[4], desc: m[5].trim(), status: m[6].trim(),
      });
    }
  }
}

function headerInfo(header) {
  const parts = header.replace(/^##\s*/, '').split(' · ');
  const date = parts[0];
  const topic = parts[1] || '';
  const b = (header.match(/分支\s+(\S+)/) || [])[1] || '';
  const r = header.match(/第\s*(\d+)\s*轮|(\d+)\s*轮/);
  const bb = (header.match(/基线\s+(\S+)/) || [])[1] || '';
  return { date, topic, branch: b, round: r ? Number(r[1] || r[2]) : 1, base: bb };
}

// 匹配主键 = topic + branch（不设范围行）
let entry = entries.find(e => {
  const h = headerInfo(e.header);
  return h.topic === topic && (!branch || h.branch === branch);
});
const warns = [];
const today = new Date().toISOString().slice(0, 10);

// 写回对账合并（cr 防线）：精确主键未命中时，按"基线相同且分支兼容"或
// "new 文件路径与既有问题路径有交集"认定同一变更，接续既有条目、禁止新开重复条目。
// 命中后把主题归一化为当前推导值，后续轮次即可精确命中（收敛）。
if (!entry) {
  const newPaths = new Set((delta.new || []).map(n => n.path).filter(Boolean));
  const issuePaths = e => {
    const set = new Set();
    for (const i of e.issues) {
      const m = i.status.match(/（([^）]+)）/);
      if (m) set.add(m[1]);
    }
    return set;
  };
  const candidates = entries.map(e => {
    const h = headerInfo(e.header);
    const ep = issuePaths(e);
    let overlap = 0;
    for (const p of newPaths) if (ep.has(p)) overlap++;
    // 强信号：基线相同 + 分支兼容（含 detached 的 HEAD 占位）；弱信号：路径交集
    const baseHit = base && h.base === base &&
      (!branch || !h.branch || h.branch === branch || h.branch === 'HEAD' || branch === 'HEAD');
    const score = baseHit ? 2 : (overlap ? 1 : 0);
    return { e, score, overlap };
  }).filter(x => x.score > 0);
  if (candidates.length) {
    candidates.sort((a, b) => b.score - a.score || b.overlap - a.overlap || entries.indexOf(b.e) - entries.indexOf(a.e));
    entry = candidates[0].e;
    // 沿用既有条目的轮次与编号，但头部归一化为当前推导的主键，后续轮次即可精确命中（收敛）。
    warns.push(`对账合并至既有条目（${candidates[0].score === 2 ? '基线匹配' : '路径匹配'}）`);
  }
}

if (!entry) {
  if (!round) round = 1; // 首轮无需主会话指定
  const h = `## ${today} · ${topic} · 第 ${round} 轮` + (base ? ` · 基线 ${base}` : '') + (branch ? ` · 分支 ${branch}` : '');
  entry = { header: h, issues: [], raw: [h] };
  entries.push(entry);
} else {
  // 主条目头更新为最新轮次/基线/分支（保留原日期作为变更起始日）
  const h = headerInfo(entry.header);
  if (!round) round = h.round + 1; // 未指定则自动续轮
  entry.header = `## ${h.date} · ${topic} · 第 ${round} 轮` + (base ? ` · 基线 ${base}` : '') + (branch ? ` · 分支 ${branch}` : '');
}

// verdict 按 ID 匹配；ID 对不上则告警，不静默丢弃也不另开条目
const byId = new Map(entry.issues.map(i => [i.id, i]));
for (const v of delta.verdicts || []) {
  const issue = byId.get(v.id);
  if (!issue) {
    warns.push(`verdict ${v.id} 在本条目未找到（台账可能被并行会话改动）`);
    continue;
  }
  if (v.status === 'fixed') issue.status = `已修复(第${round}轮)`;
  else if (v.status === 'invalid') issue.status = '已失效(代码已删)';
  else if (v.status === 'decided') {
    const p = (v.path || (issue.status.match(/（([^）]+)）/) || [])[1] || '');
    issue.status = `决策不改：${v.reason || '（无理由）'}` + (p ? `（${p}）` : '');
  }
  // still：原样保留
}

// 问题级判重：new 逐条与既有未决/决策不改问题比对，同文件 + 标题相似 → 跳过，不新建 ID。
// 已修复/已失效不屏蔽（可能是回归，留待 P2 回归检测）——此阶段只做保守去重。
const SKIP_STATUSES = /^未决|^决策不改/; // 参与判重的既有状态
const DUP_THRESHOLD = 0.4;               // 包含度阈值（同文件约束下，0.4 可覆盖同根因不同表述，实测无误杀）
function normText(s) {
  return String(s || '').replace(/\s/g, '').replace(/[\p{P}\p{S}]/gu, '').toLowerCase();
}
function grams(s) {
  const t = normText(s);
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
  if (!set.size && t) set.add(t);
  return set;
}
function containment(a, b) {
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / Math.min(A.size, B.size); // 以较短标题为分母，容忍长短表述差异
}
function pathOf(issue) {
  const m = issue.status.match(/（([^）]+)）/);
  return m ? m[1] : '';
}
function sameFile(p1, p2) {
  if (!p1 || !p2) return false;
  const n = p => p.replace(/\\/g, '/');
  return n(p1) === n(p2) || n(p1).endsWith('/' + n(p2)) || n(p2).endsWith('/' + n(p1));
}
const dupSkipped = [];
const maxSeq = entry.issues.reduce((mx, i) => Math.max(mx, i.round === round ? Number((i.id.match(/R\d+-(\d+)/) || [])[1]) : 0), 0);
let added = 0;
(delta.new || []).forEach((n) => {
  const dup = entry.issues.find(i => {
    if (!SKIP_STATUSES.test(i.status)) return false;
    if (!sameFile(n.path, pathOf(i))) return false;
    return containment(n.title, i.desc) >= DUP_THRESHOLD;
  });
  if (dup) {
    dupSkipped.push({ title: n.title, hit: dup.id });
    warns.push(`重复发现已跳过：${n.title}（命中 ${dup.id}）`);
    return;
  }
  const p = n.path ? `（${n.path}）` : '';
  entry.issues.push({
    id: `R${round}-${maxSeq + added + 1}`, round,
    level: ['🔴', '🟡', '🟢', '💡'].includes(n.level) ? n.level : '🟢',
    desc: (n.title || '').replace(/\|/g, '/'), status: `未决${p}`,
  });
  added++;
});

const isTerminal = s => /^已修复/.test(s) || /^决策不改/.test(s) || /^已失效/.test(s);
const renderIssue = i => `- ${i.id} ${i.level} ${i.desc} | ${i.status}`;

// 全终态 → 压缩存根：决策明细 + 🔴🟡 已修复明细保留；🟢💡 已修复与已失效压计数
function maybeStub(e) {
  if (!e.issues.length || e.issues.some(i => !isTerminal(i.status))) return false;
  const h = headerInfo(e.header);
  const fixed = e.issues.filter(i => /^已修复/.test(i.status));
  const decided = e.issues.filter(i => /^决策不改/.test(i.status));
  const invalid = e.issues.filter(i => /^已失效/.test(i.status));
  const stat = [fixed.length && `${fixed.length}修`, decided.length && `${decided.length}决策`,
    invalid.length && `${invalid.length}失效`].filter(Boolean).join('');
  e.header = `## ${h.date} · ${topic} · ${h.round} 轮 · 全终态（${stat}）`
    + (h.base ? ` · 基线 ${h.base}` : '') + (h.branch ? ` · 分支 ${h.branch}` : '');
  const kept = [
    ...decided,
    ...fixed.filter(i => i.level === '🔴' || i.level === '🟡'),
  ].map(renderIssue);
  e.issues = []; // 压缩后明细不再参与后续 verdict 匹配（回归锚点留在 raw 文本）
  e.raw = [e.header, ...kept];
  return true;
}
const stubbed = maybeStub(entry);

// 重建每条条目的 raw（非存根条目按 issues 重绘）
for (const e of entries) {
  if (e === entry && stubbed) continue;
  if (!e.issues.length && !e.raw.length) continue;
  if (e === entry || e.header.includes('全终态') === false) {
    e.raw = [e.header, ...e.issues.map(renderIssue)];
  }
}

// 老化：存根条目 30 天无后继轮次 → 删除；200 行软上限 → 先删最老存根
const now = Date.now();
const keptEntries = entries.filter(e => {
  if (!e.header.includes('全终态')) return true;
  const d = headerInfo(e.header).date;
  const ts = Date.parse(d.length === 5 ? `${new Date().getFullYear()}-${d}` : d);
  return !(Number.isFinite(ts) && now - ts > 30 * 24 * 3600 * 1000);
});
let output = keptEntries.map(e => e.raw.join('\n').trim()).filter(Boolean).join('\n\n') + '\n';
const outLines = output.split(/\r?\n/).length;
if (outLines > 200) {
  // 从最老存根开始删，直到降到 200 行内
  const idxs = keptEntries.map((e, i) => ({ e, i })).filter(x => x.e.header.includes('全终态'))
    .sort((a, b) => (headerInfo(a.e.header).date > headerInfo(b.e.header).date ? 1 : -1));
  for (const { i } of idxs) {
    if (outLines <= 200) break;
    keptEntries.splice(i, 1);
    output = keptEntries.map(e => e.raw.join('\n').trim()).filter(Boolean).join('\n\n') + '\n';
  }
}

fs.mkdirSync(reviewDir, { recursive: true });
fs.writeFileSync(reviewPath, output, 'utf8');

// 惯例增量写回：追加到 lessons.md 的「项目惯例缓存」段，带去重。
// 文件不存在时初始化三段空结构；犯错模式/用户决策口径由 P3 流程填。
let lessonsAdded = 0;
const lessonsPath = path.join(reviewDir, 'lessons.md');
if (Array.isArray(delta.lessons) && delta.lessons.length) {
  let ltxt = fs.existsSync(lessonsPath)
    ? fs.readFileSync(lessonsPath, 'utf8')
    : '# 经验沉淀\n\n## 犯错模式\n\n## 项目惯例缓存\n\n## 用户决策口径\n';
  const blocks = ltxt.split(/^## /m);
  const convIdx = blocks.findIndex(b => b.startsWith('项目惯例缓存'));
  if (convIdx < 0) {
    // 无该段则追加
    ltxt = ltxt.replace(/\s*$/, '') + '\n\n## 项目惯例缓存\n';
    blocks.push('项目惯例缓存\n');
  }
  const convBlock = blocks[blocks.findIndex(b => b.startsWith('项目惯例缓存'))];
  const existing = convBlock.split(/\r?\n/).slice(1).filter(l => /^-\s/.test(l)).map(l => l.replace(/^-/, '').trim());
  const additions = [];
  for (const raw of delta.lessons) {
    const text = String(raw).trim().replace(/^-\s*/, '').replace(/\|/g, '/');
    if (!text) continue;
    const dup = existing.some(e => {
      const A = grams(text), B = grams(e);
      let hit = 0;
      for (const g of A) if (B.has(g)) hit++;
      return A.size && B.size && hit / Math.min(A.size, B.size) >= 0.7;
    }) || additions.some(a => a === text);
    if (dup) { warns.push(`惯例增量已去重：${text.slice(0, 30)}`); continue; }
    additions.push(text);
  }
  if (additions.length) {
    const date = today.slice(5); // MM-DD
    const stamp = additions.map(t => `- ${t}（${date}）`).join('\n');
    const idx = blocks.findIndex(b => b.startsWith('项目惯例缓存'));
    blocks[idx] = convBlock.replace(/\s*$/, '') + '\n' + stamp + '\n\n';
    ltxt = blocks[0] + blocks.slice(1).map(b => '## ' + b).join('').replace(/\n\n$/, '\n');
    fs.writeFileSync(lessonsPath, ltxt, 'utf8');
    lessonsAdded = additions.length;
  }
} else if (!fs.existsSync(lessonsPath)) {
  // 无惯例增量也初始化空结构，供后续注入侧读取
  fs.writeFileSync(lessonsPath, '# 经验沉淀\n\n## 犯错模式\n\n## 项目惯例缓存\n\n## 用户决策口径\n', 'utf8');
}

process.stdout.write(JSON.stringify({
  topic, round, branch, stub: stubbed,
  newCount: added, dupSkipped: dupSkipped.length, // newCount 为实际新增（已排除重复）
  lessonsAdded, warns, lines: output.split(/\r?\n/).length,
}) + '\n');
