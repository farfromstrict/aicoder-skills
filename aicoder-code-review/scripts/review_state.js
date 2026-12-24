#!/usr/bin/env node
'use strict';

// 多轮台账写回（唯一写者）。所有写入先落 drafts/<draftId>.json，再按 change 归属自动/手动提交到
// changes/<changeId>/review.js（STATE + 运行时 VIEW）。
//
// 用法：
//   node review_state.js write <uid> <deltaFile|-> [--change id]            # 步骤5：写发现/判定草稿
//   node review_state.js verify <uid> <findingId> --result pass|fail [--note "说明"] [--change id]
//                                                                          # 显式复核：pass=closed，fail=reopen
//   write/verify 带 --change 时直接归属；带 verdict ID 时按 ID 自动归属；否则 pendingConfirm
//   node review_state.js commit-draft <draftId> [--change id]              # 待确认后补录
//   node review_state.js drop-draft <draftId>                              # 忽略待确认草稿
//   node review_state.js add-lesson <uid> "<description>" [--round r] [--source "R1-8,R1-9"] [--change id]
//   node review_state.js lesson-status <uid> <lessonId> <active|superseded> [--change id]
//   node review_state.js list-lessons <uid> [--change id]
//
// stdout 一行 JSON 回执；错误写 stderr 并 exit 1。

const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./review_store');

function die(msg) { process.stderr.write('ERROR: ' + msg + '\n'); process.exit(1); }
function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

const args = process.argv.slice(2);
const cmd = args[0];

