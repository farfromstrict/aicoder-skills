#!/usr/bin/env node
'use strict';

// 第2阶段：按 LLM 预分组拼 prompt 落盘。
// 用法: node build_prompts.js <manifest.json路径> <groups.json路径>
// groups.json 格式: [["chunk1.diff","chunk2.diff"], ["chunk3.diff"], ...] —— 每项是一组的 diff 块文件名
// 输出: stdout 输出 JSON { agentPromptFiles: [绝对路径...] }，每个文件是一份完整子代理 prompt。

const fs = require('fs');
const path = require('path');

const [, , manifestArg, groupsArg] = process.argv;
if (!manifestArg || !groupsArg) {
  process.stdout.write('错误：用法 node build_prompts.js <manifest.json> <groups.json>\n');
  process.exit(1);
}

function die(msg) { process.stdout.write('错误：' + msg + '\n'); process.exit(1); }

let manifest, groups;
try { manifest = JSON.parse(fs.readFileSync(manifestArg, 'utf8')); }
catch (e) { die('manifest 读取失败: ' + e.message); }
try { groups = JSON.parse(fs.readFileSync(groupsArg, 'utf8')); }
catch (e) { die('groups 读取失败: ' + e.message); }

if (!Array.isArray(groups) || !groups.length) die('groups 必须是非空数组');

const skillRoot = path.resolve(__dirname, '..');
const template = fs.readFileSync(path.join(skillRoot, 'assets', 'subagent-prompt.md'), 'utf8');
const focusText = (manifest.focusText || '').trim() || '（无特殊要求，按默认审查范围与关注点执行）';
const diffDir = manifest.diffDir;
const projectRoot = manifest.projectRoot || process.cwd();
const outDir = path.join(path.dirname(manifestArg), 'prompts');
fs.mkdirSync(outDir, { recursive: true });

// chunk 名 → files 映射
const chunkFiles = new Map(manifest.chunks.map(c => [c.path, c.files]));
// 校验每组引用的 chunk 都存在
const allChunks = new Set(manifest.chunks.map(c => c.path));
for (const g of groups) {
  for (const c of g) {
    if (!allChunks.has(c)) die(`分组引用了不存在的 chunk: ${c}`);
  }
}

const agentPromptFiles = [];
groups.forEach((group, i) => {
  const chunkLines = group.map(c => `- ${path.join(diffDir, c)}`).join('\n');
  const sources = new Set();
  group.forEach(c => (chunkFiles.get(c) || []).forEach(f => sources.add(f)));
  const sourceLines = [...sources].map(p => `- ${path.join(projectRoot, p)}`).join('\n') || '（无）';
  const prompt = template
    .replace('{{CHUNKS}}', chunkLines)
    .replace('{{SOURCES}}', sourceLines)
    .replace('{{FOCUS}}', focusText);
  const fp = path.join(outDir, `f${i + 1}.md`);
  fs.writeFileSync(fp, prompt);
  agentPromptFiles.push(fp);
});

process.stdout.write(JSON.stringify({ agentPromptFiles }) + '\n');
