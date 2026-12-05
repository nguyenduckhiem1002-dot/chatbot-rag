import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function readStdin() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const input = readStdin();
if (input.continuationActive || (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL')) {
  process.stdout.write(JSON.stringify({ decision: 'stop' }));
  process.exit(0);
}

const repoRoot = path.resolve(input.workspacePaths?.[0] || input.cwd || path.resolve(import.meta.dirname, '..', '..'));
const progressDir = process.env.HARNESS_PROGRESS_DIR
  ? path.resolve(process.env.HARNESS_PROGRESS_DIR)
  : path.join(repoRoot, '.agents', 'progress');

let codeChanged = false;
try {
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  for (const line of status.split('\n')) {
    const file = line.slice(3).trim();
    if (/^(src|test|public|scripts)\//.test(file)) {
      codeChanged = true;
      break;
    }
  }
} catch {
  // ignore
}

if (!codeChanged) {
  process.stdout.write(JSON.stringify({ decision: 'stop' }));
  process.exit(0);
}

const convId = String(input.conversationId || '');
const activityFile = path.join(progressDir, 'activity.jsonl');
let lastEditIdx = -1;
let lastVerifyIdx = -1;
if (fs.existsSync(activityFile)) {
  const lines = fs.readFileSync(activityFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).slice(-200);
  lines.forEach((line, idx) => {
    try {
      const ev = JSON.parse(line);
      if (String(ev.conversationId || '') !== convId) return;
      if ((ev.tool === 'edit_file' || ev.tool === 'write_file') && /^(src|test|public|scripts)\/|.*\/(src|test|public|scripts)\//.test(String(ev.target || ''))) {
        lastEditIdx = idx;
      }
      if (ev.tool === 'run_command' && ev.ok && /(npm test|harness:check)/.test(String(ev.target || ''))) {
        lastVerifyIdx = idx;
      }
    } catch {
      // ignore
    }
  });
}

if (lastEditIdx >= 0 && lastVerifyIdx < lastEditIdx) {
  process.stdout.write(JSON.stringify({
    decision: 'continue',
    reason: 'Có thay đổi mã nguồn chưa chạy kiểm tra. Hãy chạy `npm run harness:check` và cập nhật tiến độ (.agents/progress/tasks.md / `npm run harness:log`) trước khi kết thúc.',
  }));
} else {
  process.stdout.write(JSON.stringify({ decision: 'stop' }));
}
