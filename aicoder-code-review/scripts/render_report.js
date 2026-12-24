#!/usr/bin/env node
'use strict';

// 报告渲染：生成 HTML 片段，数据分散到各 change/draft 的 rounds.js，
// 维护唯一外壳 reports/index.html 与唯一清单 reports/index.js（currentKey + items）。
// 由 finalize.js 以模块方式调用，不解析 Markdown、不读子代理回执文本。

const fs = require('fs');
const path = require('path');
const vm = require('vm');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function todayIso() { return new Date().toISOString().slice(0, 10); }

function reviewRoot(projectRoot) { return path.join(projectRoot, '.aicoder', 'code-review'); }
function reportsDir(projectRoot) { return path.join(reviewRoot(projectRoot), 'reports'); }
function indexHtmlPath(projectRoot) { return path.join(reportsDir(projectRoot), 'index.html'); }
function indexPath(projectRoot) { return path.join(reportsDir(projectRoot), 'index.js'); }

// 报告数据目录：committed → changes/<changeId>，pending → drafts/<draftId>
function roundsPathFor(projectRoot, kind, id) {
  const sub = kind === 'draft' ? 'drafts' : 'changes';
  return path.join(reviewRoot(projectRoot), sub, id, 'rounds.js');
}
// 相对 reports/ 目录的路径（index.html 在 reports/ 下动态加载）
function relFromReports(projectRoot, file) {
  const r = path.relative(reportsDir(projectRoot), file).replace(/\\/g, '/');
  return r.startsWith('.') ? r : './' + r;
}

function evalWindow(file, key, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    const sandbox = { window: {} };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox);
    const v = sandbox.window[key];
    return v === undefined ? fallback : v;
  } catch (_) { return fallback; }
}

function readRounds(file) {
  const v = evalWindow(file, '__REVIEW_ROUNDS__', []);
  return Array.isArray(v) ? v : [];
}
function writeRounds(file, rounds) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify(rounds).replace(/<\/script/gi, '<\\/script');
  fs.writeFileSync(file, 'window.__REVIEW_ROUNDS__ = ' + payload + ';\n', 'utf8');
}
function readIndex(projectRoot) {
  const v = evalWindow(indexPath(projectRoot), '__REPORT_INDEX__', null);
  if (!v || !Array.isArray(v.items)) return { currentKey: null, items: [] };
  return v;
}
function writeIndex(projectRoot, idx) {
  fs.mkdirSync(reportsDir(projectRoot), { recursive: true });
  const payload = JSON.stringify(idx).replace(/<\/script/gi, '<\\/script');
  fs.writeFileSync(indexPath(projectRoot), 'window.__REPORT_INDEX__ = ' + payload + ';\n', 'utf8');
}

