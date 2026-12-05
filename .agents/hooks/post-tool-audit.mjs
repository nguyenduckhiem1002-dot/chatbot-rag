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
const repoRoot = path.resolve(input.workspacePaths?.[0] || input.cwd || path.resolve(import.meta.dirname, '..', '..'));
const progressDir = process.env.HARNESS_PROGRESS_DIR
  ? path.resolve(process.env.HARNESS_PROGRESS_DIR)
  : path.join(repoRoot, '.agents', 'progress');

const toolName = input.toolCall?.name || 'unknown';
const args = input.toolCall?.args || {};
const target =
  toolName === 'run_command'
    ? String(args.CommandLine || '').slice(0, 160)
    : String(args.Path || '').slice(0, 200);

try {
  fs.mkdirSync(progressDir, { recursive: true });
  const activityFile = path.join(progressDir, 'activity.jsonl');
  const entry = {
    ts: new Date().toISOString(),
    conversationId: String(input.conversationId || ''),
    tool: toolName,
    target,
    ok: !input.error,
    ...(input.error ? { error: String(input.error).slice(0, 200) } : {}),
  };
  fs.appendFileSync(activityFile, JSON.stringify(entry) + '\n', 'utf8');
  if (fs.statSync(activityFile).size > 200_000) {
    const tail = fs.readFileSync(activityFile, 'utf8').split('\n').filter(Boolean).slice(-200);
    fs.writeFileSync(activityFile, tail.join('\n') + '\n', 'utf8');
  }
} catch {
  // fail open
}

process.stdout.write('{}');
