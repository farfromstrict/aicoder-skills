#!/usr/bin/env node
'use strict';

// 第3阶段：按 LLM 预分组拼 prompt 落盘。
// 用法: node build_subagent_prompt.js <workDir> "<分组字符串>"
// workDir 取自步骤1 stdout；脚本内部约定 manifest 位于 workDir/manifest.json。
// 分组字符串：逗号分隔组内 chunk，空格分隔不同组，例如：
//   "fuxi-auth-core.diff,fuxi-auth-common.diff fuxi-auth-admin.diff fuxi-auth-sync__1.diff,fuxi-auth-sync__2.diff"
// 输出: stdout 极简 JSON { agentPromptFiles: [绝对路径...] }，prompt 正文只落盘不进 stdout。

const fs = require('fs');
const path = require('path');

const [, , workDirArg, groupsStr] = process.argv;
if (!workDirArg || !groupsStr) {
  process.stdout.write('错误：用法 node build_subagent_prompt.js <workDir> "<分组字符串>"\n');
  process.exit(1);
}
function die(msg) { process.stdout.write('错误：' + msg + '\n'); process.exit(1); }

const manifestPath = path.join(path.resolve(workDirArg), 'manifest.json');
let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
catch (e) { die('manifest 读取失败: ' + e.message); }

// 逗号分隔组内、空格分隔组
const groups = groupsStr.trim().split(/\s+/).map(g => g.split(',').filter(Boolean)).filter(g => g.length);
if (!groups.length) die('分组字符串为空');

const skillRoot = path.resolve(__dirname, '..');
const template = fs.readFileSync(path.join(skillRoot, 'assets', 'subagent-prompt.md'), 'utf8');
const focusText = (manifest.focusText || '').trim() || '（无特殊要求，按默认审查范围与关注点执行）';
const diffDir = manifest.diffDir;
const projectRoot = manifest.projectRoot || process.cwd();
const outDir = path.join(path.resolve(workDirArg), 'prompts');
fs.mkdirSync(outDir, { recursive: true });

const chunkFiles = new Map(manifest.chunks.map(c => [c.path, c.files]));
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
