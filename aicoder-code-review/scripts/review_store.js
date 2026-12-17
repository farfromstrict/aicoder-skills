'use strict';

// 多轮审查状态存储（唯一读写实现）：changes/<changeId>/review.js + lessons.json + drafts/<draftId>.json
// review.js = window.__REVIEW_STATE__ = {完整台账}; + 运行时 __REVIEW_VIEW__（稳定浏览器契约，引用 STATE）。
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;
const DRAFT_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_APPLIED_DRAFTS = 20;
const MAX_INJECT_FINDINGS_CHARS = 2500;
const MAX_INJECT_LESSONS_CHARS = 1500;
const MAX_LESSON_STATEMENT_CHARS = 300;
const MAX_LESSONS_TOTAL_CHARS = 12000;
const DUP_THRESHOLD = 0.4;
const LESSON_DUP_THRESHOLD = 0.7;
const DEFAULT_BRANCHES = /^(main|master|dev|develop)$/i;
const BRANCH_PREFIX = /^(feature|feat|fix|bugfix|hotfix|release|user|chore|refactor|test|docs)\//i;
const RESERVED = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9']);

function reviewRoot(projectRoot) { return path.join(projectRoot, '.aicoder', 'code-review'); }
function changesRoot(projectRoot) { return path.join(reviewRoot(projectRoot), 'changes'); }
function draftsRoot(projectRoot) { return path.join(reviewRoot(projectRoot), 'drafts'); }
function lessonsPath(projectRoot) { return path.join(reviewRoot(projectRoot), 'lessons.json'); }
function changeDir(projectRoot, changeId) { return path.join(changesRoot(projectRoot), changeId); }
function changeFile(projectRoot, changeId) { return path.join(changeDir(projectRoot, changeId), 'review.js'); }
function draftFile(projectRoot, draftId) { return path.join(draftsRoot(projectRoot), draftId, 'draft.json'); }

// 浏览器读取的稳定视图：引用 __REVIEW_STATE__，字段固定（status/label/round/reason）。
// schema 变化时只改本模板的取值，entry.html 不动。
const STATE_PREFIX = 'window.__REVIEW_STATE__ = ';
const VIEW_TEMPLATE = `(function () {
  var s = window.__REVIEW_STATE__;
  var LABEL = { open: "未决", resolved: "已修复待复核", closed: "已关闭", decided: "决策不改", invalid: "已忽略" };
  window.__REVIEW_VIEW__ = {
    get meta() {
      var fs = (s && s.findings) || [];
      return {
        changeId: s && s.changeId,
        round: s && s.round,
        total: fs.length,
        open: fs.filter(function (f) { return f.status === "open"; }).length,
        fixed: fs.filter(function (f) { return f.status === "resolved" || f.status === "closed"; }).length,
        ignored: fs.filter(function (f) { return f.status === "decided" || f.status === "invalid"; }).length
      };
    },
    get findings() {
      var out = {};
      (((s && s.findings) || [])).forEach(function (f) {
        out[f.id] = {
          status: f.status,
          label: LABEL[f.status] || f.status,
          round: f.resolvedRound || f.closedRound || f.lastSeenRound,
          reason: f.reason || ""
        };
      });
      return out;
    }
  };
})();`;

function nowIso() { return new Date().toISOString(); }
function todayIso() { return nowIso().slice(0, 10); }

function normalizeId(raw) {
  let s = String(raw == null ? '' : raw).normalize('NFKC').trim().toLowerCase();
  s = s.replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^[-._]+|[-._]+$/g, '');
  if (s.length > 64) s = s.slice(0, 64).replace(/[-._]+$/g, '');
  if (!s) return '';
  if (RESERVED.has(s)) s += '-change';
  return s;
}

function deriveIdFromBranch(branch) {
  const b = String(branch || '').replace(/^refs\/heads\//, '').trim();
  if (!b || DEFAULT_BRANCHES.test(b)) return null;
  const m = b.match(/[A-Za-z][A-Za-z0-9]*-\d+/);
  if (m) {
    const rest = b.slice(m.index + m[0].length).replace(/^[^A-Za-z0-9]+/, '');
    const combined = rest ? m[0] + '-' + rest : m[0];
    return normalizeId(combined.replace(/_/g, '-')) || null;
  }
  const stripped = b.replace(BRANCH_PREFIX, '');
  return normalizeId(stripped) || null;
}

function ticketOf(s) {
  const m = String(s || '').match(/[A-Za-z][A-Za-z0-9]*-\d+/);
  return m ? m[0].toUpperCase() : '';
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw e;
  }
}

