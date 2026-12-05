# Kiến trúc & Bất biến kỹ thuật

## Luồng dữ liệu chính

```text
WhatsApp (Baileys) ──┐
                     ├─► src/ingest.ts ─► src/store.ts (SQLite WAL + FTS5 + Vector Cache)
Thư mục docs/ ───────┘                          │
                                                ▼
Web / API (/api/*, /api/v1/*) ◄─ src/rag.ts ◄─ search() [Vector + FTS5 → RRF]
```

## Cơ sở dữ liệu (`data/app.db`)

- `sources`: Lưu cả thông báo (`wa:<msgId>`) và tài liệu (`doc:<relativePath>`), cột `department_id` (`NULL` = dùng chung), `file_size`, `file_mtime`, `deleted`.
- `chunks` + `chunks_fts`: Lưu đoạn văn bản, vector nhúng (`BLOB`), `model` (đã đánh index `chunks_model`), và chỉ mục toàn văn không dấu `unicode61`.
- `resources`: Link và tệp đính kèm (`UNIQUE(source_id, kind, url)`), giữ nguyên `id` khi sửa thông báo để không đứt liên kết `reports`.
- `reports`: Báo lỗi biểu mẫu (index `reports_resource`), có cooldown 6 giờ trên thông báo WhatsApp (`NOTIFY_COOLDOWN_SECONDS`).
- `departments`, `users`, `user_departments`, `api_keys`, `sessions`, `doc_skips`, `kv`.

## Đặc thù Baileys 7.0.1 (`src/whatsapp.ts`)

- Giữ nguyên bản vá `companion_reg_refresh` + `qrWithSecret()` và `fetchLatestWaWebVersion()`.
- Dùng `Browsers.windows('Desktop')` khi `syncHistory = true` (tránh lỗi 428 với `Browsers.macOS('Desktop')`).
- Mọi xử lý tin nhắn mới và `messages.update` (thu hồi/sửa) phải đi qua `enqueueTask()` để lỗi một tin không làm kẹt hàng đợi.
- Đọc kích thước tệp đính kèm bằng `toByteSize()`, không dùng `toSeconds()`.

## Giao diện Web (`public/`)

- Không dùng bundler hay framework; giữ HTML/CSS/JS thuần, tương thích dark/light theme.
- `public/app.js` render Markdown tối giản an toàn (`renderInline` bảo vệ inline code bằng placeholder trước khi xử lý link/trích dẫn, hỗ trợ bảng và fenced code block).
- `public/admin.js` tách biệt hoàn toàn, chỉ gắn DOM qua `el()` và `textContent`.
