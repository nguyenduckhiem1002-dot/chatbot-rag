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
const toolName = input.toolCall?.name || '';
const args = input.toolCall?.args || {};
const repoRoot = path.resolve(input.workspacePaths?.[0] || input.cwd || path.resolve(import.meta.dirname, '..', '..'));

if (toolName === 'edit_file' || toolName === 'write_file') {
  const rawPath = String(args.Path || '');
  if (rawPath) {
    const resolved = path.resolve(repoRoot, rawPath);
    const rel = path.relative(repoRoot, resolved).split(path.sep).join('/');
    const isProtected =
      rel === '.env' ||
      rel === 'data/admin-code.txt' ||
      rel === 'data/app.db' ||
      rel.startsWith('data/app.db-') ||
      rel === 'data/wa-auth' ||
      rel.startsWith('data/wa-auth/');
    if (isProtected) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `Không được phép sửa trực tiếp tệp nhạy cảm/dữ liệu chạy thật: ${rel}`,
      }));
      process.exit(0);
    }
  }
}

if (toolName === 'run_command') {
  const cmd = String(args.CommandLine || '');
  const risky =
    /\brm\s+-[^\n]*r[^\n]*\s+data\b|\brm\b[^\n]*\bdata\/(app\.db|wa-auth|admin-code\.txt)|(?:^|[;&|]\s*)[^#\n]*>\s*\.env(?:\s|$)|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+[^\n]*--force\b/;
  if (risky.test(cmd)) {
    process.stdout.write(JSON.stringify({
      decision: 'ask',
      reason: 'Lệnh có khả năng phá hủy dữ liệu hoặc lịch sử git. Cần xác nhận trước khi chạy.',
    }));
    process.exit(0);
  }
}

process.stdout.write(JSON.stringify({ decision: 'allow' }));
