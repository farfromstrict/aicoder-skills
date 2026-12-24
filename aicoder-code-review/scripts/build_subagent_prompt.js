#!/usr/bin/env node
'use strict';

// 第3阶段：按 LLM 预分组拼 prompt 落盘。
// 用法: node build_subagent_prompt.js <uid> "<分组字符串>"
// uid 取自步骤1 stdout；两脚本约定 workDir = os.tmpdir()/review-prep-<uid>，manifest 在其下。
// 分组字符串：逗号分隔组内 chunk，空格分隔不同组，例如：
//   "fuxi-auth-core.diff,fuxi-auth-common.diff fuxi-auth-admin.diff fuxi-auth-sync__1.diff,fuxi-auth-sync__2.diff"
// 输出: stdout 极简 JSON { agentPromptFiles: [绝对路径...] }，prompt 正文只落盘不进 stdout。

const fs = require('fs');
const os = require('os');
const path = require('path');

const [, , uidArg, groupsStr] = process.argv;
if (!uidArg || !groupsStr) {
  process.stdout.write('错误：用法 node build_subagent_prompt.js <uid> "<分组字符串>"\n');
  process.exit(1);
}
function die(msg) { process.stdout.write('错误：' + msg + '\n'); process.exit(1); }

const workDir = path.join(os.tmpdir(), `review-prep-${uidArg}`);
const manifestPath = path.join(workDir, 'manifest.json');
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
const outDir = path.join(workDir, 'prompts');
const findingsDir = path.join(workDir, 'findings');
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(findingsDir, { recursive: true });
const validateScript = path.join(skillRoot, 'scripts', 'validate_findings.js');

const chunkFiles = new Map(manifest.chunks.map(c => [c.path, c.files]));
const allChunks = new Set(manifest.chunks.map(c => c.path));
for (const g of groups) {
  for (const c of g) {
    if (!allChunks.has(c)) die(`分组引用了不存在的 chunk: ${c}`);
  }
}

const { buildReadBatches } = require('./read_batches');

const agentPromptFiles = [];
groups.forEach((group, i) => {
  const chunkLines = group.map(c => `- ${path.join(diffDir, c)}`).join('\n');
  const selectedChunks = group.map(c => ({ path: c, files: chunkFiles.get(c) || [], lines: (manifest.chunks.find(x => x.path === c) || {}).lines || 0 }));
  const sources = new Set();
  group.forEach(c => (chunkFiles.get(c) || []).forEach(f => sources.add(f)));
  const sourceLines = [...sources].map(p => `- ${path.join(projectRoot, p)}`).join('\n') || '（无）';
  const prompt = template
    .replace('{{CHUNKS}}', chunkLines)
    .replace('{{SOURCES}}', sourceLines)
    .replace('{{CHECKLIST}}', manifest.checklistPath ? `- ${manifest.checklistPath}` : '（无适用清单与规则）')
    .replace('{{READ_BATCHES}}', buildReadBatches({ chunks: selectedChunks, checklistPath: manifest.checklistPath, diffDir, projectRoot }))
    .replace('{{LEVEL_RULE}}', manifest.levelRule || '')
    .replace('{{FOCUS}}', focusText)
    .replace('{{ISSUES}}', manifest.issuesText || '（无历史未决/决策项）')
    .replace('{{LESSONS}}', manifest.lessonsText || '（无变更级约定）')
    .replace(/\{\{FINDINGS_FILE\}\}/g, path.join(findingsDir, `f${i + 1}.json`))
    .replace(/\{\{VALIDATE_SCRIPT\}\}/g, validateScript);
  const fp = path.join(outDir, `f${i + 1}.md`);
  fs.writeFileSync(fp, prompt);
  agentPromptFiles.push(fp);
});

process.stdout.write(JSON.stringify({ agentPromptFiles }) + '\n');
