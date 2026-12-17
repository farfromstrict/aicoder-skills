#!/usr/bin/env node
'use strict';

// 审查收尾编排（步骤 5）：校验子代理 findings → 合并主会话决策 → review_store 写台账
// → 用回执 newItems 定编号 → render_report 生成 HTML → stdout brief。
//
// 用法: node finalize.js <uid> - [--change <id>] <<'EOF' ...decision JSON... EOF
//   decision: { groups:[{keep,merge:[],title?,controversy?}], drop:[], overall, controversy,
//               verdicts:[{id,status,reason?}], lessons:[] }
//
// stdout 一行 JSON brief；错误写 stderr 并 exit 1。

const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./review_store');
const { validate } = require('./validate_findings');
const { renderReport } = require('./render_report');

function die(msg) { process.stderr.write('ERROR: ' + msg + '\n'); process.exit(1); }
function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

const args = process.argv.slice(2);
const uid = args[0];
const deltaArg = args[1];
if (!uid || deltaArg !== '-') die('用法: node finalize.js <uid> - [--change <id>]');
const changeIdx = args.indexOf('--change');
const explicitChange = changeIdx >= 0 ? (args[changeIdx + 1] || '') : '';

const workDir = path.join(os.tmpdir(), 'review-prep-' + uid);
const manifestPath = path.join(workDir, 'manifest.json');
let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
catch (e) { die('manifest 读取失败: ' + e.message); }
const projectRoot = manifest.projectRoot || process.cwd();
const skillRoot = path.resolve(__dirname, '..');

let decision;
try { decision = JSON.parse(fs.readFileSync(0, 'utf8')); }
catch (e) { die('decision JSON 解析失败: ' + e.message); }
if (!decision || typeof decision !== 'object') die('decision 必须是 JSON 对象');

const warnings = [];
if (Array.isArray(manifest.recoveryWarnings)) warnings.push(...manifest.recoveryWarnings);

// ---- 1. 读并校验 findings 文件（坏文件按零发现跳过 + warning） ----
const findingsDir = manifest.findingsDir || path.join(workDir, 'findings');
const allFindings = [];        // { ref, agent, ...finding }
const allLessons = [];
const allOveralls = [];
let files = [];
try { files = fs.readdirSync(findingsDir).filter(f => f.endsWith('.json')).sort(); }
catch (_) { warnings.push('findings 目录不可读，按无发现处理'); }

for (const file of files) {
  const fp = path.join(findingsDir, file);
  let obj;
  try { obj = JSON.parse(fs.readFileSync(fp, 'utf8')); }
  catch (e) { warnings.push('findings 跳过（JSON 解析失败 ' + file + '）：' + e.message); continue; }
  const errs = validate(obj);
  if (errs.length) {
    warnings.push('findings 跳过（校验失败 ' + file + '）：' + errs[0]);
    continue;
  }
  const agent = String(obj.agent || file.replace(/\.json$/, ''));
  if (typeof obj.overall === 'string' && obj.overall.trim()) allOveralls.push(obj.overall.trim());
  if (Array.isArray(obj.lessons)) for (const l of obj.lessons) if (typeof l === 'string' && l.trim()) allLessons.push(l.trim());
  for (const f of obj.findings) {
    const baseRef = String(f.id);
    const ref = allFindings.some(x => x.ref === baseRef) ? agent + '-' + baseRef : baseRef;
    allFindings.push(Object.assign({}, f, { ref, agent }));
  }
}
const byRef = new Map(allFindings.map(f => [f.ref, f]));

// ---- 2. 合并决策：groups（keep + merge）→ 保留项；drop → 丢弃；未提及项自动保留 ----
const claimed = new Set();
const drop = new Set(Array.isArray(decision.drop) ? decision.drop.map(String) : []);
const items = [];
function itemFromRef(ref, group) {
  const rep = byRef.get(ref);
  if (!rep) { warnings.push('决策引用了不存在的发现：' + ref); return null; }
  const merges = [];
  for (const m of (group && Array.isArray(group.merge) ? group.merge : [])) {
    const mm = byRef.get(String(m));
    if (mm) { merges.push(mm); claimed.add(String(m)); }
    else warnings.push('决策 merge 引用了不存在的发现：' + m);
  }
  const controversy = (group && group.controversy) || rep.controversy
    || (merges.find(m => m.controversy) || {}).controversy || '';
  return {
    ref,
    refs: [ref, ...merges.map(m => m.ref)],
    level: rep.level,
    title: (group && typeof group.title === 'string' && group.title.trim()) ? group.title.trim() : rep.title,
    anchor: rep.anchor || '',
    snippet: rep.snippet || '',
    impact: [rep.impact, ...merges.map(m => m.impact)].filter(Boolean).join(' '),
    fix: rep.fix && typeof rep.fix === 'object' ? rep.fix : { lang: '', code: '' },
    controversy,
    agent: rep.agent,
  };
}
for (const g of (Array.isArray(decision.groups) ? decision.groups : [])) {
  if (!g || !g.keep) continue;
  const ref = String(g.keep);
  if (drop.has(ref)) continue;
  if (claimed.has(ref)) { warnings.push('决策重复引用发现：' + ref); continue; }
  claimed.add(ref);
  const item = itemFromRef(ref, g);
  if (item) items.push(item);
}
// 未被 groups/drop 覆盖的发现自动保留，避免静默丢失
if (Array.isArray(decision.groups)) {
  for (const f of allFindings) {
    if (claimed.has(f.ref) || drop.has(f.ref)) continue;
    claimed.add(f.ref);
    const item = itemFromRef(f.ref, null);
    if (item) items.push(item);
  }
} else {
  // 没有 groups：按子代理全部发现保留（去掉 drop）
  for (const f of allFindings) {
    if (drop.has(f.ref)) continue;
    const item = itemFromRef(f.ref, null);
    if (item) items.push(item);
  }
}