// 从 review.js 提取 STATE：定位固定前缀后的第一个 {，用字符串感知的括号配对找结尾，再 JSON.parse。
// 这样 STATE 内即使出现 }、" 等字符也不会提前截断；尾部 VIEW 的 IIFE 不参与解析。
function parseJsState(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const i = text.indexOf(STATE_PREFIX);
  if (i < 0) return null;
  const open = text.indexOf('{', i + STATE_PREFIX.length);
  if (open < 0) return null;
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let p = open; p < text.length; p++) {
    const ch = text[p];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = p + 1; break; } }
  }
  if (end < 0) return null;
  try { return JSON.parse(text.slice(open, end)); } catch (_) { return null; }
}

// 读取 change：新格式 review.js 优先；仅当 .js 不存在时回退旧 review.json（只读兼容，写回一律 .js）
function parseChangeState(jsFile) {
  if (fs.existsSync(jsFile)) return parseJsState(jsFile);
  return readJson(path.join(path.dirname(jsFile), 'review.json'), null);
}

function writeChangeAtomic(file, change) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  const content = STATE_PREFIX + JSON.stringify(change, null, 2) + ';\n\n' + VIEW_TEMPLATE + '\n';
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw e;
  }
}

function listChanges(projectRoot) {
  const dir = changesRoot(projectRoot);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const data = parseChangeState(path.join(dir, name, 'review.js'));
    if (data && data.changeId) out.push(data);
  }
  return out;
}

function readChange(projectRoot, changeId) {
  const data = parseChangeState(changeFile(projectRoot, changeId));
  return data && data.changeId ? data : null;
}

// 已有 change 的最后使用时间：meta.lastActivityAt 优先，缺失时回退到文件 mtime / createdAt
function changeLastUsedAt(projectRoot, change) {
  const meta = (change && change.meta) || {};
  if (meta.lastActivityAt) return String(meta.lastActivityAt);
  try {
    return new Date(fs.statSync(changeFile(projectRoot, change.changeId)).mtimeMs).toISOString();
  } catch (_) {
    return String(meta.createdAt || '');
  }
}

function listChangesByRecent(projectRoot) {
  return listChanges(projectRoot)
    .map(c => ({ c, t: changeLastUsedAt(projectRoot, c) }))
    .sort((a, b) => String(b.t).localeCompare(String(a.t)) || String(b.c.changeId).localeCompare(String(a.c.changeId)))
    .map(x => x.c);
}

// 改动路径的共同模块段：从所有文件目录的公共前缀里取最后一个有意义的段，用于补全工单号后缀
const GENERIC_PATH_SEGMENTS = new Set([
  'src', 'main', 'java', 'kotlin', 'resources', 'test', 'tests', 'app', 'apps',
  'components', 'views', 'pages', 'api', 'lib', 'common', 'utils', 'modules',
  'packages', 'web', 'admin', 'core', 'server', 'client', 'static', 'assets',
]);
function pathModuleSuffix(manifest) {
  const paths = ((manifest && manifest.files) || []).map(f => normPath(f && f.path)).filter(Boolean);
  if (!paths.length) return '';
  const dirs = paths.map(p => p.split('/').slice(0, -1));
  let common = dirs[0].slice();
  for (const d of dirs.slice(1)) {
    let i = 0;
    while (i < common.length && i < d.length && common[i] === d[i]) i++;
    common = common.slice(0, i);
  }
  const meaningful = common.filter(s => s && !GENERIC_PATH_SEGMENTS.has(s.toLowerCase()));
  return meaningful.length ? meaningful[meaningful.length - 1] : '';
}

