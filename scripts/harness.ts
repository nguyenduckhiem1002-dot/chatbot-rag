import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type TaskStatus = 'started' | 'progress' | 'blocked' | 'done' | 'verified';
const VALID_STATUSES: ReadonlySet<string> = new Set<TaskStatus>(['started', 'progress', 'blocked', 'done', 'verified']);

export interface LogEntry {
  ts: string;
  taskId: string;
  status: TaskStatus;
  summary: string;
  files?: string[];
  note?: string;
  gitHead?: string;
}

const root = path.resolve(import.meta.dirname, '..');

function progressDir(): string {
  return process.env.HARNESS_PROGRESS_DIR
    ? path.resolve(process.env.HARNESS_PROGRESS_DIR)
    : path.join(root, '.agents', 'progress');
}

function logFilePath(): string {
  return path.join(progressDir(), 'log.jsonl');
}

function tasksFilePath(): string {
  return path.join(progressDir(), 'tasks.md');
}

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function readLogEntries(limit?: number): LogEntry[] {
  const file = logFilePath();
  if (!fs.existsSync(file)) return [];
  const lines = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const parsed: LogEntry[] = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line) as LogEntry);
    } catch {
      // Bỏ qua dòng hỏng để không chặn status
    }
  }
  return limit && limit > 0 ? parsed.slice(-limit) : parsed;
}

export function appendLog(entry: Omit<LogEntry, 'ts' | 'gitHead'>): LogEntry {
  fs.mkdirSync(progressDir(), { recursive: true });
  const gitHead = git(['rev-parse', '--short', 'HEAD']);
  const record: LogEntry = {
    ts: new Date().toISOString(),
    taskId: entry.taskId,
    status: entry.status,
    summary: entry.summary,
    ...(entry.files && entry.files.length > 0 ? { files: entry.files } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(gitHead ? { gitHead } : {}),
  };
  fs.appendFileSync(logFilePath(), JSON.stringify(record) + '\n', 'utf8');
  return record;
}

function parseFlags(argv: string[]): { flags: Map<string, string>; booleans: Set<string> } {
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next);
      i++;
    } else {
      booleans.add(key);
    }
  }
  return { flags, booleans };
}

