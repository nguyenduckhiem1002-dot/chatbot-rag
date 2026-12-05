# AGENTS.md — Quy ước kỹ thuật cho Chatbot-RAG

Chatbot RAG nội bộ (WhatsApp Community + tài liệu công ty) chạy trên **Node.js ≥ 24** với TypeScript thuần (không cần bước build), SQLite (`node:sqlite` + FTS5), Fastify và Vanilla JS.

## Bản đồ mã nguồn

- [src/index.ts](src/index.ts) — Khởi động server, vòng quét tài liệu mỗi 60s, khởi tạo WhatsApp.
- [src/config.ts](src/config.ts) — Đọc biến môi trường (`.env`), chuẩn hóa cấu hình.
- [src/store.ts](src/store.ts) — SQLite schema, `saveSource`, `moveDocumentSource`, `embedPending`, vector cache trong RAM, tìm kiếm lai (Vector + FTS5 + RRF).
- [src/ingest.ts](src/ingest.ts) — Nạp thông báo WhatsApp và quét bất đồng bộ thư mục tài liệu (`scanDocs`).
- [src/rag.ts](src/rag.ts) — `prepare()` dựng ngữ cảnh có trích dẫn `[n]` và mở rộng neighbor chunks; `answer()` stream câu trả lời.
- [src/accounts.ts](src/accounts.ts) — Tài khoản, vai trò (`admin` / `manager` / `user`), phòng ban, API key, phiên đăng nhập (`sessions` trong SQLite).
- [src/server.ts](src/server.ts) — Fastify routes (`/api/*` và `/api/v1/*`), SSE chat, kiểm tra quyền & đường dẫn tệp (`resolveWithin`).
- [src/whatsapp.ts](src/whatsapp.ts) — Baileys 7.0.1, chọn nhóm, xử lý sửa/thu hồi/lịch sử, gửi báo lỗi.
- [src/embeddings.ts](src/embeddings.ts) — Local ONNX (`@huggingface/transformers`) và OpenAI-compatible embeddings.
- [src/extract.ts](src/extract.ts), [src/text.ts](src/text.ts), [src/reports.ts](src/reports.ts) — Trích văn bản, chuẩn hóa tiếng Việt không dấu, báo lỗi biểu mẫu.
- [public/app.js](public/app.js), [public/admin.js](public/admin.js) — Giao diện web không framework.

## Bất biến kỹ thuật bắt buộc (Invariants)

1. **Node.js ≥ 24 Native TypeScript**: Giữ nguyên `erasableSyntaxOnly` và `verbatimModuleSyntax` trong `tsconfig.json`. Luôn dùng đuôi `.ts` trong import nội bộ. Không thêm framework hay build step nếu không thực sự cần.
2. **Phân quyền trước khi gọi LLM (Pre-LLM RBAC)**: Mọi truy vấn dữ liệu phải đi qua `visibleSql()` / `canSee()` tại tầng lưu trữ và `requireRead` / `requireRole` / `requireAdmin` ở server. Không bao giờ dựa vào system prompt để lọc quyền phòng ban.
3. **Đồng bộ SQLite & Vector Cache**: Mọi thao tác sửa/xóa/chuyển phòng ban trên `sources` hoặc `chunks` phải gọi `resyncCache()` hoặc `cacheEmbedded()`. Khi ghi vector phải giữ điều kiện `WHERE id = ? AND content = ?`. Khi đổi thư mục/phòng ban tài liệu dùng `moveDocumentSource()` để giữ nguyên embedding và báo lỗi.
4. **Bảo mật & Riêng tư**:
   - Mật khẩu băm `scrypt` + `timingSafeEqual` + `DUMMY_HASH`; token phiên & API key chỉ lưu SHA-256.
   - Đọc/xóa/di chuyển tệp trên đĩa phải kiểm tra qua `resolveWithin()` (dùng `fs.realpathSync` chống symlink traversal).
   - Không bao giờ hiển thị số điện thoại người đăng WhatsApp ra web hoặc đưa cho LLM (`publicName`, `looksLikePhone`).
   - Frontend: dùng `el()`, `textContent`, `escapeHtml()`; `public/admin.js` tuyệt đối không dùng `innerHTML`.
5. **Chịu tải kho tài liệu lớn**: Duyệt thư mục bằng `fs.promises.readdir` bất đồng bộ; dùng `(file_size, file_mtime)` và `doc_skips` để tránh đọc lại; giữ cơ chế `MASS_REMOVAL_MIN` và hàng đợi `scanDocs()`/`embedPending()`.
6. **Quy trình tiến độ & kiểm tra**: Trước khi bắt đầu task chạy `npm run harness:status`. Sau khi hoàn thành hoặc trước khi kết thúc lượt, chạy `npm run harness:check` và ghi nhận tiến độ vào `.agents/progress/tasks.md` cùng `npm run harness:log`.

## Lệnh nhanh

| Lệnh | Mục đích |
| --- | --- |
| `npm run typecheck` | Kiểm tra kiểu TypeScript (`tsc --noEmit`) |
| `npm test` | Chạy toàn bộ unit & integration tests (không cần LLM) |
| `npm run test:e2e` | Chạy test guardrails với LLM + embedding thật |
| `npm run harness:status` | Xem nhánh git, nhật ký gần đây và việc đang mở |
| `npm run harness:log -- --task <id> --status <status> --summary "..."` | Ghi một mốc tiến độ vào `.agents/progress/log.jsonl` |
| `npm run harness:check` | Chạy kiểm tra bất biến tĩnh + `typecheck` + `npm test` (thêm `-- --record` để tự ghi log `verified`) |
