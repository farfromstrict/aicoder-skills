#!/usr/bin/env node
'use strict';

// 子代理 findings JSON 校验（轻量、确定性，不解析 Markdown、不自动修复）。
// 用法: node validate_findings.js <findings.json>
// 通过: stdout 输出 OK，退出码 0；失败: stdout 逐行输出错误，退出码 1。
// 子代理写完文件后自校验，finalize.js 读取前也会再校验一次。

const fs = require('fs');

const LEVELS = new Set(['🔴', '🟡', '🟢', '💡']);
const ANCHOR_RE = /^(\d+):(\d+):(.+)$/;
const DRIVE_RE = /^[A-Za-z]:[\\/]/;

function validate(obj) {
  const errs = [];
  const push = (m) => errs.push(m);

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return ['根对象必须是 JSON 对象'];
  }
  if (typeof obj.agent !== 'string' || !obj.agent.trim()) push('agent 必须是非空字符串');
  if (!Array.isArray(obj.findings)) push('findings 必须是数组');
  if (typeof obj.overall !== 'string') push('overall 必须是字符串');
  if (obj.lessons !== undefined &&
      (!Array.isArray(obj.lessons) || obj.lessons.some(x => typeof x !== 'string'))) {
    push('lessons 必须是字符串数组（可省略）');
  }

  const seen = new Set();
  if (Array.isArray(obj.findings)) {
    obj.findings.forEach((f, i) => {
      const at = `findings[${i}]`;
      if (!f || typeof f !== 'object' || Array.isArray(f)) { push(`${at} 必须是对象`); return; }

      const id = String(f.id == null ? '' : f.id).trim();
      if (!id) push(`${at}.id 不能为空`);
      else if (seen.has(id)) push(`${at}.id 组内重复：${id}`);
      else seen.add(id);

      if (!LEVELS.has(f.level)) push(`${at}.level 必须是 🔴/🟡/🟢/💡 之一`);
      if (typeof f.title !== 'string' || !f.title.trim()) push(`${at}.title 必须是非空字符串`);
      else if (/[\r\n]/.test(f.title)) push(`${at}.title 必须单行`);

      const anchor = String(f.anchor == null ? '' : f.anchor);
      const m = anchor.match(ANCHOR_RE);
      if (!m) {
        push(`${at}.anchor 格式应为 起:止:相对路径（如 32:34:src/A.java）`);
      } else {
        const pathPart = m[3];
        if (DRIVE_RE.test(pathPart) || pathPart.startsWith('/') || pathPart.startsWith('..')) {
          push(`${at}.anchor 路径必须是相对项目根的路径：${pathPart}`);
        }
      }

      if (typeof f.snippet !== 'string') push(`${at}.snippet 必须是字符串（允许空字符串）`);
      if (typeof f.impact !== 'string') push(`${at}.impact 必须是字符串（允许空字符串）`);
      if (!f.fix || typeof f.fix !== 'object' || Array.isArray(f.fix)) {
        push(`${at}.fix 必须是对象 {lang, code}`);
      } else {
        if (typeof f.fix.lang !== 'string') push(`${at}.fix.lang 必须是字符串`);
        if (typeof f.fix.code !== 'string') push(`${at}.fix.code 必须是字符串（允许空字符串）`);
      }
      if (f.controversy !== undefined && f.controversy !== null) {
        if (typeof f.controversy !== 'string') push(`${at}.controversy 必须是字符串`);
        else if (/[\r\n]/.test(f.controversy)) push(`${at}.controversy 必须单行`);
      }
    });
  }
  return errs;
}

function main() {
  const file = process.argv[2];
  if (!file) { process.stdout.write('错误：用法 node validate_findings.js <findings.json>\n'); process.exit(1); }
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { process.stdout.write('错误：读取失败 ' + e.message + '\n'); process.exit(1); }
  let obj;
  try { obj = JSON.parse(text); }
  catch (e) { process.stdout.write('错误：JSON 解析失败 ' + e.message + '\n'); process.exit(1); }
  const errs = validate(obj);
  if (errs.length) {
    for (const e of errs) process.stdout.write('错误：' + e + '\n');
    process.exit(1);
  }
  process.stdout.write('OK\n');
}

if (require.main === module) main();

module.exports = { validate, LEVELS, ANCHOR_RE };
