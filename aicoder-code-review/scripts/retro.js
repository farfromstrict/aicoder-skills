#!/usr/bin/env node
'use strict';

// 复盘与规则提炼：只读汇总台账（changes/*/review.js）与现有 rules；用户确认后追加项目规则。
// 用法：
//   node retro.js summarize [--change "<id>"] [--all]
//   node retro.js add-rules - <<'EOF' {"rules":[{"file":"java.md","text":"- ..."}]} EOF
// stdout：summarize 输出 JSON；add-rules 输出一行 JSON 回执；错误写 stderr 并 exit 1。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const store = require('./review_store');

const args = process.argv.slice(2);
const cmd = args[0];
const projectRoot = process.cwd();

function die(msg) { process.stderr.write('ERROR: ' + msg + '\n'); process.exit(1); }
function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
const DEFAULT_RULE_FILE = 'general.md';
function rulesDir() { return path.join(store.reviewRoot(projectRoot), 'rules'); }

function readRulesFrom(dir, level) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f => ({
    level,
    file: f,
    content: fs.readFileSync(path.join(dir, f), 'utf8'),
  }));
}
function readRules() {
  return [
    ...readRulesFrom(rulesDir(), 'project'),
    ...readRulesFrom(path.join(__dirname, '..', 'references', 'rules'), 'user'),
  ];
}

function gitBranch() {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (_) { return ''; }
}

function summarize() {
  const allFlag = args.includes('--all');
  const ci = args.indexOf('--change');
  const changeArg = ci >= 0 ? (args[ci + 1] || '') : '';
  const all = store.listChangesByRecent(projectRoot);
  let selected = [];
  if (allFlag) {
    selected = all;
  } else if (changeArg) {
    const id = store.normalizeId(changeArg);
    const hit = all.find(c => c.changeId === id);
    if (!hit) die('未找到 change：' + changeArg + '；已有：' + (all.map(c => c.changeId).join(', ') || '无'));
    selected = [hit];
  } else if (all.length) {
    const branch = gitBranch();
    const derived = branch ? store.deriveIdFromBranch(branch) : null;
    let hit = (derived && all.find(c => c.changeId === derived))
      || (branch && all.find(c => c.meta && c.meta.branch === branch)) || null;
    if (!hit && all.length === 1) hit = all[0];
    if (!hit) die('未找到当前分支对应 change（分支：' + (branch || '无') + '）；请指定 --change <id> 或 --all；已有：' + all.map(c => c.changeId).join(', '));
    selected = [hit];
  }

  const changes = selected.map(c => {
    const list = Array.isArray(c.findings) ? c.findings : [];
    const counts = { total: list.length, open: 0, resolved: 0, closed: 0, decided: 0, invalid: 0 };
    for (const f of list) if (counts[f.status] != null) counts[f.status]++;
    return {
      changeId: c.changeId,
      branch: (c.meta && c.meta.branch) || '',
      baseRef: (c.meta && c.meta.baseRef) || '',
      baseSha: (c.meta && c.meta.baseSha) || '',
      round: c.round || 0,
      createdAt: (c.meta && c.meta.createdAt) || null,
      lastActivityAt: (c.meta && c.meta.lastActivityAt) || null,
      counts,
      lessons: Array.isArray(c.lessons) ? c.lessons : [],
      findings: list.map(f => ({
        id: f.id, level: f.level, title: f.title, paths: f.paths || [],
        status: f.status, reason: f.reason || null,
        createdRound: f.createdRound == null ? null : f.createdRound,
        lastSeenRound: f.lastSeenRound == null ? null : f.lastSeenRound,
        resolvedRound: f.resolvedRound == null ? null : f.resolvedRound,
        closedRound: f.closedRound == null ? null : f.closedRound,
        regressionOf: f.regressionOf || null,
        regressionCount: f.regressionCount || 0,
      })),
    };
  });
  out({ status: 'ok', projectRoot, changes, rules: readRules() });
}

function sanitizeRuleFile(raw) {
  let f = path.basename(String(raw || DEFAULT_RULE_FILE).trim() || DEFAULT_RULE_FILE);
  f = f.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  if (!f) f = DEFAULT_RULE_FILE;
  if (!/\.md$/i.test(f)) f += '.md';
  return f;
}

function addRules() {
  const fileArg = args[1];
  if (!fileArg) die('usage: node retro.js add-rules <rulesJsonFile|->');
  let text;
  try { text = fileArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(fileArg, 'utf8'); }
  catch (e) { die('规则 JSON 读取失败: ' + e.message); }
  let payload;
  try { payload = JSON.parse(text); }
  catch (e) { die('规则 JSON 解析失败: ' + e.message); }
  const rules = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.rules) ? payload.rules : null);
  if (!rules || !rules.length) die('rules 必须是非空数组：[{"text":"- ..."}]（file 可省略，默认 general.md）');

  const dir = rulesDir();
  fs.mkdirSync(dir, { recursive: true });
  const byFile = new Map();
  const skipped = [];
  for (const r of rules) {
    const text = typeof r === 'string' ? r : (r && r.text);
    if (typeof text !== 'string' || !text.trim()) {
      skipped.push({ file: (r && r.file) || '', reason: 'empty' });
      continue;
    }
    const file = sanitizeRuleFile((r && r.file) || DEFAULT_RULE_FILE);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(text);
  }

  const added = [];
  for (const [file, texts] of byFile) {
    const fp = path.join(dir, file);
    const old = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
    let content = old;
    for (const raw of texts) {
      let line = String(raw).replace(/\r\n?/g, '\n').trim();
      if (!line) { skipped.push({ file, reason: 'empty' }); continue; }
      if (!line.startsWith('- ') && !line.startsWith('#') && !line.startsWith('|')) line = '- ' + line;
      const existing = content.split(/\r?\n/).map(s => s.trim());
      if (existing.includes(line)) { skipped.push({ file, reason: 'duplicate', text: line }); continue; }
      if (content && !content.endsWith('\n')) content += '\n';
      content += line + '\n';
      added.push({ file, text: line });
    }
    if (content !== old) {
      const tmp = fp + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, fp);
    }
  }

  out({
    status: 'ok',
    written: added.length,
    skipped: skipped.length,
    files: Array.from(new Set(added.map(x => x.file))),
    added: added.map(x => x.file + ': ' + x.text),
    skippedDetails: skipped,
    rulesDir: dir,
  });
}

if (cmd === 'summarize') summarize();
else if (cmd === 'add-rules') addRules();
else die('未知命令；可用: summarize | add-rules');