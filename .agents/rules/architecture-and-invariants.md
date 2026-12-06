# Kiến trúc & Bất biến kỹ thuật

## Luồng dữ liệu chính

```text
WhatsApp (Baileys) ──┐            (tiến trình worker hoặc all)
                     ├─► src/ingest.ts ─► src/store.ts ─► Postgres + pgvector (src/db.ts)
Thư mục docs/ ───────┘                          │
                                                ▼
Web / API (/api/*, /api/v1/*) ◄─ src/rag.ts ◄─ search() [HNSW halfvec + tsvector → RRF]
        (tiến trình web hoặc all, chạy được nhiều bản)
```

- `ROLE=all` (mặc định) chạy tất cả trong một tiến trình; `ROLE=web` chỉ phục vụ HTTP; `ROLE=worker` quét tài liệu, embed, chạy WhatsApp (đúng một bản). `web`/`worker` bắt buộc có `DATABASE_URL`.
- Web nhờ worker quét lại bằng kv `docs_rescan_requested` (`'scan'` hoặc `'prune'`); worker công bố trạng thái WhatsApp ở kv `wa_state`.
- Không có `DATABASE_URL` thì dùng PGlite (Postgres nhúng) ở `data/pgdata`, chỉ một tiến trình được mở (tệp khoá `.chatbot-rag.lock`).

## Cơ sở dữ liệu (`src/db.ts`, migration trong `MIGRATIONS`)

- `sources`: thông báo (`wa:<msgId>`) và tài liệu (`doc:<relativePath>`), `department_id` (`NULL` = dùng chung, `-1` = chưa phân loại), `file_size`, `file_mtime`, `deleted`.
- `chunks`: đoạn văn bản, `embedding halfvec(EMBEDDING_DIM)` (chỉ mục HNSW `halfvec_ip_ops`), `model`, `fts tsvector` (cấu hình `simple` trên văn bản đã bỏ dấu, chỉ mục GIN), cùng bản sao `kind`/`department_id`/`deleted` của nguồn. Khoá ngoại tới `sources` có `ON DELETE CASCADE ON UPDATE CASCADE`.
- `resources`: link và tệp đính kèm (`UNIQUE(source_id, kind, url)`), giữ nguyên `id` khi sửa thông báo để không đứt liên kết `reports`.
- `reports`: báo lỗi biểu mẫu, cooldown 6 giờ trên thông báo WhatsApp (`NOTIFY_COOLDOWN_SECONDS`).
- `departments`, `users`, `user_departments`, `api_keys`, `sessions`, `login_failures`, `doc_skips`, `kv`, `audit_log`, `schema_migrations`.
- Đổi schema: thêm migration mới vào cuối `MIGRATIONS`; migration chạy trong transaction có `pg_advisory_xact_lock` nên nhiều tiến trình khởi động cùng lúc vẫn an toàn.

## Tìm kiếm (`src/store.ts`)

- Vector: `SET LOCAL hnsw.ef_search` + `hnsw.iterative_scan = relaxed_order` trong transaction, lọc quyền trên bản sao cột của `chunks`, sắp lại theo khoảng cách ở JS.
- Từ khoá: khớp đủ mọi âm tiết có nghĩa (bỏ `QUESTION_WORDS`), thiếu kết quả thì OR các cặp âm tiết liền nhau; xếp hạng `ts_rank_cd`.
- Gộp bằng RRF (`K = 60`), luôn kiểm quyền lại trên `sources` trước khi trả.

## Đặc thù Baileys 7.0.1 (`src/whatsapp.ts`)

- Giữ nguyên bản vá `companion_reg_refresh` + `qrWithSecret()` và `fetchLatestWaWebVersion()`.
- Dùng `Browsers.windows('Desktop')` khi `syncHistory = true` (tránh lỗi 428 với `Browsers.macOS('Desktop')`).
- Mọi xử lý tin nhắn mới và `messages.update` (thu hồi/sửa) phải đi qua `enqueueTask()` để lỗi một tin không làm kẹt hàng đợi.
- Đọc kích thước tệp đính kèm bằng `toByteSize()`, không dùng `toSeconds()`.

## Giao diện Web (`public/`)

- Không dùng bundler hay framework; giữ HTML/CSS/JS thuần, tương thích dark/light theme.
- `public/app.js` render Markdown tối giản an toàn (`renderInline` bảo vệ inline code bằng placeholder trước khi xử lý link/trích dẫn, hỗ trợ bảng và fenced code block).
- `public/admin.js` tách biệt hoàn toàn, chỉ gắn DOM qua `el()` và `textContent`. Danh sách tài khoản phân trang (`?q=&limit=&offset=`, tổng ở header `X-Total-Count`).
