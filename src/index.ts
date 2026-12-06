import { config } from './config.ts';
import { initDb } from './db.ts';
import { RESCAN_REQUEST_KEY, scanDocs } from './ingest.ts';
import { adminPasswordFile, guestAccessEnabled } from './accounts.ts';
import { bootstrap, buildServer } from './server.ts';
import { closeDb, embedPending, kvGet, kvSet, stats } from './store.ts';
import { startWhatsApp, stopWhatsApp } from './whatsapp.ts';

if (config.role !== 'all' && !config.databaseUrl) {
  console.error(
    `[process] ROLE=${config.role} cần một Postgres dùng chung (DATABASE_URL). ` +
      'CSDL nhúng chỉ chạy được trong một tiến trình duy nhất (ROLE=all).',
  );
  process.exit(1);
}

const dbKind = await initDb();
const runsWeb = config.role !== 'worker';
const runsWorker = config.role !== 'web';

const app = runsWeb ? await buildServer() : null;
if (app) {
  await app.listen({ port: config.port, host: config.host });
  console.log(`\n  Chatbot nội bộ đang chạy: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
} else {
  console.log('\n  Tiến trình worker: nạp tài liệu, embedding, WhatsApp (không phục vụ web)');
}
console.log(`  Vai trò tiến trình: ${config.role}; CSDL: ${dbKind === 'postgres' ? 'Postgres (DATABASE_URL)' : `Postgres nhúng tại ${config.pgliteDir} (chỉ để chạy thử)`}`);
console.log(`  LLM: ${config.llm.model} @ ${config.llm.baseUrl} (tối đa ${config.llm.maxConcurrent} câu cùng lúc)`);
console.log(`  Embedding: ${config.embedding.provider} (${config.embedding.model}, ${config.embedding.dim} chiều)`);
console.log(`  Thư mục tài liệu công ty: ${config.docsDir}`);
if (bootstrap.created) {
  const where = bootstrap.passwordSource === 'env' ? 'giá trị ADMIN_CODE trong .env' : `nội dung tệp ${adminPasswordFile}`;
  console.log(`  Đã tạo tài khoản quản trị đầu tiên: tên đăng nhập "admin", mật khẩu là ${where}`);
}
if (runsWeb) {
  console.log(
    `  Khách chưa đăng nhập: ${(await guestAccessEnabled()) ? 'được hỏi trên dữ liệu chung (tắt trong tab Quản trị)' : 'không được truy cập (bật trong tab Quản trị)'}\n`,
  );
}

let syncing = false;
/** Quét thư mục tài liệu rồi embed phần còn chờ. Bỏ qua nếu lượt trước chưa xong (kho lớn quét lâu hơn 60 giây). */
const syncDocs = async (allowMassRemoval = false) => {
  if (syncing) return;
  syncing = true;
  try {
    const { added, removed } = await scanDocs({ allowMassRemoval });
    if (added || removed) console.log(`[docs] +${added} / -${removed} tài liệu`);
    await embedPending();
  } catch (err) {
    console.error('[docs] lỗi đồng bộ:', (err as Error).message);
  } finally {
    syncing = false;
  }
};

const timers: NodeJS.Timeout[] = [];
if (runsWorker) {
  // Nạp tài liệu công ty lúc khởi động, rồi quét lại định kỳ (cũng là lúc thử lại embedding bị lỗi).
  void syncDocs().then(async () => {
    const s = await stats().catch(() => null);
    if (s) console.log(`[index] ${s.announcements} thông báo, ${s.documents} tài liệu, ~${s.chunks} đoạn, ${s.forms} biểu mẫu, ${s.pendingEmbeddings} đoạn chờ embedding`);
  });
  timers.push(setInterval(() => void syncDocs(), 60_000));
  // Tiến trình web (ROLE=web) nhờ quét lại khi có tệp tải lên hoặc quản trị viên bấm "Quét lại".
  timers.push(
    setInterval(async () => {
      try {
        const request = await kvGet(RESCAN_REQUEST_KEY);
        if (!request) return;
        await kvSet(RESCAN_REQUEST_KEY, '');
        await syncDocs(request === 'prune');
      } catch (err) {
        console.error('[docs] không đọc được yêu cầu quét lại:', (err as Error).message);
      }
    }, 5000),
  );
  startWhatsApp().catch((err) => console.error('[whatsapp] không khởi động được:', (err as Error).message));
}

// Lỗi không ai bắt (vd ghi tệp phiên WhatsApp khi đĩa đầy): ghi lại thay vì để Node tự tắt cả server.
process.on('unhandledRejection', (reason) => {
  console.error('[process] promise bị từ chối mà không được xử lý:', reason);
});
// Ngoại lệ đồng bộ không ai bắt thì trạng thái tiến trình không còn tin được: ghi lại rồi thoát để được khởi động lại.
process.on('uncaughtException', (err) => {
  console.error('[process] lỗi không được xử lý, dừng server:', err);
  process.exit(1);
});

/** Hạn chờ các luồng trả lời đang chạy khi tắt máy; quá hạn thì cắt hết và thoát. */
const SHUTDOWN_GRACE_MS = 10_000;
let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const t of timers) clearInterval(t);
  if (runsWorker) stopWhatsApp();
  const force = setTimeout(() => {
    console.warn(`[process] quá ${SHUTDOWN_GRACE_MS / 1000} giây vẫn còn kết nối mở, cắt hết và thoát.`);
    app?.server.closeAllConnections();
    void closeDb().finally(() => process.exit(0));
  }, SHUTDOWN_GRACE_MS);
  force.unref();
  await app?.close().catch(() => {});
  clearTimeout(force);
  await closeDb().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