// 待确认时的建议变更 ID：当前推导值 > 提交日志工单号（补路径模块后缀）> 目标 ref/tag 归一化 > 空
function suggestedChangeId(manifest) {
  const res = (manifest && manifest.changeResolution) || {};
  if (res.derivedId) return normalizeId(res.derivedId) || '';
  for (const line of (manifest && manifest.log) || []) {
    const m = String(line || '').match(/\[([A-Za-z][A-Za-z0-9]*-\d+)\]/);
    if (m) {
      const ticket = normalizeId(m[1]);
      if (!ticket) continue;
      const suffix = pathModuleSuffix(manifest);
      return suffix ? normalizeId(ticket + '-' + suffix) : ticket;
    }
  }
  const tag = String((manifest && manifest.targetRef) || '').trim();
  if (tag && tag !== 'HEAD' && tag !== 'WORKTREE') {
    const n = normalizeId(tag.replace(/^refs\/tags\//, ''));
    if (n) return n;
  }
  return '';
}

// pending-confirm 的展示文本（无变更时两行、有变更时三行；只给用户决策，不含 draftId 等内部字段）
function buildPendingNotice(projectRoot, manifest, draft) {
  const res = (manifest && manifest.changeResolution) || {};
  const delta = (draft && draft.delta) || {};
  const hasNew = Array.isArray(delta.new) && delta.new.length > 0;
  const verdicts = Array.isArray(delta.verdicts) ? delta.verdicts : [];
  const derived = normalizeId(res.derivedId || '') || '';
  const changes = listChangesByRecent(projectRoot);
  const existingAll = changes.map(c => c.changeId);
  const matched = !!derived && existingAll.includes(derived);

  // 纯判定（复核/修复）优先接续到持有这些发现 ID 的变更
  const owner = !hasNew && verdicts.length
    ? changes.find(c => (c.findings || []).some(f => verdicts.some(v => v.id === f.id)))
    : null;

  let options;
  let recommend;
  if (owner) {
    options = '接续 <已有变更ID> / 新建 <变更ID> / 忽略';
    recommend = '接续 ' + owner.changeId;
  } else if (matched) {
    options = '接续 <变更ID> / 忽略';
    recommend = '接续 ' + derived;
  } else if (derived) {
    options = existingAll.length ? '新建 <变更ID> / 接续 <已有变更ID> / 忽略' : '新建 <变更ID> / 忽略';
    recommend = '新建 ' + derived;
  } else if (existingAll.length) {
    options = '接续 <已有变更ID> / 新建 <变更ID> / 忽略';
    const cands = Array.isArray(res.candidates) ? res.candidates : [];
    const top = cands.length ? normalizeId(cands[0].changeId || '') : '';
    const pick = top && existingAll.includes(top) ? top : existingAll[0];
    recommend = '接续 ' + pick;
  } else {
    options = '新建 <变更ID> / 忽略';
    recommend = '新建 ' + (suggestedChangeId(manifest) || 'change-1');
  }
  // 最新变更（优先 verdict 归属/当前推导，否则最近使用的 change）的台账概览
  const focus = owner || (matched ? changes.find(c => c.changeId === derived) : changes[0]);
  let statsStr = '共 0 个问题，未决 0，已修复 0，忽略 0';
  if (focus) {
    const findings = focus.findings || [];
    const open = findings.filter(f => f.status === 'open').length;
    const fixed = findings.filter(f => f.status === 'resolved' || f.status === 'closed').length;
    const ignored = findings.filter(f => f.status === 'decided' || f.status === 'invalid').length;
    statsStr = `共 ${findings.length} 个问题，未决 ${open}，已修复 ${fixed}，忽略 ${ignored}`;
  }

  const lines = [];
  if (focus) lines.push(`当前最新变更：${focus.changeId}，${statsStr}`);
  lines.push(`本地审查尚未沉淀，变更ID：${derived || '无'}`);
  lines.push(`处理方式：${options}（推荐：${recommend}）`);
  return lines.join('\n');
}

function saveChange(projectRoot, change) {
  writeChangeAtomic(changeFile(projectRoot, change.changeId), change);
}

function addAlias(meta, alias) {
  if (!alias) return;
  const a = String(alias).trim();
  if (!a) return;
  if (!Array.isArray(meta.aliases)) meta.aliases = [];
  if (meta.branch === a || meta.aliases.includes(a)) return;
  meta.aliases.push(a);
  if (meta.aliases.length > 12) meta.aliases = meta.aliases.slice(-12);
}

function normPath(p) { return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim(); }

function existingPaths(change) {
  const set = new Set();
  for (const f of change.findings || []) {
    for (const p of f.paths || []) { if (p) set.add(normPath(p)); }
  }
  return set;
}

function briefCandidate(c) {
  const findings = c.findings || [];
  return {
    changeId: c.changeId,
    round: c.round || 0,
    openCount: findings.filter(f => f.status === 'open').length,
    branch: (c.meta && c.meta.branch) || '',
    lastActivityAt: (c.meta && c.meta.lastActivityAt) || '',
  };
}

function sortCandidates(list) {
  return list.slice().sort((a, b) => String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || '')))
    .map(briefCandidate);
}

