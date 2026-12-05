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
const repoRoot = input.workspacePaths?.[0] || input.cwd || path.resolve(import.meta.dirname, '..', '..');
const progressDir = process.env.HARNESS_PROGRESS_DIR
  ? path.resolve(process.env.HARNESS_PROGRESS_DIR)
  : path.join(repoRoot, '.agents', 'progress');

let branch = '';
let dirtyCount = 0;
try {
  branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const status = execFileSync('git', ['status', '--short'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  dirtyCount = status ? status.split('\n').length : 0;
} catch {
  // ignore
}

const logFile = path.join(progressDir, 'log.jsonl');
const recent = [];
if (fs.existsSync(logFile)) {
  const lines = fs.readFileSync(logFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).slice(-3);
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      recent.push(`- [${item.status}] ${item.taskId}: ${item.summary}`);
    } catch {
      // ignore
    }
  }
}

const summaryLines = [
  `Chatbot-RAG Harness đang bật${branch ? ` (nhánh ${branch}, ${dirtyCount} thay đổi chưa commit)` : ''}.`,
  recent.length > 0 ? `Tiến độ gần đây:\n${recent.join('\n')}` : 'Chưa có nhật ký tiến độ.',
  'Nhắc nhở: xem `.agents/progress/tasks.md` hoặc chạy `npm run harness:status`; trước khi kết thúc nhớ chạy `npm run harness:check`.',
];

process.stdout.write(JSON.stringify({
  injectSteps: [
    {
      systemMessage: {
        systemMessage: summaryLines.join('\n\n'),
      },
    },
  ],
}));