// 与 review_store.commitDraft 相同的级别稳定排序（单一来源：store.levelRank）
items.sort((a, b) => store.levelRank(a.level) - store.levelRank(b.level));

// ---- 3. 构造 delta 并写台账 ----
function pathOf(anchor) {
  const parts = String(anchor || '').split(':');
  return parts.length >= 3 ? parts.slice(2).join(':') : '';
}
const delta = {
  new: items.map(it => ({ level: it.level, title: it.title, path: pathOf(it.anchor) })),
  verdicts: Array.isArray(decision.verdicts) ? decision.verdicts : [],
  lessons: [...allLessons, ...(Array.isArray(decision.lessons) ? decision.lessons : [])],
};

let draft;
try {
  draft = store.createDraft(projectRoot, manifest, delta, { changeId: explicitChange });
} catch (e) { die('草稿写入失败: ' + e.message); }

let status = 'pendingConfirm';
let changeId = null;
let round = null;
let notice = '';
let ledgerSummary = '';
let numbering = [];

const baseNumbering = items.map((it, i) => ({
  no: i + 1,
  id: it.ref,
  level: it.level,
  title: it.title,
  file: pathOf(it.anchor).split('/').pop() || '',
}));

if (draft.status === 'resolved') {
  try {
    const receipt = store.commitDraft(projectRoot, draft, { changeId: draft.targetChangeId });
    status = 'committed';
    changeId = receipt.changeId;
    round = receipt.round;
    ledgerSummary = receipt.ledgerSummary || '';
    if (Array.isArray(receipt.warnings)) warnings.push(...receipt.warnings);
    numbering = receipt.newItems.map((ni, i) => {
      const it = items[i] || {};
      return {
        no: i + 1, id: ni.id, level: ni.level, title: ni.title,
        file: pathOf(it.anchor).split('/').pop() || '',
      };
    });
  } catch (e) {
    status = 'pendingRetry';
    changeId = draft.targetChangeId || null;
    warnings.push('自动写回失败，草稿保留，下次运行重试：' + e.message);
    numbering = baseNumbering;
  }
} else {
  numbering = baseNumbering;
  try { notice = store.buildPendingNotice(projectRoot, manifest, draft); }
  catch (e) { warnings.push('待确认提示生成失败：' + e.message); }
}

// ---- 4. 结论与编号详情 ----
const levels = numbering.map(n => n.level);
const controversy = (typeof decision.controversy === 'string' && decision.controversy.trim())
  ? decision.controversy.trim()
  : (items.find(it => it.controversy) || {}).controversy || '';
let conclusion;
if (levels.includes('🔴')) conclusion = '必须修改';
else if (controversy) conclusion = '需先讨论';
else if (levels.length) conclusion = '建议修改';
else conclusion = '通过';

const overall = (typeof decision.overall === 'string' && decision.overall.trim())
  ? decision.overall.trim()
  : allOveralls.join(' ');

const reportFindings = numbering.map((n, i) => {
  const it = items[i] || {};
  return {
    no: n.no, id: n.id, level: n.level, title: n.title, file: n.file,
    anchor: it.anchor || '', snippet: it.snippet || '', impact: it.impact || '',
    fix: it.fix || { lang: '', code: '' }, controversy: it.controversy || '',
  };
});

// ---- 5. 渲染 HTML ----
// committed / pendingRetry 有 changeId → 数据放 changes/<id>；pendingConfirm 放 drafts/<draftId>
const hasChange = !!(status === 'committed' || (status === 'pendingRetry' && changeId));
const kind = hasChange ? 'change' : 'draft';
const reportId = hasChange ? changeId : draft.draftId;
const entryKey = status === 'committed' ? (changeId + '-r' + round) : draft.draftId;
let htmlPath = null;
try {
  const rendered = renderReport({
    projectRoot, skillRoot,
    entryKey, kind, id: reportId, round: status === 'committed' ? round : null,
    summary: manifest.summary || '', conclusion, overall, controversy,
    findings: reportFindings, warnings, ledgerSummary,
  });
  htmlPath = rendered.htmlPath;
} catch (e) {
  warnings.push('HTML 渲染失败：' + e.message);
}

out({
  status, changeId, round, draftId: draft && draft.draftId,
  numbering, conclusion, overall, controversy,
  htmlPath, htmlUrl: htmlPath ? ('file:///' + htmlPath.replace(/\\/g, '/')) : null,
  notice, warnings, ledgerSummary,
  newCount: items.length,
});
