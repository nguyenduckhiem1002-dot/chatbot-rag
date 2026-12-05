# Quy chuẩn kiểm thử & xác minh

## Nguyên tắc test đơn vị & tích hợp (`test/*.test.ts`)

- Luôn đặt `DATA_DIR` và `DOCS_DIR` vào thư mục tạm (`fs.mkdtempSync(path.join(os.tmpdir(), ...))`) trước khi dynamic `import()` các module `src/*`.
- Dùng `WA_ENABLED=false` và `IMAGE_OCR=false` trong test không cần mạng/LLM.
- Dùng `setEmbedder(...)` với embedder túi-từ (BoW) giả lập khi test tìm kiếm/cache để chạy nhanh dưới 1 giây.
- Dùng `app.inject()` của Fastify để test HTTP routes, cookie phiên, API key và phân quyền RBAC mà không cần mở port thật.
- Luôn dọn `app.close()`, `store.closeDb()`, và `fs.rmSync(dataDir, { recursive: true, force: true })` trong `after()`.

## Cổng xác minh trước khi kết thúc task

1. Chạy `npm run harness:check` (bao gồm kiểm tra bất biến tĩnh, `tsc --noEmit`, và `node --test test/*.test.ts`).
2. Nếu thay đổi system prompt, logic `rag.ts` hoặc `store.ts` ảnh hưởng trực tiếp tới câu trả lời LLM, ghi chú rõ trong báo cáo nếu `npm run test:e2e` chưa được chạy (hoặc chạy nếu có LLM cục bộ).
3. Cập nhật `.agents/progress/tasks.md` và chạy `npm run harness:log` cho các mốc quan trọng.
