#!/usr/bin/env node
'use strict';

// 回源分批：按字节预算把 diff / 源文件 / 清单切成批次清单，写进子代理 prompt。
// 单次工具结果超过宿主上限会被 persisted-output（模型看不到正文），因此一个批次一个 Read 调用。

const fs = require('fs');
const path = require('path');

const READ_BATCH_BYTES = 12 * 1024; // 留余量到 15KB 上限

function fileBatchLines(label, filePath, budget) {
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); }
  catch (_) { return [`${label}：\`${filePath}\`（读取失败）`]; }
  const bytes = Buffer.byteLength(text);
  const lines = text.split('\n');
  if (bytes <= budget) return [`${label}：\`${filePath}\`（全部，${bytes}B）`];
  const out = [];
  let start = 1;
  let current = 0;
  for (let i = 0; i < lines.length; i++) {
    const size = Buffer.byteLength(lines[i] + '\n');
    if (current + size > budget && i + 1 > start) {
      out.push(`${label}：\`${filePath}\` 行 ${start}-${i}`);
      start = i + 1;
      current = 0;
    }
    current += size;
  }
  if (start <= lines.length) out.push(`${label}：\`${filePath}\` 行 ${start}-${lines.length}`);
  return out;
}

function buildReadBatches(opts) {
  const chunks = (opts && opts.chunks) || [];
  const checklistPath = opts && opts.checklistPath;
  const diffDir = opts && opts.diffDir;
  const projectRoot = opts && opts.projectRoot;
  const budget = (opts && opts.budget) || READ_BATCH_BYTES;
  const lines = [];
  let n = 0;
  const add = (text) => lines.push(`- B${++n}: ${text}`);

  if (checklistPath) {
    for (const l of fileBatchLines('清单', checklistPath, budget)) add(l);
  }
  for (const chunk of chunks) {
    const diffPath = path.join(diffDir, chunk.path);
    for (const l of fileBatchLines('diff', diffPath, budget)) add(l);

    let group = [];
    let groupBytes = 0;
    const flush = () => {
      if (!group.length) return;
      add(group.map(p => `\`${p}\``).join(' + ') + `（全部，${groupBytes}B）`);
      group = [];
      groupBytes = 0;
    };
    for (const rel of chunk.files || []) {
      const abs = path.join(projectRoot, rel);
      let size = 0;
      try { size = fs.statSync(abs).size; } catch (_) { /* 文件缺失时仍列出路径 */ }
      if (size > budget) {
        flush();
        for (const l of fileBatchLines('源码', abs, budget)) add(l);
        continue;
      }
      if (groupBytes + size > budget) flush();
      group.push(abs);
      groupBytes += size;
    }
    flush();
  }
  return lines.length ? lines.join('\n') : '（无回源内容，按「回源」段直接读取）';
}

module.exports = { READ_BATCH_BYTES, buildReadBatches };