// 锚点 起始行:结束行:相对路径 → path 与 Lxx-yy 分开展示
function parseAnchor(anchor, fallbackFile) {
  const a = String(anchor || '');
  const m = a.match(/^(\d+):(\d+):(.+)$/);
  if (m) return { path: m[3], start: Number(m[1]), end: Number(m[2]) };
  return { path: String(fallbackFile || a), start: null, end: null };
}
function linesLabel(start, end) {
  if (start == null || isNaN(start)) return '';
  return (end == null || isNaN(end) || Number(end) === Number(start))
    ? ('L' + start) : ('L' + start + '-' + end);
}
function chipsHtml(f) {
  const info = parseAnchor(f.anchor, f.file);
  let html = '';
  if (info.path) html += '<span class="chip path" title="' + esc(info.path) + '">' + esc(info.path) + '</span>';
  const ll = linesLabel(info.start, info.end);
  if (ll) html += '<span class="chip lines" title="' + esc(ll) + '">' + esc(ll) + '</span>';
  return html;
}
function splitCodeLines(text) {
  const s = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  const lines = s.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
function codeLinesHtml(text, startNo) {
  const lines = splitCodeLines(text);
  const base = Number.isFinite(startNo) ? startNo : 1;
  const out = ['<div class="code-lines">'];
  for (let i = 0; i < lines.length; i++) {
    out.push('<div class="cl"><span class="ln">' + (base + i) + '</span><span class="tx">' + esc(lines[i]) + '</span></div>');
  }
  out.push('</div>');
  return out.join('');
}
function fileNameOf(f) {
  if (f && f.file) return String(f.file);
  const info = parseAnchor(f && f.anchor, '');
  return String(info.path || '').split('/').pop();
}
function findingHtml(f) {
  const out = [];
  const fid = f.id || '';
  const info = parseAnchor(f.anchor, f.file);
  out.push('<details class="finding" open data-fid="' + esc(fid)
    + '" data-no="' + esc(f.no == null ? '' : f.no) + '" data-level="' + esc(f.level || '') + '">');
  out.push('<summary class="finding-summary">'
    + '<span class="finding-no">' + esc(f.no) + '</span>'
    + '<span class="status-slot" data-status-fid="' + esc(fid) + '"></span>'
    + '<span class="finding-title">' + esc(f.title) + '</span>'
    + '</summary>');
  out.push('<div class="finding-body">');
  const chips = chipsHtml(f);
  if (chips) out.push('<div class="finding-meta">' + chips + '</div>');
  if (f.impact) out.push('<p class="finding-impact"><span class="lbl">问题说明：</span>' + esc(f.impact) + '</p>');
  if (f.snippet) {
    out.push('<div class="code-block"><div class="code-label">源码</div>'
      + codeLinesHtml(f.snippet, info.start) + '</div>');
  }
  if (f.fix && f.fix.code) {
    out.push('<div class="code-block"><div class="code-label">推荐修复代码</div>'
      + codeLinesHtml(f.fix.code, 1) + '</div>');
  }
  if (f.controversy) out.push('<p class="finding-controversy"><span class="lbl">争议：</span>' + esc(f.controversy) + '</p>');
  out.push('<div class="feedback" data-fid="' + esc(fid) + '"></div>');
  out.push('</div></details>');
  return out.join('\n');
}

function buildHtml(d) {
  const out = [];
  out.push('<h1>说明简介</h1>');
  if (d.summary) out.push('<p>' + esc(d.summary) + '</p>');
  if (d.overall) out.push('<p>' + esc(d.overall) + '</p>');
  if (d.controversy) out.push('<p>需先讨论：' + esc(d.controversy) + '</p>');
  if (d.ledgerSummary) out.push('<p>' + esc(d.ledgerSummary) + '</p>');
  if (Array.isArray(d.warnings) && d.warnings.length) {
    out.push('<p class="warn">提示：' + esc(d.warnings.join('；')) + '</p>');
  }

  const sections = [['🔴', '阻塞'], ['🟡', '严重'], ['🟢', '一般'], ['💡', '建议']];
  const findings = Array.isArray(d.findings) ? d.findings : [];

  out.push('<h1>结论汇总</h1>');
  out.push('<p>评审结论：' + esc(d.conclusion || '') + '</p>');

  out.push('<h1>问题列表</h1>');
  if (findings.length) {
    out.push('<div class="list-tools">'
      + '<button type="button" class="tool-btn" data-list-act="expand">全部展开</button>'
      + '<button type="button" class="tool-btn" data-list-act="collapse">全部收起</button>'
      + '<label class="filter-wrap">决策状态 <select class="status-filter">'
      + '<option value="">全部</option>'
      + '<option value="pending">待定</option>'
      + '<option value="fix">修复</option>'
      + '<option value="ignore">忽略</option>'
      + '</select></label>'
      + '</div>');
  }

  for (const [level, name] of sections) {
    const items = findings.filter(f => f && f.level === level);
    const lvlDecisions = function (pending) {
      return '<span class="lvl-decisions">'
        + '<span class="lvl-decision" data-lvl-decision="pending">待定 ' + pending + '</span>'
        + '<span class="lvl-decision" data-lvl-decision="fix">修复 0</span>'
        + '<span class="lvl-decision" data-lvl-decision="ignore">忽略 0</span>'
        + '</span>';
    };
    if (!items.length) {
      out.push('<div class="lvl-details lvl-empty" data-level="' + esc(level) + '"><div class="lvl-summary static"><span class="lvl-name">'
        + esc(level) + ' ' + esc(name) + '</span><span class="lvl-count zero">0 项</span>' + lvlDecisions(0) + '</div></div>');
      continue;
    }
    out.push('<details class="lvl-details" data-level="' + esc(level) + '" open>');
    out.push('<summary class="lvl-summary"><span class="lvl-name">' + esc(level) + ' ' + esc(name)
      + '</span><span class="lvl-count nonzero">' + items.length + ' 项</span>' + lvlDecisions(items.length) + '</summary>');
    out.push('<div class="lvl-items">');
    for (const f of items) out.push(findingHtml(f));
    out.push('</div></details>');
  }

  // 问题表格由悬浮按钮打开；放入 template 供 index.html 复制进弹窗
  out.push('<template id="summary-table-tpl">');
  out.push('<table class="summary-table"><thead><tr><th>编号</th><th>级别</th><th>决策状态</th><th>文件</th><th>问题</th></tr></thead><tbody>');
  if (!findings.length) {
    out.push('<tr><td colspan="5">无</td></tr>');
  } else {
    for (const f of findings) {
      out.push('<tr data-fid="' + esc(f.id || '') + '"><td>' + esc(f.no) + '</td><td>' + esc(f.level)
        + '</td><td><span class="status-slot" data-status-fid="' + esc(f.id || '') + '"></span></td><td>'
        + '<span class="chip file">' + esc(fileNameOf(f)) + '</span></td><td>' + esc(f.title) + '</td></tr>');
    }
  }
  out.push('</tbody></table></template>');
  return out.join('\n');
}
// opts: { projectRoot, skillRoot, indexKey, kind('change'|'draft'), id, round,
//        summary, conclusion, overall, controversy, findings, warnings, ledgerSummary }
function renderReport(opts) {
  const o = opts || {};
  const projectRoot = o.projectRoot || process.cwd();
  const skillRoot = o.skillRoot || path.resolve(__dirname, '..');
  const kind = o.kind === 'draft' ? 'draft' : 'change';
  const id = String(o.id || 'report').replace(/[^A-Za-z0-9._-]/g, '-');
  const indexKey = String(o.indexKey || id);
  const round = o.round == null ? null : Number(o.round);
  const roundsPath = roundsPathFor(projectRoot, kind, id);

  // 唯一外壳，只创建一次
  const ep = indexHtmlPath(projectRoot);
  const tpl = fs.readFileSync(path.join(skillRoot, 'assets', 'index.html'), 'utf8');
  if (!fs.existsSync(ep) || fs.readFileSync(ep, 'utf8') !== tpl) {
    fs.mkdirSync(reportsDir(projectRoot), { recursive: true });
    fs.writeFileSync(ep, tpl, 'utf8');
  }

  const html = buildHtml({
    summary: o.summary, overall: o.overall, controversy: o.controversy,
    conclusion: o.conclusion, ledgerSummary: o.ledgerSummary, warnings: o.warnings,
    findings: o.findings || [],
  });
  const roundItem = {
    key: indexKey, round, date: todayIso(),
    changeId: kind === 'change' ? id : null,
    summary: o.summary || '', conclusion: o.conclusion || '', html,
  };
  let rounds = readRounds(roundsPath).filter(r => !(r && r.key === indexKey));
  rounds.push(roundItem);
  rounds.sort((a, b) => (b.round == null ? Number.MAX_SAFE_INTEGER : b.round)
    - (a.round == null ? Number.MAX_SAFE_INTEGER : a.round));
  writeRounds(roundsPath, rounds);

  // 清单：追加/更新本轮条目，currentKey 指向本轮
  const idx = readIndex(projectRoot);
  const label = kind === 'change'
    ? (id + ' · ' + (round == null ? '待确认' : '第 ' + round + ' 轮'))
    : (id + ' · 待确认');
  const item = {
    key: indexKey, kind, label, date: roundItem.date,
    rounds: relFromReports(projectRoot, roundsPath),
    state: kind === 'change' ? relFromReports(projectRoot, path.join(reviewRoot(projectRoot), 'changes', id, 'review.js')) : null,
  };
  idx.items = (idx.items || []).filter(i => !(i && i.key === indexKey));
  idx.items.push(item);
  idx.currentKey = indexKey;
  writeIndex(projectRoot, idx);

  return { htmlPath: ep, roundsPath, indexPath: indexPath(projectRoot), indexKey, html };
}

// 补录成功后：把草稿的 rounds 迁到 change、更新清单条目并删除草稿目录。
function migrateDraftReport(projectRoot, draftId, changeId, round) {
  const from = roundsPathFor(projectRoot, 'draft', draftId);
  const to = roundsPathFor(projectRoot, 'change', changeId);
  const entries = readRounds(from);
  const newKey = changeId + '-r' + (round == null ? 1 : round);
  if (entries.length) {
    const migrated = entries.map(e => Object.assign({}, e, {
      key: newKey, round: round == null ? e.round : Number(round), changeId,
    }));
    let target = readRounds(to).filter(x => x.key !== newKey);
    target = target.concat(migrated);
    target.sort((a, b) => (b.round == null ? Number.MAX_SAFE_INTEGER : b.round)
      - (a.round == null ? Number.MAX_SAFE_INTEGER : a.round));
    writeRounds(to, target);
  }
  const idx = readIndex(projectRoot);
  const state = relFromReports(projectRoot, path.join(reviewRoot(projectRoot), 'changes', changeId, 'review.js'));
  idx.items = (idx.items || []).map(i => i && i.key === draftId ? {
    key: newKey, kind: 'change',
    label: changeId + ' · ' + (round == null ? '待确认' : '第 ' + round + ' 轮'),
    date: todayIso(), rounds: relFromReports(projectRoot, to), state,
  } : i);
  if (idx.currentKey === draftId) idx.currentKey = newKey;
  writeIndex(projectRoot, idx);
  try { fs.rmSync(path.dirname(from), { recursive: true, force: true }); } catch (_) {}
}

module.exports = {
  renderReport, migrateDraftReport, reportsDir, indexHtmlPath, indexPath, roundsPathFor,
  readIndex, writeIndex, readRounds, writeRounds, buildHtml, esc,
};

if (require.main === module) {
  process.stdout.write('用法：由 finalize.js 调用；本脚本不单独执行。\n');
}