function resolveChange(opts) {
  const {
    projectRoot, explicitChange = '', forceNew = false, branch = '',
    baseRef = '', baseSha = '', changedFiles = [],
  } = opts;
  const changes = listChanges(projectRoot);
  const changedSet = new Set(changedFiles.map(normPath).filter(Boolean));
  const warnings = [];
  const explicit = explicitChange ? normalizeId(explicitChange) : '';
  if (explicitChange && !explicit) warnings.push('指定的 change 标识为空/无效，已回退分支推导');

  let candidate = explicit;
  let source = explicit ? 'user' : 'none';
  if (!candidate) {
    candidate = deriveIdFromBranch(branch);
    if (candidate) source = 'branch';
  }

  if (forceNew) {
    if (!candidate) {
      return {
        status: 'pending', reason: 'no-id', derivedId: null, source, existing: false,
        candidates: sortCandidates(changes.filter(c => overlapWithChange(c, changedSet, baseRef, baseSha, branch))), warnings,
      };
    }
    let id = candidate;
    let n = 2;
    while (changes.some(c => c.changeId === id)) { id = candidate + '-' + n; n++; }
    return { status: 'resolved', changeId: id, existing: false, source, forcedNew: true, candidates: [], warnings };
  }

  if (candidate) {
    const exact = changes.find(c => c.changeId === candidate);
    if (exact) return { status: 'resolved', changeId: exact.changeId, existing: true, source, candidates: [], warnings };
    // 用户显式指定的新标识直接作为新变更，不再按分支/歧义信号改接旧条目
    if (source === 'user') return { status: 'resolved', changeId: candidate, existing: false, source, candidates: [], warnings };

    const aliasHits = changes.filter(c => {
      const aliases = (c.meta && Array.isArray(c.meta.aliases)) ? c.meta.aliases : [];
      return aliases.some(a => normalizeId(a) === candidate) ||
        (branch && ((c.meta && c.meta.branch) === branch));
    });
    if (aliasHits.length === 1) {
      return { status: 'resolved', changeId: aliasHits[0].changeId, existing: true, source, matchedBy: 'alias', candidates: [], warnings };
    }
    if (aliasHits.length > 1) {
      return { status: 'pending', reason: 'ambiguous', derivedId: candidate, source, existing: false, candidates: sortCandidates(aliasHits), warnings };
    }
  }

  const ticketSet = new Set([ticketOf(candidate), ticketOf(branch), ticketOf(explicitChange)].filter(Boolean));
  const ambiguous = changes.filter(c => {
    if (ticketSet.size) {
      const cTickets = new Set([ticketOf(c.changeId), ticketOf(c.meta && c.meta.branch),
        ...((c.meta && c.meta.aliases) || []).map(ticketOf)].filter(Boolean));
      for (const t of ticketSet) if (cTickets.has(t)) return true;
    }
    if (branch && c.meta && c.meta.branch === branch) return true;
    if (candidate && overlapWithChange(c, changedSet, baseRef, baseSha, '')) return true;
    return false;
  });

  if (candidate) {
    if (ambiguous.length) {
      return { status: 'pending', reason: 'ambiguous', derivedId: candidate, source, existing: false, candidates: sortCandidates(ambiguous), warnings };
    }
    return { status: 'resolved', changeId: candidate, existing: false, source, candidates: [], warnings };
  }

  return {
    status: 'pending', reason: 'no-id', derivedId: null, source: 'none', existing: false,
    candidates: sortCandidates(ambiguous), warnings,
  };
}

function overlapWithChange(change, changedSet, baseRef, baseSha, branch) {
  if (!changedSet.size) return false;
  const ep = existingPaths(change);
  if (!ep.size) return false;
  let overlap = false;
  for (const p of changedSet) if (ep.has(p)) { overlap = true; break; }
  if (!overlap) return false;
  const meta = change.meta || {};
  if (branch && meta.branch === branch) return true;
  if (baseSha && meta.baseSha === baseSha) return true;
  if (baseRef && meta.baseRef === baseRef && baseRef !== 'WORKTREE') return true;
  return false;
}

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
  return hit / Math.min(A.size, B.size);
}
function titleSimilar(a, b) {
  const A = normText(a), B = normText(b);
  const minLen = Math.min(A.length, B.length);
  const threshold = minLen > 0 && minLen <= 8 ? 0.8 : DUP_THRESHOLD;
  return containment(a, b) >= threshold;
}
function samePathSet(a, b) {
  const sa = new Set((a || []).map(normPath).filter(Boolean));
  if (!sa.size) return false;
  for (const p of (b || [])) { const n = normPath(p); if (n && sa.has(n)) return true; }
  return false;
}

function buildFindingsExcerpt(change, changedFiles, maxChars) {
  maxChars = maxChars || MAX_INJECT_FINDINGS_CHARS;
  if (!change || !Array.isArray(change.findings)) return '';
  const changedSet = new Set((changedFiles || []).map(normPath).filter(Boolean));
  const open = change.findings.filter(f => f.status === 'open');
  const decided = change.findings.filter(f => f.status === 'decided');
  const items = [
    ...open.map(f => ({ f, kind: 'open' })),
    ...decided.map(f => ({ f, kind: 'decided' })),
  ];
  const lines = [];
  let used = 0;
  let omitted = 0;
  for (const { f, kind } of items) {
    const paths = (f.paths || []).join(',');
    const recheck = kind === 'decided' && (f.paths || []).some(p => changedSet.has(normPath(p)));
    let line = '- ' + f.id + ' ' + f.level + ' [' + (kind === 'open' ? '未决' : '决策不改') + '] ' + f.title;
    if (paths) line += '（' + paths + '）';
    if (kind === 'decided') line += ' — 决策：' + (f.reason || '（无理由）') + (recheck ? '【需复核：相关文件本次有改动】' : '');
    if (line.length > 500) line = line.slice(0, 500) + '…';
    if (used + line.length + 1 > maxChars) { omitted++; continue; }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted) lines.push('- （另有 ' + omitted + ' 条历史项因注入预算未列出）');
  return lines.join('\n');
}