function readManifest(uid) {
  const p = path.join(os.tmpdir(), 'review-prep-' + uid, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { die('manifest 读取失败: ' + e.message); }
  const projectRoot = manifest.projectRoot || process.cwd();
  return { manifest, projectRoot };
}

function resolveManifestChange(manifest, explicit) {
  if (explicit) {
    const id = store.normalizeId(explicit);
    if (id) return id;
  }
  const res = manifest && manifest.changeResolution;
  if (res && res.status === 'resolved' && res.changeId) return res.changeId;
  die('未找到目标 change：请传 --change "<id>"');
}

function emitDraft(projectRoot, manifest, draft) {
  if (draft.status === 'resolved') {
    try {
      const receipt = store.commitDraft(projectRoot, draft, { changeId: draft.targetChangeId });
      receipt.draftId = draft.draftId;
      out(receipt);
    } catch (e) {
      out({
        status: 'pendingRetry', draftId: draft.draftId, changeId: draft.targetChangeId,
        error: e.message,
        warnings: ['自动写回失败，草稿保留，下次运行会重试'],
      });
    }
  } else {
    out({
      status: 'pendingConfirm', draftId: draft.draftId, derivedId: draft.derivedId || null,
      reason: draft.reason || 'no-id', candidates: draft.candidates || [],
      candidateIds: (draft.candidates || []).map(c => c && c.changeId).filter(Boolean),
      warnings: (manifest.changeResolution && manifest.changeResolution.warnings) || [],
      notice: store.buildPendingNotice(projectRoot, manifest, draft),
    });
  }
}

if (cmd === 'write') {
  const uid = args[1];
  const deltaArg = args[2];
  if (!uid || !deltaArg) die('usage: node review_state.js write <uid> <deltaFile|->');
  const { manifest, projectRoot } = readManifest(uid);
  let deltaText;
  try { deltaText = deltaArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(deltaArg, 'utf8'); }
  catch (e) { die('delta 读取失败: ' + e.message); }
  let delta;
  try { delta = JSON.parse(deltaText); }
  catch (e) { die('delta JSON 解析失败: ' + e.message); }
  if (!delta.new && !delta.verdicts) die('delta 缺 new/verdicts');

  const changeIdx = args.indexOf('--change');
  const changeArg = changeIdx >= 0 ? args[changeIdx + 1] : '';
  let draft;
  try { draft = store.createDraft(projectRoot, manifest, delta, { changeId: changeArg }); }
  catch (e) { die('草稿写入失败: ' + e.message); }
  emitDraft(projectRoot, manifest, draft);
} else if (cmd === 'verify') {
  const uid = args[1];
  const findingId = args[2];
  const resultIdx = args.indexOf('--result');
  const result = resultIdx >= 0 ? args[resultIdx + 1] : '';
  const noteIdx = args.indexOf('--note');
  const note = noteIdx >= 0 ? args[noteIdx + 1] : '';
  const changeIdx = args.indexOf('--change');
  const changeArg = changeIdx >= 0 ? args[changeIdx + 1] : '';
  if (!uid || !findingId || !['pass', 'fail'].includes(result))
    die('usage: node review_state.js verify <uid> <findingId> --result pass|fail [--note "说明"] [--change id]');
  const { manifest, projectRoot } = readManifest(uid);
  const status = result === 'pass' ? 'closed' : 'reopen';
  let draft;
  try { draft = store.createDraft(projectRoot, manifest, { verdicts: [{ id: findingId, status, reason: note }] }, { changeId: changeArg }); }
  catch (e) { die('草稿写入失败: ' + e.message); }
  emitDraft(projectRoot, manifest, draft);
} else if (cmd === 'commit-draft') {
  const draftId = args[1];
  if (!draftId) die('usage: node review_state.js commit-draft <draftId> [--change <id>]');
  const idx = args.indexOf('--change');
  const changeArg = idx >= 0 ? args[idx + 1] : '';
  const projectRoot = process.cwd();
  const draft = store.readDraft(projectRoot, draftId);
  if (!draft) die('草稿不存在: ' + draftId + '（请在项目根目录运行；预期路径 ' + store.draftFile(projectRoot, draftId) + ' 或旧格式 drafts/' + draftId + '.json）');
  const target = changeArg || draft.targetChangeId || draft.derivedId;
  if (!target) die('未提供 --change <id>，草稿也没有可推断的 change 标识');
  try {
    const receipt = store.commitDraft(projectRoot, draft, { changeId: target });
    receipt.draftId = draftId;
    // 草稿报告迁移到 change 目录并更新清单，失败不影响台账已落库
    try {
      require('./render_report').migrateDraftReport(projectRoot, draftId, receipt.changeId, receipt.round);
    } catch (e) {
      receipt.warnings = (receipt.warnings || []).concat('报告清单迁移失败：' + e.message);
    }
    out(receipt);
  } catch (e) { die('补录失败: ' + e.message); }
} else if (cmd === 'drop-draft') {
  const draftId = args[1];
  if (!draftId) die('usage: node review_state.js drop-draft <draftId>');
  const projectRoot = process.cwd();
  const receipt = store.dropDraft(projectRoot, draftId);
  // 删除草稿目录（含 rounds.js）并移除清单条目
  try {
    const rp = require('./render_report');
    const idx = rp.readIndex(projectRoot);
    idx.items = (idx.items || []).filter(i => !(i && i.key === draftId));
    if (idx.currentKey === draftId) idx.currentKey = idx.items.length ? idx.items[idx.items.length - 1].key : null;
    rp.writeIndex(projectRoot, idx);
    require('fs').rmSync(require('path').join(store.draftsRoot(projectRoot), draftId), { recursive: true, force: true });
  } catch (_) {}
  out(receipt);
} else if (cmd === 'add-lesson') {
  const uid = args[1];
  const description = args[2];
  if (!uid || !description || description.indexOf('--') === 0)
    die('usage: node review_state.js add-lesson <uid> "<description>" [--round r] [--source "R1-8,R1-9"] [--change id]');
  const { manifest, projectRoot } = readManifest(uid);
  const takeOpt = (name) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] || '') : ''; };
  const changeId = resolveManifestChange(manifest, takeOpt('--change'));
  const roundArg = takeOpt('--round');
  const sourceArg = takeOpt('--source');
  const sourceFindings = sourceArg ? sourceArg.split(/[,\s]+/).filter(Boolean) : [];
  try {
    out(store.addLesson(projectRoot, changeId, {
      description,
      round: roundArg !== '' && Number.isFinite(Number(roundArg)) ? Number(roundArg) : null,
      sourceFindings,
    }));
  } catch (e) { die('lesson 写入失败：' + e.message); }
} else if (cmd === 'lesson-status') {
  const uid = args[1];
  const lessonId = args[2];
  const status = args[3];
  if (!uid || !lessonId || ['active', 'superseded'].indexOf(status) < 0)
    die('usage: node review_state.js lesson-status <uid> <lessonId> <active|superseded> [--change id]');
  const { manifest, projectRoot } = readManifest(uid);
  const ci = args.indexOf('--change');
  const changeArg = ci >= 0 ? args[ci + 1] : '';
  const changeId = resolveManifestChange(manifest, changeArg);
  try { out(store.setLessonStatus(projectRoot, changeId, lessonId, status)); }
  catch (e) { die('lesson 更新失败：' + e.message); }
} else if (cmd === 'list-lessons') {
  const uid = args[1];
  if (!uid) die('usage: node review_state.js list-lessons <uid> [--change id]');
  const { manifest, projectRoot } = readManifest(uid);
  const ci = args.indexOf('--change');
  const changeArg = ci >= 0 ? args[ci + 1] : '';
  const changeId = resolveManifestChange(manifest, changeArg);
  const change = store.readChange(projectRoot, changeId);
  if (!change) die('变更不存在：' + changeId);
  out({ status: 'ok', changeId, lessons: Array.isArray(change.lessons) ? change.lessons : [] });
} else {
  die('未知命令；可用: write | verify | commit-draft | drop-draft | add-lesson | lesson-status | list-lessons');
}
