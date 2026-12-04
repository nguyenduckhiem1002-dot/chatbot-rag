import { config } from './config.ts';
import { scanDocs } from './ingest.ts';
import { adminPasswordFile, guestAccessEnabled } from './accounts.ts';
import { bootstrap, buildServer } from './server.ts';
import { embedPending, stats } from './store.ts';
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
console.log(`  Khách chưa đăng nhập: ${guestAccessEnabled() ? 'được hỏi trên dữ liệu chung (tắt trong tab Quản trị)' : 'không được truy cập'}\n`);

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

const shutdown = async () => {
  clearInterval(timer);
  stopWhatsApp();
  await app.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