function runStatus(): void {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']) || '(unknown)';
  const head = git(['rev-parse', '--short', 'HEAD']) || '(none)';
  const statusLines = git(['status', '--short'])
    .split('\n')
    .filter(Boolean);
  console.log(`=== Harness Status (${branch} @ ${head}) ===`);
  console.log(`Working tree: ${statusLines.length === 0 ? 'clean' : `${statusLines.length} thay đổi`}`);
  for (const line of statusLines.slice(0, 15)) console.log(`  ${line}`);
  if (statusLines.length > 15) console.log(`  … (+${statusLines.length - 15} mục khác)`);

  const tasksPath = tasksFilePath();
  if (fs.existsSync(tasksPath)) {
    const content = fs.readFileSync(tasksPath, 'utf8');
    const active = content.match(/## Đang làm\n([\s\S]*?)(?=\n## |$)/)?.[1]?.trim();
    if (active) {
      console.log('\nĐang làm (.agents/progress/tasks.md):');
      for (const line of active.split('\n')) console.log(`  ${line}`);
    }
  }

  const recent = readLogEntries(5);
  console.log(`\nNhật ký gần đây (${recent.length} mục cuối):`);
  if (recent.length === 0) {
    console.log('  (chưa có nhật ký)');
  } else {
    for (const e of recent) {
      console.log(`  [${e.ts}] (${e.status}) ${e.taskId}: ${e.summary}`);
    }
  }
}

function runLog(argv: string[]): void {
  const { flags } = parseFlags(argv);
  const taskId = flags.get('task')?.trim();
  const status = flags.get('status')?.trim();
  const summary = flags.get('summary')?.trim();
  if (!taskId || !status || !summary) {
    console.error('Thiếu tham số bắt buộc: --task <id> --status <started|progress|blocked|done|verified> --summary "<nội dung>"');
    process.exit(1);
  }
  if (!VALID_STATUSES.has(status)) {
    console.error(`Trạng thái không hợp lệ "${status}". Hợp lệ: ${[...VALID_STATUSES].join(', ')}`);
    process.exit(1);
  }
  const files = flags
    .get('files')
    ?.split(',')
    .map((f) => f.trim())
    .filter(Boolean);
  const note = flags.get('note')?.trim();
  const saved = appendLog({ taskId, status: status as TaskStatus, summary, files, note });
  console.log(`Đã ghi log: [${saved.status}] ${saved.taskId} — ${saved.summary}`);
}

function checkStaticInvariants(): string[] {
  const errors: string[] = [];

  // 1. Kiểm tra .agents/hooks.json và các script hook được tham chiếu.
  const hooksJsonPath = path.join(root, '.agents', 'hooks.json');
  if (!fs.existsSync(hooksJsonPath)) {
    errors.push('Thiếu .agents/hooks.json');
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8')) as Record<string, unknown>;
      const agentsDir = path.join(root, '.agents');
      const inspectHookObj = (obj: unknown) => {
        if (!obj || typeof obj !== 'object') return;
        const rec = obj as Record<string, unknown>;
        if (typeof rec.command === 'string') {
          const m = rec.command.match(/(?:^|\s)(\.\/[^\s"']+)/);
          if (m?.[1]) {
            const target = path.resolve(agentsDir, m[1]);
            if (!fs.existsSync(target)) errors.push(`Hook script không tồn tại: ${m[1]}`);
          }
        }
        for (const v of Object.values(rec)) {
          if (Array.isArray(v)) v.forEach(inspectHookObj);
          else if (v && typeof v === 'object') inspectHookObj(v);
        }
      };
      inspectHookObj(parsed);
    } catch (err) {
      errors.push(`.agents/hooks.json không hợp lệ: ${(err as Error).message}`);
    }
  }

  // 2. Kiểm tra YAML frontmatter (name + description) của mọi skill trong .agents/skills/.
  const skillsDir = path.join(root, '.agents', 'skills');
  if (!fs.existsSync(skillsDir)) {
    errors.push('Thiếu thư mục .agents/skills');
  } else {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) {
        errors.push(`Skill "${entry.name}" thiếu SKILL.md`);
        continue;
      }
      const text = fs.readFileSync(skillFile, 'utf8');
      const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
      if (!fm || !/^name:\s*\S+/m.test(fm) || !/^description:\s*\S+/m.test(fm)) {
        errors.push(`Skill "${entry.name}/SKILL.md" thiếu frontmatter name hoặc description`);
      }
    }
  }

  // 3. Kiểm tra các bất biến mã nguồn quan trọng.
  const adminJs = fs.readFileSync(path.join(root, 'public', 'admin.js'), 'utf8');
  if (/\.innerHTML\b/.test(adminJs)) {
    errors.push('public/admin.js không được sử dụng innerHTML');
  }

  const ingestTs = fs.readFileSync(path.join(root, 'src', 'ingest.ts'), 'utf8');
  if (/\breaddirSync\b/.test(ingestTs)) {
    errors.push('src/ingest.ts không được dùng readdirSync (phải dùng fs.promises.readdir)');
  }

  const serverTs = fs.readFileSync(path.join(root, 'src', 'server.ts'), 'utf8');
  if (!/\bresolveWithin\b/.test(serverTs) || !/\btrustProxy\b/.test(serverTs)) {
    errors.push('src/server.ts phải giữ resolveWithin và trustProxy');
  }

  // CSDL chính là Postgres; node:sqlite chỉ được dùng ở lệnh chuyển dữ liệu từ bản cũ.
  const srcFiles = fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  for (const file of srcFiles) {
    if (file.replaceAll('\\', '/') === 'cli/migrate-from-sqlite.ts') continue;
    if (/from ['"]node:sqlite['"]/.test(fs.readFileSync(path.join(root, 'src', file), 'utf8'))) {
      errors.push(`src/${file} không được import node:sqlite (CSDL là Postgres qua src/db.ts)`);
    }
  }

  // Ghi vector phải kèm điều kiện nội dung để không ghi đè đoạn vừa được sửa.
  const storeTs = fs.readFileSync(path.join(root, 'src', 'store.ts'), 'utf8');
  if (!/c\.content\s*=\s*v\.content/.test(storeTs)) {
    errors.push('src/store.ts: writeVectors phải giữ điều kiện c.content = v.content');
  }

  return errors;
}

function runCheck(argv: string[]): void {
  const { flags, booleans } = parseFlags(argv);
  console.log('[harness] 1/3 Kiểm tra bất biến tĩnh…');
  const errors = checkStaticInvariants();
  if (errors.length > 0) {
    for (const err of errors) console.error(`  ✖ ${err}`);
    process.exit(1);
  }
  console.log('  ✔ Bất biến tĩnh đạt');

  console.log('[harness] 2/3 Kiểm tra kiểu TypeScript (npm run typecheck)…');
  execFileSync('npm', ['run', 'typecheck'], { cwd: root, stdio: 'inherit' });

  console.log('[harness] 3/3 Chạy unit & integration tests (npm test)…');
  execFileSync('npm', ['test'], { cwd: root, stdio: 'inherit' });

  if (booleans.has('record')) {
    const taskId = flags.get('task')?.trim() || 'verification';
    const summary = flags.get('summary')?.trim() || 'Đạt toàn bộ kiểm tra tĩnh, typecheck và unit/integration tests';
    appendLog({ taskId, status: 'verified', summary });
    console.log(`[harness] Đã ghi mốc verified cho "${taskId}".`);
  }
}

const [, , cmd = 'status', ...rest] = process.argv;
if (cmd === 'status') runStatus();
else if (cmd === 'log') runLog(rest);
else if (cmd === 'check') runCheck(rest);
else {
  console.error(`Lệnh không hỗ trợ: "${cmd}". Dùng: status | log | check`);
  process.exit(1);
}
