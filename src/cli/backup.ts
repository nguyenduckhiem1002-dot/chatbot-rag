// Sao lưu CSDL: npm run backup [-- --out thư-mục]
// - Postgres thật (DATABASE_URL): chạy pg_dump (định dạng custom, khôi phục bằng pg_restore). Cần cài pg_dump cùng
//   phiên bản chính với máy chủ Postgres.
// - Postgres nhúng: chép toàn bộ data/pgdata thành .tar.gz. Phải DỪNG server trước (CSDL nhúng chỉ một tiến trình mở được).
// Giữ lại BACKUP_KEEP bản gần nhất (mặc định 14). Tệp tài liệu (DOCS_DIR), tệp đính kèm (data/media) và phiên
// WhatsApp (data/wa-auth) là tệp thường: sao lưu cùng lịch bằng công cụ sao lưu tệp của công ty.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { closeDb, dumpEmbedded } from '../db.ts';

const outArg = process.argv.indexOf('--out');
const outDir = path.resolve(outArg > 0 ? process.argv[outArg + 1]! : path.join(config.dataDir, 'backups'));
const keep = Math.max(Number(process.env.BACKUP_KEEP) || 14, 1);
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

let file: string;
if (config.databaseUrl) {
  file = path.join(outDir, `chatbot-rag-${stamp}.dump`);
  // Mật khẩu đi qua biến môi trường của pg_dump (không hiện trên danh sách tiến trình như tham số dòng lệnh).
  const url = new URL(config.databaseUrl);
  const env = { ...process.env, PGPASSWORD: decodeURIComponent(url.password) };
  url.password = '';
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn('pg_dump', ['--format=custom', '--no-owner', `--file=${file}`, url.toString()], { env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (c) => resolve(c ?? 1));
  }).catch((err: Error) => {
    console.error(`Không chạy được pg_dump (${err.message}). Cài gói postgresql-client cùng phiên bản với máy chủ.`);
    return 1;
  });
  if (code !== 0) {
    fs.rmSync(file, { force: true });
    process.exit(code);
  }
} else {
  file = path.join(outDir, `chatbot-rag-${stamp}.tar.gz`);
  const blob = await dumpEmbedded();
  await fs.promises.writeFile(file, Buffer.from(await blob.arrayBuffer()), { mode: 0o600 });
  await closeDb();
}
fs.chmodSync(file, 0o600);
console.log(`Đã sao lưu: ${file} (${(fs.statSync(file).size / 1024 / 1024).toFixed(1)} MB)`);

const old = fs
  .readdirSync(outDir)
  .filter((f) => /^chatbot-rag-.*\.(dump|tar\.gz)$/.test(f))
  .sort()
  .slice(0, -keep);
for (const f of old) fs.rmSync(path.join(outDir, f));
if (old.length > 0) console.log(`Đã xoá ${old.length} bản sao lưu cũ (giữ ${keep} bản gần nhất).`);
