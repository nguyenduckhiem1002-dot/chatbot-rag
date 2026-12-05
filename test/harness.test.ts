// Kiểm thử Agent Harness: CLI log/status, skills frontmatter, hooks.json và các script hook.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const tempProgressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-harness-'));

after(() => {
  fs.rmSync(tempProgressDir, { recursive: true, force: true });
});

function runNode(scriptPath: string, args: string[], stdinJson?: object) {
  return execFileSync('node', [scriptPath, ...args], {
    cwd: root,
    encoding: 'utf8',
    input: stdinJson ? JSON.stringify(stdinJson) : undefined,
    env: { ...process.env, HARNESS_PROGRESS_DIR: tempProgressDir },
  });
}

test('scripts/harness.ts ghi log và đọc status với HARNESS_PROGRESS_DIR tạm', () => {
  const outLog = runNode(path.join(root, 'scripts', 'harness.ts'), [
    'log',
    '--task',
    'test-task',
    '--status',
    'started',
    '--summary',
    'Kiểm thử ghi log harness',
    '--files',
    'scripts/harness.ts',
  ]);
  assert.match(outLog, /Đã ghi log/);

  const lines = fs.readFileSync(path.join(tempProgressDir, 'log.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]!) as { taskId: string; status: string; files: string[] };
  assert.equal(parsed.taskId, 'test-task');
  assert.equal(parsed.status, 'started');
  assert.deepEqual(parsed.files, ['scripts/harness.ts']);

  const outStatus = runNode(path.join(root, 'scripts', 'harness.ts'), ['status']);
  assert.match(outStatus, /Harness Status/);
  assert.match(outStatus, /test-task/);
});

test('mọi skill trong .agents/skills/ đều có YAML frontmatter hợp lệ', () => {
  const skillsDir = path.join(root, '.agents', 'skills');
  const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.ok(dirs.length >= 4);
  for (const dir of dirs) {
    const content = fs.readFileSync(path.join(skillsDir, dir.name, 'SKILL.md'), 'utf8');
    const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
    assert.ok(fm, `${dir.name}/SKILL.md thiếu frontmatter`);
    assert.match(fm, /^name:\s*[a-z0-9-]+$/m, `${dir.name}/SKILL.md thiếu name hợp lệ`);
    assert.match(fm, /^description:\s*\S+/m, `${dir.name}/SKILL.md thiếu description`);
  }
});

test('.agents/hooks.json hợp lệ và mọi hook script đều tồn tại', () => {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'hooks.json'), 'utf8')) as Record<string, unknown>;
  assert.ok(Object.keys(hooksJson).length >= 4);
  for (const hook of ['session-start.mjs', 'pre-tool-safety.mjs', 'post-tool-audit.mjs', 'stop-verify.mjs']) {
    assert.ok(fs.existsSync(path.join(root, '.agents', 'hooks', hook)), `Thiếu ${hook}`);
  }
});

test('hook session-start.mjs trả về injectSteps hợp lệ', () => {
  const out = runNode(path.join(root, '.agents', 'hooks', 'session-start.mjs'), [], {
    workspacePaths: [root],
    cwd: root,
  });
  const parsed = JSON.parse(out) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
  assert.ok(Array.isArray(parsed.injectSteps));
  assert.match(parsed.injectSteps[0]!.systemMessage.systemMessage, /Chatbot-RAG Harness/);
});

test('hook pre-tool-safety.mjs chặn sửa .env/wa-auth, hỏi lệnh rủi ro và cho phép sửa src/', () => {
  const hook = path.join(root, '.agents', 'hooks', 'pre-tool-safety.mjs');
  const denyEnv = JSON.parse(
    runNode(hook, [], { cwd: root, toolCall: { name: 'edit_file', args: { Path: path.join(root, '.env') } } }),
  ) as { decision: string };
  assert.equal(denyEnv.decision, 'deny');

  const denyWa = JSON.parse(
    runNode(hook, [], { cwd: root, toolCall: { name: 'write_file', args: { Path: path.join(root, 'data', 'wa-auth', 'creds.json') } } }),
  ) as { decision: string };
  assert.equal(denyWa.decision, 'deny');

  const askRm = JSON.parse(
    runNode(hook, [], { cwd: root, toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf data' } } }),
  ) as { decision: string };
  assert.equal(askRm.decision, 'ask');

  const askDb = JSON.parse(
    runNode(hook, [], { cwd: root, toolCall: { name: 'run_command', args: { CommandLine: 'rm -f data/app.db' } } }),
  ) as { decision: string };
  assert.equal(askDb.decision, 'ask');

  const askEnv = JSON.parse(
    runNode(hook, [], { cwd: root, toolCall: { name: 'run_command', args: { CommandLine: 'echo x > .env' } } }),
  ) as { decision: string };
  assert.equal(askEnv.decision, 'ask');

  const allowSrc = JSON.parse(
    runNode(hook, [], { cwd: root, toolCall: { name: 'edit_file', args: { Path: path.join(root, 'src', 'rag.ts') } } }),
  ) as { decision: string };
  assert.equal(allowSrc.decision, 'allow');
});

test('hook post-tool-audit.mjs ghi activity.jsonl và trả về {}', () => {
  const out = runNode(path.join(root, '.agents', 'hooks', 'post-tool-audit.mjs'), [], {
    cwd: root,
    toolCall: { name: 'edit_file', args: { Path: 'src/rag.ts' } },
  });
  assert.equal(out.trim(), '{}');
  const lines = fs.readFileSync(path.join(tempProgressDir, 'activity.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).tool, 'edit_file');
});

test('hook stop-verify.mjs trả về stop khi continuationActive = true và tách bạch theo conversationId', () => {
  const stopHook = path.join(root, '.agents', 'hooks', 'stop-verify.mjs');
  const auditHook = path.join(root, '.agents', 'hooks', 'post-tool-audit.mjs');

  const out = runNode(stopHook, [], {
    cwd: root,
    continuationActive: true,
    terminationReason: 'NO_TOOL_CALL',
  });
  assert.deepEqual(JSON.parse(out), { decision: 'stop' });

  // Ghi vết sửa code ở phiên "conv-old": phiên "conv-now" không bị nhắc nhầm.
  runNode(auditHook, [], {
    cwd: root,
    conversationId: 'conv-old',
    toolCall: { name: 'edit_file', args: { Path: 'src/rag.ts' } },
  });
  const otherConv = JSON.parse(
    runNode(stopHook, [], { cwd: root, conversationId: 'conv-now', terminationReason: 'NO_TOOL_CALL' }),
  ) as { decision: string };
  assert.equal(otherConv.decision, 'stop');

  // Phiên "conv-old" chưa chạy test sau khi sửa code nên bị nhắc continue (khi git có file thay đổi).
  const sameConv = JSON.parse(
    runNode(stopHook, [], { cwd: root, conversationId: 'conv-old', terminationReason: 'NO_TOOL_CALL' }),
  ) as { decision: string };
  assert.equal(sameConv.decision, 'continue');
});