function readLessons(projectRoot) {
  const data = readJson(lessonsPath(projectRoot), null);
  if (!data || !Array.isArray(data.lessons)) return { schemaVersion: SCHEMA_VERSION, lessons: [] };
  return data;
}

function extMatchesLanguage(exts, language) {
  const l = String(language || '').toLowerCase();
  if (!l) return true;
  if (l === 'java') return exts.includes('.java');
  if (l === 'vue') return exts.includes('.vue');
  if (l === 'js' || l === 'ts' || l === 'javascript' || l === 'typescript') {
    return ['.js', '.ts', '.jsx', '.tsx'].some(e => exts.includes(e));
  }
  if (l === 'sql') return exts.includes('.sql');
  return true;
}

function globToRegExp(glob) {
  const g = String(glob || '').replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else if ('\\^$+?.()|[]{}'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}
function pathMatches(patterns, files) {
  const regs = (patterns || []).map(globToRegExp);
  if (!regs.length) return true;
  return files.some(f => regs.some(r => r.test(normPath(f))));
}

function buildLessonsExcerpt(projectRoot, opts) {
  const { changedFiles = [], exts = [], maxChars = MAX_INJECT_LESSONS_CHARS } = opts || {};
  const data = readLessons(projectRoot);
  const active = data.lessons.filter(l => l && l.status === 'active' && l.statement);
  const relevant = active.filter(l => {
    const scope = l.scope || {};
    if (scope.language && !extMatchesLanguage(exts, scope.language)) return false;
    if (Array.isArray(scope.paths) && scope.paths.length && !pathMatches(scope.paths, changedFiles)) return false;
    return true;
  }).sort((a, b) => (b.hits || 0) - (a.hits || 0) || String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));

  const lines = [];
  const picked = [];
  let used = 0;
  let omitted = 0;
  for (const l of relevant) {
    let line = '- ' + l.statement;
    if (line.length > 400) line = line.slice(0, 400) + '…';
    if (used + line.length + 1 > maxChars) { omitted++; continue; }
    lines.push(line);
    picked.push(l);
    used += line.length + 1;
  }
  if (picked.length) {
    try {
      const now = nowIso();
      for (const l of picked) { l.hits = (Number(l.hits) || 0) + 1; l.lastUsedAt = now; }
      writeJsonAtomic(lessonsPath(projectRoot), { schemaVersion: SCHEMA_VERSION, lessons: data.lessons });
    } catch (_) { /* 命中统计写失败不影响本轮审查 */ }
  }
  if (omitted) lines.push('- （另有 ' + omitted + ' 条惯例因注入预算未列出）');
  return lines.join('\n');
}

