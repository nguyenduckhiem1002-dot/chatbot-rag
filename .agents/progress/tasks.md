# Tiến độ dự án Chatbot-RAG

## Trạng thái hiện tại

- **Giai đoạn**: Đã hoàn tất các bản vá ổn định, bảo mật & xây dựng Agent Harness.
- **Kiểm tra gần nhất**: `npm run harness:check` (typecheck + toàn bộ unit/integration & harness tests).

## Đang làm

- (Chưa có việc đang dở; chọn từ Hàng đợi bên dưới để bắt đầu.)

## Đã hoàn thành

- [x] **2026-12-06** — Sửa nhóm lỗi nhanh từ review scale (không đổi kiến trúc), thêm `test/hardening.test.ts` (10 test):
  - Bảo mật: thư mục cấp 1 không trùng phòng ban → "chưa phân loại" (`UNCLASSIFIED_DEPARTMENT = -1`, chỉ quản trị viên thấy; `DOCS_UNMATCHED_FOLDERS=shared` để giữ hành vi cũ); khách tắt theo mặc định; `search()` kiểm quyền lại trên CSDL ở bước cuối; cache vector tự nạp lại khi `PRAGMA data_version` đổi (tiến trình khác ghi CSDL).
  - Hiệu năng: huỷ tài liệu pdf.js (heap phẳng sau 300 PDF); `resyncCache` đi đúng index `chunks_source` (dấu `+c.model`); index phủ `sources_doc_index` cho `listDocumentIndex`; `/api/session` không còn COUNT; `/documents`, `/announcements` chỉ kéo 2.000 ký tự đầu (`listSourcePreviews`).
  - Nạp tài liệu: ghi nhớ tệp trích lỗi hoặc vượt `DOCS_MAX_FILE_MB` (mặc định 100) vào `doc_skips`; cảnh báo khi cắt ở 400.000 ký tự; vòng gỡ hàng loạt nhường event loop mỗi 50 tài liệu.
  - Web: đăng nhập chỉ đếm lần sai, khoá theo tên (IP được gấp 10); giới hạn sai mật khẩu hiện tại khi đổi mật khẩu; rate limit `/api/v1/search`; SVG/HTML luôn tải về kèm CSP sandbox; SSE ping 15 giây; `/healthz`; `busy_timeout` 5 giây; tắt máy có hạn chờ 10 giây; bắt `unhandledRejection`/`uncaughtException`; `LOG_LEVEL` bật log Fastify.

- [x] **2026-12-06** — Mở nguồn theo MIT: thêm `LICENSE` (Copyright "Chatbot-RAG contributors"), `license` + `repository` trong `package.json`, mục "Giấy phép" trong README (nhãn hiệu Casla, phông OFL, `libsignal` GPL-3.0, `libvips` LGPL), đổi liên kết trong `AGENTS.md` sang đường dẫn tương đối. Rà soát: không có bí mật trong mã và lịch sử git. Chưa commit, chưa push. `harness:check` dừng ở typecheck do `src/` đang được phiên khác sửa dở.

- [x] **2026-12-05** — Review khả năng scale (5.000 người dùng, 200-500 GB tài liệu): 5 chiều review + benchmark thực nghiệm + kiểm chứng phản biện, chỉ đọc, không sửa mã. Kết luận: trần hiện tại khoảng 100-300 nghìn đoạn (vài GB đến ~15 GB tài liệu); mục tiêu cần 2,7-33 triệu đoạn. Các việc rút ra đã đưa vào Hàng đợi.

- [x] **2026-12-05** — Xử lý toàn bộ góp ý từ code review: hàng đợi `while (pending)` cho `scanDocs()`, dọn bản ghi mồ côi trùng `newId` trong `moveDocumentSource()`, phân tách `conversationId` + giới hạn kích thước `activity.jsonl`, mở rộng `pre-tool-safety.mjs`, gộp overlap khi nối neighbor chunks ở `rag.ts`, bảo vệ Markdown link ở `app.js` và dọn import thừa ở `server.ts`.
- [x] **2026-12-05** — Thiết lập Agent Harness cho repo (`AGENTS.md`, `.agents/rules/`, `.agents/skills/`, `.agents/hooks.json`, `.agents/progress/`, `scripts/harness.ts`, `test/harness.test.ts`).

- [x] **2026-12-05** — Sửa lỗi logic & bảo mật cốt lõi:
  - Lưu phiên đăng nhập vào SQLite (`sessions`), thêm `TRUST_PROXY` và `COOKIE_SECURE`, tự dọn `rateLimiter`, kiểm tra đường dẫn qua `resolveWithin()` (`fs.realpathSync`).
  - Thêm `moveDocumentSource()` giữ nguyên vector đã embed và liên kết `reports` khi chuyển phòng ban tài liệu; cập nhật `public/admin.js` giữ ID mới.
  - Chuyển `walk()` sang bất đồng bộ và xếp hàng `scanDocs()` khi chạy chồng.
  - Sửa `listResources()` không bị giới hạn 500 trước khi lọc từ khóa; sửa `toByteSize()` và `enqueueTask()` trong `src/whatsapp.ts`.
  - Mở rộng neighbor chunks (`idx ± 1`) trong `src/rag.ts`; hỗ trợ bảng Markdown, fenced code block và bảo vệ inline code trong `public/app.js`.

## Hàng đợi (Backlog)

### Từ review scale 2026-12-05 — thay đổi kiến trúc (cần quyết định trước)

- [ ] Thay quét vector tuyến tính trong RAM bằng chỉ mục ANN có lọc quyền (pgvector / Qdrant); sửa câu MATCH FTS5 (OR mọi âm tiết khớp gần 100% kho).
- [ ] Tách embedding khỏi tiến trình web (dịch vụ embedding GPU hoặc worker thread); tách worker nạp tài liệu khỏi web.
- [ ] SSO/OIDC + ánh xạ nhóm sang phòng ban; ACL nhiều-nhiều; audit log; sao lưu/khôi phục; migration có phiên bản.
- [ ] Giới hạn đồng thời + hàng đợi cho LLM; xác định năng lực thật của cổng LLM cho 5.000 người.

### Khác

- [ ] Hỗ trợ trích xuất nội dung `.xlsx` và OCR PDF scan (tận dụng `describeImage` khi `extractText` ra rỗng).
- [ ] Kiểm thử thực tế trên nhóm WhatsApp thật: tin mới realtime, sửa/thu hồi tin, và gửi tin nhắn báo lỗi trực tiếp.
- [ ] Bổ sung audit log cho các thao tác quản trị (`/api/admin/*`) và phân trang `GET /api/documents`.
- [ ] Thêm `npm run test:e2e` vào pipeline kiểm tra định kỳ khi có 9router/LLM chạy sẵn.

## Ghi chú kỹ thuật / Rủi ro

- `npm run test:e2e` cần LLM thật (mặc định 9router tại `localhost:20128`) và model `Xenova/bge-m3` trong `data/models/`.
- Không chạy test trực tiếp vào `data/wa-auth/` hay `data/app.db` thật.
