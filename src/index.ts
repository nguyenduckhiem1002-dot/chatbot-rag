import { config } from './config.ts';
import { scanDocs } from './ingest.ts';
import { adminPasswordFile, guestAccessEnabled } from './accounts.ts';
import { bootstrap, buildServer } from './server.ts';
import { closeDb, embedPending, stats } from './store.ts';
import { startWhatsApp, stopWhatsApp } from './whatsapp.ts';

const app = await buildServer();
await app.listen({ port: config.port, host: config.host });
console.log(`\n  Chatbot nội bộ đang chạy: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
console.log(`  LLM: ${config.llm.model} @ ${config.llm.baseUrl}`);
console.log(`  Embedding: ${config.embedding.provider} (${config.embedding.model})`);
console.log(`  Thư mục tài liệu công ty: ${config.docsDir}`);
if (bootstrap.created) {
  const where = bootstrap.passwordSource === 'env' ? 'giá trị ADMIN_CODE trong .env' : `nội dung tệp ${adminPasswordFile}`;
  console.log(`  Đã tạo tài khoản quản trị đầu tiên: tên đăng nhập "admin", mật khẩu là ${where}`);
}
console.log(`  Khách chưa đăng nhập: ${guestAccessEnabled() ? 'được hỏi trên dữ liệu chung (tắt trong tab Quản trị)' : 'không được truy cập (bật trong tab Quản trị)'}\n`);

const syncDocs = async () => {
  try {
    const { added, removed } = await scanDocs();
    if (added || removed) console.log(`[docs] +${added} / -${removed} tài liệu`);
    await embedPending();
  } catch (err) {
    console.error('[docs] lỗi đồng bộ:', (err as Error).message);
  }
};

// Nạp tài liệu công ty lúc khởi động, rồi quét lại định kỳ (cũng là lúc thử lại embedding bị lỗi).
void syncDocs().then(() => {
  const s = stats();
  console.log(`[index] ${s.announcements} thông báo, ${s.documents} tài liệu, ${s.chunks} đoạn, ${s.forms} biểu mẫu`);
});
const timer = setInterval(syncDocs, 60_000);

startWhatsApp().catch((err) => console.error('[whatsapp] không khởi động được:', (err as Error).message));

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
  clearInterval(timer);
  stopWhatsApp();
  const force = setTimeout(() => {
    console.warn(`[process] quá ${SHUTDOWN_GRACE_MS / 1000} giây vẫn còn kết nối mở, cắt hết và thoát.`);
    app.server.closeAllConnections();
    closeDb();
    process.exit(0);
  }, SHUTDOWN_GRACE_MS);
  force.unref();
  await app.close().catch(() => {});
  clearTimeout(force);
  closeDb();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