function nextLessonId(lessons) {
  let max = 0;
  for (const l of lessons) {
    const m = String(l.id || '').match(/^L-(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return 'L-' + String(max + 1).padStart(4, '0');
}

function applyLessons(projectRoot, list, warnings) {
  let added = 0;
  if (!Array.isArray(list) || !list.length) return added;
  const data = readLessons(projectRoot);
  const lessons = data.lessons;
  let total = lessons.reduce((n, l) => n + String(l.statement || '').length, 0);
  const now = nowIso();
  for (const raw of list) {
    let statement = String(raw == null ? '' : raw).trim().replace(/^-\s*/, '').replace(/\r?\n/g, ' ').replace(/\|/g, '/');
    if (!statement) continue;
    if (statement.length > MAX_LESSON_STATEMENT_CHARS) statement = statement.slice(0, MAX_LESSON_STATEMENT_CHARS) + '…';
    const dup = lessons.find(l => containment(l.statement, statement) >= LESSON_DUP_THRESHOLD);
    if (dup) {
      warnings.push('惯例已存在，跳过：' + statement.slice(0, 30));
      continue;
    }
    if (total + statement.length > MAX_LESSONS_TOTAL_CHARS) {
      warnings.push('lessons 超出体积预算，未写入：' + statement.slice(0, 30));
      continue;
    }
    lessons.push({
      id: nextLessonId(lessons), statement,
      scope: { project: true }, status: 'active',
      createdAt: now, lastUsedAt: now, hits: 0,
    });
    total += statement.length;
    added++;
  }
  if (added) writeJsonAtomic(lessonsPath(projectRoot), { schemaVersion: SCHEMA_VERSION, lessons });
  return added;
}

// 用 verdict ID 反查所属 change：修复/复核写回带 R<round>-<seq>，可据此自动归属，避免人工补录漏步
function resolveDraftOwner(projectRoot, draft) {
  const ids = ((draft && draft.delta && draft.delta.verdicts) || [])
    .map(v => String((v && v.id) || '').trim()).filter(Boolean);
  if (!ids.length) return null;
  const ordered = listChangesByRecent(projectRoot);
  const full = ordered.filter(c => ids.every(id => (c.findings || []).some(f => f.id === id)));
  if (!full.length) return null;
  if (full.length === 1) return full[0].changeId;
  // 同号 ID 可能跨 change 重复：按 baseSha、路径交集、最近使用时间消歧
  const draftPaths = new Set((draft.changedFiles || []).map(normPath));
  const scored = full.map((c, idx) => {
    const meta = c.meta || {};
    let score = 0;
    if (draft.baseSha && meta.baseSha === draft.baseSha) score += 8;
    const paths = new Set((c.findings || []).flatMap(f => (f.paths || []).map(normPath)));
    let overlap = 0;
    for (const p of draftPaths) if (paths.has(p)) overlap++;
    score += Math.min(overlap, 4);
    score += Math.max(0, 5 - idx);
    return { changeId: c.changeId, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0].score > scored[1].score ? scored[0].changeId : null;
}

function createDraft(projectRoot, manifest, delta, opts) {
  opts = opts || {};
  const res = (manifest && manifest.changeResolution) || { status: 'pending', reason: 'no-id', candidates: [] };
  const explicit = normalizeId(opts.changeId || '');
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const draftId = stamp + '-' + Math.random().toString(36).slice(2, 6);
  const draft = {
    schemaVersion: SCHEMA_VERSION,
    draftId,
    createdAt: nowIso(),
    status: res.status === 'resolved' || explicit ? 'resolved' : 'pending-confirm',
    targetChangeId: res.status === 'resolved' ? res.changeId : (explicit || null),
    derivedId: res.derivedId || (res.status === 'resolved' ? res.changeId : null),
    candidates: res.candidates || [],
    reason: explicit ? 'user' : (res.reason || null),
    branch: (manifest && manifest.branch) || '',
    baseRef: (manifest && manifest.baseRef) || '',
    baseSha: (manifest && manifest.baseSha) || '',
    changedFiles: ((manifest && manifest.files) || []).map(f => normPath(f.path)).filter(Boolean),
    delta: delta || {},
  };
  if (draft.status !== 'resolved') {
    const owner = resolveDraftOwner(projectRoot, draft);
    if (owner) {
      draft.status = 'resolved';
      draft.targetChangeId = owner;
      draft.derivedId = draft.derivedId || owner;
      draft.candidates = [];
      draft.reason = 'verdict-owner';
    }
  }
  writeJsonAtomic(draftFile(projectRoot, draftId), draft);
  return draft;
}

function readDraft(projectRoot, draftId) {
  // 新格式 drafts/<id>/draft.json；旧格式 drafts/<id>.json 只读兼容
  const d = readJson(draftFile(projectRoot, draftId), null);
  if (d) return d;
  return readJson(path.join(draftsRoot(projectRoot), draftId + '.json'), null);
}

function listDrafts(projectRoot) {
  const dir = draftsRoot(projectRoot);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    let d = readJson(path.join(dir, name, 'draft.json'), null);       // 新格式目录
    if (!d && name.endsWith('.json')) d = readJson(path.join(dir, name), null); // 旧格式平铺
    if (d && d.draftId) out.push(d);
  }
  return out;
}

function deleteDraft(projectRoot, draftId) {
  // 只删草稿文件，保留同目录的 rounds.js 供 migrateDraftReport 迁移
  try { fs.rmSync(draftFile(projectRoot, draftId), { force: true }); } catch (_) {}
}

function newChange(draft, changeId) {
  const now = nowIso();
  return {
    schemaVersion: SCHEMA_VERSION,
    changeId,
    meta: {
      branch: (draft && draft.branch) || '',
      aliases: [],
      baseRef: (draft && draft.baseRef) || '',
      baseSha: (draft && draft.baseSha) || '',
      createdAt: now,
      lastActivityAt: now,
    },
    round: 0,
    appliedDraftIds: [],
    findings: [],
  };
}

const LEVEL_RANK = { '🔴': 0, '🟡': 1, '🟢': 2, '💡': 3 };
function levelRank(level) { return level in LEVEL_RANK ? LEVEL_RANK[level] : 2; }

function nextSeqForRound(findings, round) {
  let max = 0;
  const re = new RegExp('^R' + round + '-(\\d+)$');
  for (const f of findings) {
    const m = String(f.id || '').match(re);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

function normalizePaths(n) {
  let raw = [];
  if (Array.isArray(n.paths)) raw = n.paths;
  else if (n.paths) raw = [n.paths];
  if (n.path) raw.push(n.path);
  const out = [];
  for (const p of raw) {
    const x = normPath(p);
    if (x && !out.includes(x)) out.push(x);
  }
  return out;
}

// 写回完成后的台账统计行（供报告「说明简介」末尾原样追加）
function ledgerSummaryLine(change) {
  const findings = (change && change.findings) || [];
  const open = findings.filter(f => f.status === 'open').length;
  const fixed = findings.filter(f => f.status === 'resolved' || f.status === 'closed').length;
  const ignored = findings.filter(f => f.status === 'decided' || f.status === 'invalid').length;
  return `当前变更：${(change && change.changeId) || ''}，共 ${findings.length} 个问题，未决 ${open}，已修复 ${fixed}，忽略 ${ignored}`;
}

function commitDraft(projectRoot, draft, opts) {
  opts = opts || {};
  const warnings = [];
  const targetRaw = opts.changeId || draft.targetChangeId || draft.derivedId;
  if (!targetRaw) throw new Error('草稿缺少目标 change 标识');
  const changeId = normalizeId(targetRaw);
  if (!changeId) throw new Error('目标 change 标识无效：' + targetRaw);

  let change = readChange(projectRoot, changeId);
  let created = false;
  if (!change) { change = newChange(draft, changeId); created = true; }

  const already = Array.isArray(change.appliedDraftIds) && change.appliedDraftIds.includes(draft.draftId);
  if (already) {
    deleteDraft(projectRoot, draft.draftId);
    return { status: 'committed', alreadyApplied: true, changeId, round: change.round, newCount: 0, reopened: 0, dupSkipped: 0, verdictsApplied: 0, lessonsAdded: 0, newItems: [], warnings, ledgerSummary: ledgerSummaryLine(change) };
  }

  // 只有新增发现才推进轮次；纯判定（修复/复核/忽略）记在当前轮
  const delta = draft.delta || {};
  const hasNew = Array.isArray(delta.new) && delta.new.length > 0;
  const round = created ? 1 : (Number(change.round) || 0) + (hasNew ? 1 : 0);
  const now = nowIso();
  if (!change.meta) change.meta = {};
  if (draft.branch) {
    if (!change.meta.branch) change.meta.branch = draft.branch;
    else if (change.meta.branch !== draft.branch) addAlias(change.meta, draft.branch);
  }
  if (draft.derivedId && normalizeId(draft.derivedId) !== changeId) addAlias(change.meta, draft.derivedId);
  if (draft.branch && normalizeId(draft.branch) !== changeId) addAlias(change.meta, draft.branch);
  if (draft.baseRef) change.meta.baseRef = draft.baseRef;
  if (draft.baseSha) change.meta.baseSha = draft.baseSha;
  if (!change.meta.createdAt) change.meta.createdAt = now;
  change.meta.lastActivityAt = now;

  const findings = Array.isArray(change.findings) ? change.findings : (change.findings = []);

  // 1) verdicts：按 ID 迁移状态（resolved=修复待复核，closed=复核通过，reopen=复核失败回归）
  let verdictsApplied = 0;
  const resolvedThisRound = new Set();
  for (const v of delta.verdicts || []) {
    const f = findings.find(x => x.id === v.id);
    if (!f) { warnings.push('verdict ' + v.id + ' 未找到'); continue; }
    const st = String(v.status || '');
    const note = String(v.reason || '');
    if (st === 'resolved') {
      f.status = 'resolved'; f.resolvedRound = round; f.closedRound = null; f.lastSeenRound = round;
      if (note) f.reason = note;
      resolvedThisRound.add(f.id);
    } else if (st === 'closed') {
      f.status = 'closed'; f.closedRound = round; f.lastSeenRound = round;
      if (note) f.reason = note;
    } else if (st === 'reopen') {
      f.status = 'open'; f.resolvedRound = null; f.closedRound = null; f.lastSeenRound = round;
      f.regressionOf = f.regressionOf || f.id;
      f.regressionCount = (f.regressionCount || 0) + 1;
      if (note) f.reason = note;
    } else if (st === 'decided') {
      f.status = 'decided'; f.reason = String(note || f.reason || '（无理由）'); f.resolvedRound = round; f.lastSeenRound = round;
    } else if (st === 'invalid') {
      f.status = 'invalid'; f.resolvedRound = round; f.lastSeenRound = round;
      if (note) f.reason = note;
    } else if (st === 'still') {
      if (f.status === 'open') f.lastSeenRound = round;
    } else {
      warnings.push('verdict ' + v.id + ' 状态未知：' + st);
      continue;
    }
    verdictsApplied++;
  }

  // 2) new：按级别重排（同级稳定保序）后去重 / 回归重开 / 追加；该顺序即报告与台账的唯一编号来源
  let added = 0;
  let reopened = 0;
  let dupSkipped = 0;
  const newItems = [];
  let seq = nextSeqForRound(findings, round);
  const orderedNew = (delta.new || []).slice().sort((a, b) => levelRank(a && a.level) - levelRank(b && b.level));
  for (const n of orderedNew) {
    const title = String(n.title || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim().slice(0, 300);
    if (!title) { warnings.push('发现标题为空，跳过'); continue; }
    const paths = normalizePaths(n);
    const level = ['🔴', '🟡', '🟢', '💡'].includes(n.level) ? n.level : '🟢';

    const matches = f => samePathSet(f.paths, paths) && titleSimilar(f.title, title);
    const openOrDecided = findings.find(f => (f.status === 'open' || f.status === 'decided') && matches(f));
    if (openOrDecided) {
      dupSkipped++;
      warnings.push('重复发现已跳过：' + title.slice(0, 30) + '（命中 ' + openOrDecided.id + '）');
      newItems.push({ id: openOrDecided.id, level, title, result: 'duplicate' });
      continue;
    }
    const justResolved = findings.find(f => resolvedThisRound.has(f.id) && matches(f));
    if (justResolved) {
      dupSkipped++;
      warnings.push('与刚标记已修复的问题重复，跳过：' + title.slice(0, 30) + '（命中 ' + justResolved.id + '）');
      newItems.push({ id: justResolved.id, level, title, result: 'duplicate' });
      continue;
    }
    const resolvedMatch = findings.find(f => (f.status === 'resolved' || f.status === 'closed') && matches(f));
    if (resolvedMatch) {
      resolvedMatch.status = 'open';
      resolvedMatch.level = level;
      resolvedMatch.title = title;
      resolvedMatch.paths = paths;
      resolvedMatch.resolvedRound = null;
      resolvedMatch.closedRound = null;
      resolvedMatch.lastSeenRound = round;
      resolvedMatch.regressionOf = resolvedMatch.regressionOf || resolvedMatch.id;
      resolvedMatch.regressionCount = (resolvedMatch.regressionCount || 0) + 1;
      reopened++;
      newItems.push({ id: resolvedMatch.id, level, title, result: 'reopened' });
      continue;
    }
    seq++;
    const newId = 'R' + round + '-' + seq;
    findings.push({
      id: newId,
      level, title, paths,
      status: 'open',
      reason: null,
      createdRound: round,
      lastSeenRound: round,
      resolvedRound: null,
      closedRound: null,
      regressionOf: null,
      regressionCount: 0,
    });
    newItems.push({ id: newId, level, title, result: 'created' });
    added++;
  }

  // 3) lessons
  const lessonsAdded = applyLessons(projectRoot, delta.lessons, warnings);

  change.round = round;
  if (!Array.isArray(change.appliedDraftIds)) change.appliedDraftIds = [];
  change.appliedDraftIds.push(draft.draftId);
  if (change.appliedDraftIds.length > MAX_APPLIED_DRAFTS) {
    change.appliedDraftIds = change.appliedDraftIds.slice(-MAX_APPLIED_DRAFTS);
  }
  saveChange(projectRoot, change);
  deleteDraft(projectRoot, draft.draftId);
  return {
    status: 'committed', changeId, round, created, alreadyApplied: false,
    newCount: added, reopened, dupSkipped, verdictsApplied, lessonsAdded, newItems, warnings,
    ledgerSummary: ledgerSummaryLine(change),
  };
}

function dropDraft(projectRoot, draftId) {
  const d = readDraft(projectRoot, draftId);
  deleteDraft(projectRoot, draftId);
  return { status: 'dropped', draftId, existed: !!d };
}

function recoverDrafts(projectRoot) {
  const warnings = [];
  const now = Date.now();
  for (const d of listDrafts(projectRoot)) {
    try {
      if (d.status === 'resolved' && (d.targetChangeId || d.derivedId)) {
        const r = commitDraft(projectRoot, d, {});
        warnings.push('已自动补写草稿 ' + d.draftId + ' 到 ' + r.changeId + '（第 ' + r.round + ' 轮）');
      } else {
        const ts = Date.parse(d.createdAt || '');
        if (Number.isFinite(ts) && now - ts > DRAFT_TTL_MS) {
          deleteDraft(projectRoot, d.draftId);
          warnings.push('已清理过期草稿 ' + d.draftId);
        }
      }
    } catch (e) {
      warnings.push('草稿 ' + d.draftId + ' 自动补写失败：' + e.message);
    }
  }
  return warnings;
}

module.exports = {
  SCHEMA_VERSION,
  SCHEMA: { DRAFT_TTL_MS, MAX_APPLIED_DRAFTS },
  reviewRoot, changesRoot, draftsRoot, lessonsPath, changeFile, draftFile,
  normalizeId, deriveIdFromBranch, ticketOf, resolveChange,
  readChange, listChanges, listChangesByRecent, saveChange, listDrafts, readDraft, deleteDraft,
  createDraft, commitDraft, dropDraft, recoverDrafts, suggestedChangeId, buildPendingNotice,
  buildFindingsExcerpt, buildLessonsExcerpt, readLessons, applyLessons,
  parseChangeState, STATE_PREFIX, VIEW_TEMPLATE,
  normPath, levelRank,
};
