---
name: rag-retrieval-tuning
description: >-
  Use this skill when modifying chunking, Vietnamese text normalization, Postgres
  full-text (tsvector) or pgvector HNSW search, RRF scoring, neighbor chunk expansion, embedding model profiles,
  or RAG prompt construction in src/text.ts, src/store.ts, src/rag.ts, or src/embeddings.ts.
---

# Tinh chỉnh RAG & Tìm kiếm lai (RAG Retrieval Tuning)

## Các tệp liên quan

- `src/text.ts`: `stripDiacritics`, `tokenize`, `chunkText(text, 900, 120)`.
- `src/embeddings.ts`: `profileFor(model)` (E5, BGE, Qwen3-Embedding), `l2normalize`, `createLocalEmbedder`, `createOpenAIEmbedder`.
- `src/store.ts`: `embeddingText()`, `embedPending()`, `writeVectors()`, `vectorSearch()` (HNSW `halfvec`, `hnsw.ef_search` = `HNSW_EF_SEARCH`, `iterative_scan = relaxed_order`), `keywordQuery()`/`keywordSearch()` (tsvector `simple` không dấu, `QUESTION_WORDS`, cặp âm tiết `<->`), `search()` (RRF với `K = 60`).
- `src/db.ts`: schema `chunks` (cột `embedding`, `fts`, bản sao `kind`/`department_id`/`deleted`) và chỉ mục trong `MIGRATIONS`.
- `src/rag.ts`: `prepare()`, `SYSTEM_PROMPT`, mở rộng neighbor chunks (`idx ± 1`, tối đa 4 đoạn mỗi nguồn dài > 1800 ký tự).

## Quy trình thay đổi an toàn

1. **Giữ đồng bộ bản sao cột trên `chunks`**: Nếu thay đổi `saveSource`, `markDeleted`, `setSourceDepartment`, `moveDocumentSource`, hoặc `removeSource`, phải cập nhật `chunks.kind/department_id/deleted` trong cùng transaction (chỉ dùng `tx`, không gọi `db.*` bên trong).
2. **Giữ điều kiện chống race condition**: Khi ghi vector trong `writeVectors()`, luôn giữ `WHERE c.id = v.id AND c.content = v.content` để tránh ghi vector của nội dung cũ lên đoạn vừa được sửa.
   - Giữ điều kiện model dạng `coalesce(c.model,'') = ?` trong `vectorSearch()`; nếu đổi, kiểm lại bằng test EXPLAIN trong `test/architecture.test.ts` rằng planner vẫn dùng chỉ mục HNSW.
   - Đổi `EMBEDDING_DIM` cần CSDL mới (cột `halfvec(n)` cố định số chiều).
3. **Đổi model hoặc tiền tố embedding**: Phải phản ánh vào `embedder.id` trong `src/embeddings.ts` để `PENDING` tự động nhận diện và embed lại các đoạn cũ.
4. **Giữ nguyên phân vùng RBAC**: Mọi thay đổi ở `vectorSearch()` và `keywordSearch()` đều phải giữ bộ lọc `canSee()` / `visibleSql(visibility)`.
5. **Kiểm tra sau khi sửa**:
   - Chạy `npm run harness:check` để xác minh `test/pipeline.test.ts`, `test/scale.test.ts`, `test/embeddings.test.ts`, `test/architecture.test.ts`.
   - Nếu sửa `SYSTEM_PROMPT` hoặc `prepare()`, khuyến nghị chạy thêm `npm run test:e2e` với LLM thật để kiểm tra guardrails.
