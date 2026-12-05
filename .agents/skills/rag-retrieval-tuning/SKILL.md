---
name: rag-retrieval-tuning
description: >-
  Use this skill when modifying chunking, Vietnamese text normalization, FTS5 or
  vector search, RRF scoring, neighbor chunk expansion, embedding model profiles,
  or RAG prompt construction in src/text.ts, src/store.ts, src/rag.ts, or src/embeddings.ts.
---

# Tinh chỉnh RAG & Tìm kiếm lai (RAG Retrieval Tuning)

## Các tệp liên quan

- `src/text.ts`: `stripDiacritics`, `tokenize`, `chunkText(text, 900, 120)`.
- `src/embeddings.ts`: `profileFor(model)` (E5, BGE, Qwen3-Embedding), `l2normalize`, `createLocalEmbedder`, `createOpenAIEmbedder`.
- `src/store.ts`: `embeddingText()`, `embedPending()`, `vectorCache` (`resyncCache`, `cacheEmbedded`), `vectorSearch()`, `keywordSearch()`, `search()` (RRF với `K = 60`).
- `src/rag.ts`: `prepare()`, `SYSTEM_PROMPT`, mở rộng neighbor chunks (`idx ± 1`, tối đa 4 đoạn mỗi nguồn dài > 1800 ký tự).

## Quy trình thay đổi an toàn

1. **Giữ đồng bộ Vector Cache**: Nếu thay đổi `saveSource`, `markDeleted`, `setSourceDepartment`, `moveDocumentSource`, hoặc `removeSource`, phải gọi `resyncCache()` với `oldChunks` lấy *trước* transaction.
2. **Giữ điều kiện chống race condition**: Khi ghi vector trong `runEmbedding()`, luôn giữ `WHERE id = ? AND content = ?` để tránh ghi vector của nội dung cũ lên đoạn vừa được sửa.
3. **Đổi model hoặc tiền tố embedding**: Phải phản ánh vào `embedder.id` trong `src/embeddings.ts` để `PENDING` tự động nhận diện và embed lại các đoạn cũ.
4. **Giữ nguyên phân vùng RBAC**: Mọi thay đổi ở `vectorSearch()` và `keywordSearch()` đều phải giữ bộ lọc `canSee()` / `visibleSql(visibility)`.
5. **Kiểm tra sau khi sửa**:
   - Chạy `npm run harness:check` để xác minh `test/pipeline.test.ts`, `test/scale.test.ts`, `test/embeddings.test.ts`.
   - Nếu sửa `SYSTEM_PROMPT` hoặc `prepare()`, khuyến nghị chạy thêm `npm run test:e2e` với LLM thật để kiểm tra guardrails.
