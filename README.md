# Trợ lý nội bộ — Chatbot RAG cho thông báo WhatsApp và tài liệu công ty

Bot liên kết với một số WhatsApp, nghe **nhóm thông báo của Community**, đưa mọi thông báo (chữ, link, tệp, ảnh) vào chỉ mục RAG cùng với **tài liệu công ty**. Nhân viên hỏi lại trên **web chat**, tìm nhanh biểu mẫu và **báo lỗi biểu mẫu** cho người đã đăng.

```
Nhóm thông báo WhatsApp ──(Baileys, linked device)──┐
                                                    ├─► ingest ─► Postgres + pgvector (văn bản + vector + FTS) ─► tìm kiếm lai ─► LLM ─► Web chat
Thư mục tài liệu công ty (pdf, docx, md, txt) ──────┘                         │
                                                          Báo lỗi biểu mẫu ◄──┘──► nhắn WhatsApp riêng cho người đăng
```

## Chạy thử

Cần Node.js 24 trở lên.

```bash
npm install
```

```bash
npm run seed-demo
```

```bash
npm start
```

Mở http://localhost:3000. `seed-demo` nạp 5 thông báo mẫu và 1 tài liệu mẫu để hỏi thử ngay; gỡ bằng `npm run seed-demo -- --clear`.

Cấu hình nằm trong `.env` (chép từ `.env.example`). Mặc định không cần tạo `.env`:

| Phần | Mặc định |
| --- | --- |
| LLM trả lời | `ag/gemini-4-hydrogen` qua 9router tại `http://localhost:20128/v1`, khoá lấy từ biến `NINEROUTER_API_KEY` |
| Embedding | `Xenova/bge-m3` chạy ngay trên máy bằng CPU, lần đầu tải ~560MB (9router hiện không có provider nào hỗ trợ embedding) |
| Cơ sở dữ liệu | Postgres nhúng (PGlite + pgvector) trong `data/pgdata`, không cần cài gì; chỉ để chạy thử, dùng thật thì đặt `DATABASE_URL` (xem mục Triển khai cho doanh nghiệp) |
| Dữ liệu khác | thư mục `data/` (tệp đính kèm, phiên WhatsApp, model) |

Đổi sang LLM khác: sửa `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (mọi endpoint kiểu OpenAI đều dùng được). Đổi embedding sang API: `EMBEDDING_PROVIDER=openai` cùng `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY`, `EMBEDDING_MODEL`; các đoạn cũ tự được embed lại.

Model embedding local khác: đặt `EMBEDDING_MODEL`. Họ E5, BGE và Qwen3-Embedding đã có sẵn quy ước riêng (tiền tố, cách gộp vector) trong `src/embeddings.ts`. Đo trên 40 câu hỏi tiếng Việt tự soạn: `bge-m3` đúng hạng 1 ở 93% số câu, `multilingual-e5-small` 75%, Qwen3-Embedding-0.6B bản nén 8-bit 65% (bản nén làm lệch vector; bản không nén 2,4GB chưa đo).

## Liên kết WhatsApp

1. Dùng **một SIM riêng cho bot** và thêm số đó vào Community (để nó thấy nhóm thông báo).
2. `npm start`, đăng nhập bằng tài khoản quản trị (xem mục Tài khoản, vai trò và phòng ban), mở tab **Quản trị** (hoặc xem terminal) và quét mã QR bằng WhatsApp của số bot: *Thiết bị đã liên kết → Liên kết thiết bị*. Muốn dùng mã ghép nối thay QR thì đặt `WA_PAIRING_PHONE`.
3. Trong tab Quản trị, chọn nhóm thông báo của Community, chọn phòng ban mà thông báo của nhóm thuộc về (mặc định là dùng chung) rồi bấm **Lưu nhóm và phân vùng**. Tin lịch sử WhatsApp gửi về lúc liên kết sẽ được nạp cho nhóm đó. Nếu đã biết tên nhóm, đặt `WA_GROUP_NAME` trong `.env` để bot tự chọn ngay khi liên kết xong.

Sau đó bot tự xử lý: tin mới, tin được sửa (cập nhật chỉ mục), tin bị thu hồi (gỡ khỏi chỉ mục), tệp PDF/DOCX/TXT (trích chữ), ảnh (LLM đọc chữ trong ảnh, tắt bằng `IMAGE_OCR=false`), link (tự nhận diện Google Forms, Microsoft Forms, …).

> **Rủi ro cần biết.** Baileys là thư viện không chính thức, hoạt động như WhatsApp Web. Việc này trái điều khoản của WhatsApp và số có thể bị khoá, nên đừng dùng số cá nhân hay số quan trọng. Bot chỉ đọc nhóm và thỉnh thoảng gửi tin báo lỗi; mỗi biểu mẫu chỉ nhắn người đăng tối đa một lần trong 6 giờ.

## Tài liệu công ty

Chép tệp `.pdf`, `.docx`, `.md`, `.txt`, `.csv`, `.html` vào `data/docs/` (hoặc thư mục đặt ở `DOCS_DIR`), hay tải lên trong tab **Tài liệu công ty** (quản trị viên, hoặc quản lý phòng ban cho phòng ban của mình). Tệp trong thư mục con `data/docs/<mã-phòng-ban>/` thuộc riêng phòng ban đó. Thư mục được quét lại mỗi phút: tệp mới hoặc đã sửa được nạp, tệp bị xoá được gỡ. PDF dạng ảnh scan chưa đọc được. Tệp lớn hơn `DOCS_MAX_FILE_MB` (mặc định 100 MB) hoặc trích chữ bị lỗi được ghi nhớ và bỏ qua cho tới khi tệp được sửa; văn bản dài hơn 400.000 ký tự chỉ được đánh chỉ mục phần đầu (có cảnh báo trong log).

Với kho lớn (hàng chục nghìn tệp):

- Lượt quét nhận biết tệp đã đổi bằng kích thước và ngày sửa, không mở lại tệp chưa đổi. Tệp bị sửa mà giữ nguyên cả hai thì không được nhận ra; khi đó lưu lại tệp một lần nữa.
- Chỉ mục không bị gỡ khi thư mục tài liệu biến mất (ổ mạng bị ngắt), khi có thư mục con không đọc được, hoặc khi quá nửa kho (và hơn 20 tài liệu) vắng mặt cùng lúc. Nếu đúng là đã dọn kho, chạy `npm run ingest-docs -- --prune` hoặc gọi `POST /api/admin/rescan`.
- Embedding ngắt giữa chừng thì lần chạy sau làm tiếp từ chỗ dở.

## Tài khoản, vai trò và phòng ban

Quyền được kiểm tra ở server cho từng yêu cầu; giao diện chỉ ẩn/hiện nút.

| | Khách (chưa đăng nhập) | Nhân viên | Quản lý phòng ban | Quản trị viên |
| --- | --- | --- | --- | --- |
| Hỏi đáp, xem thông báo, biểu mẫu, tài liệu **dùng chung**; gửi báo lỗi | ✅ nếu bật | ✅ | ✅ | ✅ |
| Hỏi đáp và xem dữ liệu **của phòng ban mình** | ❌ | ✅ | ✅ | ✅ mọi phòng ban |
| Tải lên / xoá tài liệu, xem báo lỗi của phòng ban mình | ❌ | ❌ | ✅ | ✅ |
| Tải lên / xoá tài liệu dùng chung | ❌ | ❌ | ❌ | ✅ |
| Phòng ban, tài khoản, khoá API, WhatsApp, chuyển dữ liệu giữa các phân vùng | ❌ | ❌ | ❌ | ✅ |

**Phòng ban là phân vùng dữ liệu.** Mỗi thông báo hoặc tài liệu thuộc đúng một phòng ban, hoặc là dữ liệu *dùng chung* (ai cũng thấy). Việc lọc nằm ngay trong câu truy vấn tìm kiếm, nên trợ lý không bao giờ nhận được đoạn văn mà người hỏi không được thấy, và không thể bị dụ kể ra.

- **Tài khoản quản trị đầu tiên** tên `admin`, được tạo khi hệ thống chưa có tài khoản nào. Mật khẩu lấy từ `ADMIN_CODE`; nếu để trống, server tự sinh và lưu ở `data/admin-code.txt`. Quên mật khẩu: `npm run reset-admin`.
- **Tab Quản trị** (chỉ quản trị viên): thêm/đổi tên/xoá phòng ban; tạo tài khoản, đặt vai trò và phòng ban, đặt lại mật khẩu, khoá hoặc xoá tài khoản; tạo và thu hồi khoá API; chọn phòng ban cho thông báo từ nhóm WhatsApp; chuyển từng thông báo/tài liệu sang phân vùng khác; bật/tắt quyền của khách; xem **nhật ký quản trị** (ai làm gì, lúc nào, từ IP nào; không bao giờ ghi mật khẩu hay khoá).
- **Nhập tài khoản hàng loạt**: tab Quản trị → Tài khoản → **Nhập từ CSV** (hoặc `POST /api/admin/users/import` với thân `text/csv` hay `{ "csv": "..." }`). Dòng đầu là tiêu đề, phân cách bằng `,` hoặc `;`, tên cột tiếng Anh hay tiếng Việt đều được:

  ```csv
  username,name,role,departments,password
  lan.nguyen,Nguyễn Lan,user,ke-toan,
  minh.tran,Trần Minh,manager,ke-toan|nhan-su,
  ```

  `role` là `user` (mặc định), `manager` hoặc `admin`; `departments` là mã hoặc tên phòng ban, nhiều phòng ban cách nhau bằng `|`. Để trống `password` thì hệ thống tự sinh và chỉ hiện **một lần** trong kết quả (có nút tải danh sách về). Tài khoản đã có thì bỏ qua, không sửa. Tối đa 10.000 dòng mỗi lần.
- **Tài liệu theo phòng ban**: mỗi phòng ban có một thư mục con `data/docs/<mã-phòng-ban>/` (tạo sẵn khi thêm phòng ban). Tệp nằm trong thư mục con thuộc phòng ban đó, tệp nằm ngay trong `data/docs/` là dùng chung. Tệp trong thư mục cấp 1 không trùng mã phòng ban nào là **chưa phân loại**: chỉ quản trị viên thấy, cho tới khi tạo phòng ban có mã trùng tên thư mục hoặc chuyển tệp đi (đặt `DOCS_UNMATCHED_FOLDERS=shared` để coi chúng là dùng chung như phiên bản cũ).
- **Khách**: mặc định tắt, mọi người phải đăng nhập. Bật trong tab Quản trị thì ai mở được trang cũng hỏi được trên dữ liệu dùng chung.
- Mật khẩu lưu dạng băm scrypt. Luôn phải còn ít nhất một quản trị viên đang hoạt động. Đổi mật khẩu hoặc khoá tài khoản thì các phiên đang mở của người đó mất hiệu lực.
- Mặc định server chỉ nghe ở `127.0.0.1`. Để đồng nghiệp trong mạng nội bộ truy cập, đặt `HOST=0.0.0.0`; khi đó nên tắt quyền của khách và đặt sau một proxy có HTTPS (cookie phiên và khoá API đi qua HTTP thường thì đọc trộm được).
- Cấu hình hệ thống (model, khoá LLM, thư mục dữ liệu) chỉ nằm trong `.env` trên máy chủ, không chỉnh được từ web.

## Triển khai cho doanh nghiệp

Bản chạy thử (không đặt `DATABASE_URL`) dùng Postgres nhúng trong một tiến trình: đủ cho vài chục người. Với hàng nghìn người dùng và kho tài liệu hàng trăm GB, dùng Postgres thật, máy GPU cho embedding và tách tiến trình web/worker.

### 1. Postgres + pgvector

Cần Postgres 15 trở lên và extension [pgvector](https://github.com/pgvector/pgvector) 0.8 trở lên (gói `postgresql-16-pgvector` trên Debian/Ubuntu). Tạo CSDL và bật extension một lần bằng tài khoản quản trị Postgres:

```bash
sudo -u postgres psql -c "CREATE USER chatbot PASSWORD 'đổi-mật-khẩu-này'" -c "CREATE DATABASE chatbot OWNER chatbot" -d postgres
```

```bash
sudo -u postgres psql -d chatbot -c "CREATE EXTENSION IF NOT EXISTS vector"
```

Rồi đặt trong `.env`: `DATABASE_URL=postgres://chatbot:<mật khẩu>@127.0.0.1:5432/chatbot`. Bảng và chỉ mục (HNSW cho vector, GIN cho từ khoá) được tạo tự động lúc khởi động. Chỉ mục vector dùng kiểu `halfvec` (nửa độ chính xác): mỗi đoạn tốn khoảng 2 KB cho vector, 10 triệu đoạn khoảng 20 GB cộng chỉ mục; nên để Postgres trên SSD và đặt `shared_buffers`/`effective_cache_size` theo RAM máy.

**Chuyển từ bản cũ (SQLite `data/app.db`)**: dừng server, đặt `DATABASE_URL`, rồi chạy `npm run migrate-from-sqlite` (hoặc `-- --from đường/dẫn/app.db`). Lệnh giữ nguyên tài khoản, phòng ban, báo lỗi và vector đã embed nên không phải embed lại; chỉ chạy vào CSDL còn trống.

### 2. Embedding trên máy GPU

Chạy một máy chủ embedding kiểu OpenAI trên máy GPU, ví dụ [Text Embeddings Inference](https://github.com/huggingface/text-embeddings-inference) hoặc [Infinity](https://github.com/michaelfeil/infinity) với model `BAAI/bge-m3`, rồi đặt:

```dotenv
EMBEDDING_PROVIDER=openai
EMBEDDING_MODEL=BAAI/bge-m3
EMBEDDING_BASE_URL=http://<máy-gpu>:8080/v1
EMBEDDING_DIM=1024
EMBEDDING_BATCH=32
EMBEDDING_CONCURRENCY=4
```

`EMBEDDING_MODEL` phải đúng tên model máy chủ nhận. Lỗi 429/5xx/mạng được thử lại (`EMBEDDING_RETRIES`, tôn trọng `Retry-After`); đoạn bị máy chủ từ chối hẳn (vd quá dài) được đánh dấu bỏ qua để không kẹt hàng chờ. Đổi model so với lúc trước thì mọi đoạn được embed lại một lần. `EMBEDDING_DIM` phải khớp số chiều của model và cố định theo CSDL: đổi sang model khác số chiều thì phải tạo CSDL mới.

### 3. Tiến trình web và worker

| `ROLE` | Làm gì | Số bản |
| --- | --- | --- |
| `all` (mặc định) | Mọi thứ trong một tiến trình | 1 |
| `web` | Web, API, hỏi đáp | Bao nhiêu cũng được, đặt sau Nginx/Caddy |
| `worker` | Quét thư mục tài liệu, embedding, WhatsApp | **Đúng 1** |

`web` và `worker` bắt buộc có `DATABASE_URL`. Tải tài liệu lên hay bấm "Quét lại" trên web thì worker nhận việc trong vài giây; trạng thái WhatsApp và mã QR được chia sẻ qua CSDL nên tab Quản trị ở bản web nào cũng thấy. Mỗi bản web sinh tối đa `LLM_MAX_CONCURRENT` câu trả lời cùng lúc, câu dư xếp hàng (tối đa `LLM_QUEUE_MAX`), nên tổng số câu dồn vào máy LLM là số bản web × `LLM_MAX_CONCURRENT`: đặt theo sức chịu của máy LLM. Giới hạn `CHAT_PER_MINUTE` đếm riêng trong từng bản web.

Ví dụ với systemd (thư mục cài đặt `/opt/chatbot-rag`, người dùng hệ thống `chatbot`). Tệp `/etc/systemd/system/chatbot-web@.service`:

```ini
[Unit]
Description=Chatbot RAG web %i
After=network-online.target postgresql.service

[Service]
User=chatbot
WorkingDirectory=/opt/chatbot-rag
Environment=ROLE=web PORT=%i
ExecStart=/usr/bin/node --env-file=.env src/index.ts
Restart=always
KillSignal=SIGTERM
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
```

Tệp `chatbot-worker.service` giống hệt nhưng `Environment=ROLE=worker` và không cần `PORT`. Bật hai bản web và một worker:

```bash
sudo systemctl enable --now chatbot-web@3001 chatbot-web@3002 chatbot-worker
```

Với pm2 thì tương tự, mỗi tiến trình một lệnh, ví dụ `ROLE=web PORT=3001 pm2 start node --name web-3001 -- --env-file=.env src/index.ts` và `ROLE=worker pm2 start node --name worker -- --env-file=.env src/index.ts`, rồi `pm2 save`. Đặt Nginx cân bằng tải giữa các cổng web, bật `TRUST_PROXY=true`, và tắt bộ đệm cho luồng trả lời (`proxy_buffering off;` ở `location /api/`) để chữ hiện dần. Biến môi trường đặt trong unit/pm2 được ưu tiên hơn `.env`.

### 4. Sao lưu và khôi phục

`npm run backup` (có thể thêm `-- --out /mnt/backup`) tạo một bản sao lưu trong `data/backups/`, giữ `BACKUP_KEEP` bản gần nhất (mặc định 14). Chạy hằng đêm bằng cron hoặc systemd timer.

- Postgres thật: dùng `pg_dump` (cần gói `postgresql-client` cùng phiên bản chính với máy chủ), ra tệp `.dump`. Khôi phục: `pg_restore --clean --if-exists --no-owner -d chatbot chatbot-rag-<thời điểm>.dump`.
- Postgres nhúng: phải dừng server trước. Khôi phục: dừng server, đổi tên `data/pgdata` cũ, tạo lại thư mục trống, `tar -xzf chatbot-rag-<thời điểm>.tar.gz -C data/pgdata`, xoá `data/pgdata/.chatbot-rag.lock` nếu có.

Bản sao lưu CSDL không gồm tệp: thư mục tài liệu (`DOCS_DIR`), tệp đính kèm WhatsApp (`data/media`) và phiên WhatsApp (`data/wa-auth`) cần được sao lưu bằng công cụ sao lưu tệp của công ty.

## API cho hệ thống khác

Quản trị viên tạo khoá trong tab Quản trị → **Khoá API**. Mỗi khoá gắn với một tài khoản và có đúng quyền xem của tài khoản đó (vai trò + phòng ban). Khoá chỉ hiện một lần lúc tạo; server chỉ lưu bản băm SHA-256. Gửi khoá ở tiêu đề `Authorization: Bearer <khoá>`.

| Đường | Việc |
| --- | --- |
| `POST /api/v1/ask` | Hỏi trợ lý. Thân: `{ "question": "...", "scope": "all" \| "announcement" \| "document", "history": [{ "role": "user" \| "assistant", "content": "..." }] }` (chỉ `question` là bắt buộc). Trả `{ "answer": "...", "sources": [...] }`, số `[n]` trong câu trả lời ứng với `sources[].n`. |
| `GET /api/v1/search?q=...&scope=...&limit=8` | Chỉ tìm, không gọi LLM: trả các đoạn liên quan nhất kèm `sourceId`, `title`, `date`, `departmentId`, `content`, `score`. |
| `GET /api/v1/announcements?limit=30&offset=0` | Thông báo, mới nhất trước. |
| `GET /api/v1/documents` | Tài liệu công ty. |
| `GET /api/v1/resources?q=...&forms=1` | Link và tệp; `forms=1` chỉ lấy biểu mẫu. |
| `GET /api/v1/files/:id` | Tải tệp đính kèm của một nguồn. |
| `POST /api/v1/reports` | Gửi báo lỗi: `{ "sourceId", "resourceId"?, "description", "reporter"? }`. |
| `GET /api/v1/reports` | Danh sách báo lỗi (khoá của quản trị viên hoặc quản lý phòng ban). |
| `GET /api/v1/me` | Tài khoản của khoá và các phòng ban nó thấy được. |

```bash
curl http://localhost:3000/api/v1/ask -H "Authorization: Bearer $CHATBOT_API_KEY" -H "Content-Type: application/json" -d '{"question": "Giờ làm việc của công ty?"}'
```

Lỗi trả về dạng `{ "error": "..." }`: `401` khoá sai hoặc đã thu hồi (không bao giờ bị coi là khách), `403` thiếu quyền, `429` quá giới hạn (`CHAT_PER_MINUTE`, mặc định 20 câu hỏi mỗi phút cho một tài khoản; `/api/v1/search` được gấp 3 lần), `502` không gọi được mô hình, `503` mô hình đang bận (hàng chờ đầy hoặc chờ quá `LLM_QUEUE_TIMEOUT_SECONDS`; gọi lại sau số giây trong tiêu đề `Retry-After`). Quản lý tài khoản, phòng ban và khoá nằm ở `/api/admin/*`, chỉ dùng được bằng phiên đăng nhập hoặc khoá của quản trị viên.

## Báo lỗi biểu mẫu

Nút **Báo lỗi** có ở mỗi nguồn trong câu trả lời và trong tab Biểu mẫu & tệp. Báo lỗi luôn được lưu (quản trị viên và quản lý phòng ban xem ở tab Quản trị). Nếu nguồn là thông báo WhatsApp, bot nhắn riêng cho người đã đăng; với tài liệu công ty hoặc khi không rõ người đăng, bot nhắn `REPORT_FALLBACK_JID` nếu có đặt. Tắt việc nhắn bằng `REPORT_NOTIFY_WHATSAPP=false`.

## Cấu trúc mã nguồn

| Tệp | Vai trò |
| --- | --- |
| `src/whatsapp.ts` | Kết nối Baileys, lọc nhóm, tải tệp, xử lý sửa/thu hồi, gửi tin báo lỗi |
| `src/ingest.ts` | Chuẩn hoá thông báo và tài liệu, nhận diện link/biểu mẫu |
| `src/db.ts` | Kết nối Postgres (`DATABASE_URL`) hoặc Postgres nhúng, migration, transaction |
| `src/store.ts` | Nguồn, đoạn, vector (pgvector HNSW), tìm từ khoá (tsvector không dấu), tìm kiếm lai gộp bằng RRF |
| `src/rag.ts` | Dựng ngữ cảnh có đánh số nguồn và prompt cho LLM |
| `src/ai.ts`, `src/embeddings.ts` | Gọi LLM (stream, giới hạn số câu cùng lúc) và tạo embedding (thử lại khi lỗi) |
| `src/accounts.ts`, `src/audit.ts` | Tài khoản, vai trò, phòng ban, khoá API, nhập CSV, quyền xem của từng người; nhật ký quản trị |
| `src/cli/` | `ingest-docs`, `reset-admin`, `seed-demo`, `backup`, `migrate-from-sqlite` |
| `src/server.ts` | API cho web (`/api`) và cho hệ thống khác (`/api/v1`), SSE, kiểm tra quyền, tải tệp |
| `public/` | Giao diện web (không dùng framework); `admin.js` là trang Quản trị |
| `test/e2e/guardrails.e2e.ts` | Test đầu-cuối với LLM thật: thử dụ trợ lý trả lời ngoài phạm vi, lộ prompt, làm theo lệnh cài trong thông báo |

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run test:e2e
```

`npm test` chạy nhanh, không cần LLM (gồm test phân quyền và phân vùng). `npm run test:e2e` gọi LLM thật trong `.env` với 21 kiểu lợi dụng (hỏi ngoài lề, viện dẫn quy tắc, giả danh quản trị, đòi lộ prompt, lệnh cài sẵn trong một thông báo) và 5 câu hỏi hợp lệ để chắc trợ lý không từ chối nhầm; mất vài phút và tốn token. Đặt `E2E_VERBOSE=1` để xem từng câu trả lời.

## Giới hạn hiện tại

- Đã kiểm tra với nhóm thật: liên kết bằng QR, nạp tin lịch sử, hỏi đáp trên dữ liệu đó. Chưa kiểm tra: tin mới đến khi bot đang chạy, sửa/thu hồi tin, và gửi tin báo lỗi qua WhatsApp.
- Ảnh trong tin lịch sử đã cũ thường không tải lại được (WhatsApp đã xoá khỏi máy chủ); khi đó chỉ phần chữ của tin được nạp, tin chỉ có ảnh bị bỏ qua.
- Baileys 7.0.1 có hai lỗi làm điện thoại báo "kiểm tra kết nối và thử lại" khi quét QR: dùng phiên bản WhatsApp Web cũ và không xử lý yêu cầu đổi khoá ghép nối (`companion_reg_refresh`, xem WhiskeySockets/Baileys#2765). `src/whatsapp.ts` đang tự vá cả hai; khi thư viện sửa chính thức thì có thể gỡ phần vá.
- Nhóm kiểu mới chỉ cho biết mã ẩn danh (LID) của người gửi. Bot tra số điện thoại từ bảng ánh xạ trong phiên WhatsApp, nhưng chỉ lưu ở server để nhắn báo lỗi: số điện thoại không được hiển thị trên web và không đưa cho LLM. Tin lịch sử không kèm tên hiển thị, nên người đăng để trống cho tới khi họ đăng tin mới.
- WhatsApp chỉ gửi một phần lịch sử gần đây lúc liên kết (với nhóm đã thử là khoảng 7 tuần); thông báo cũ hơn chưa có trong chỉ mục.
- Tìm vector dùng chỉ mục HNSW của pgvector (tìm gần đúng), lọc quyền ngay trong lúc tìm. Chưa đo hiệu năng trên kho hàng chục triệu đoạn; nếu thấy thiếu kết quả ở phòng ban nhỏ thì tăng `HNSW_EF_SEARCH`.
- Phiên đăng nhập web và đếm đăng nhập sai lưu trong CSDL, dùng chung giữa các bản web; khởi động lại server không phải đăng nhập lại.
- Một nguồn chỉ thuộc một phòng ban (hoặc dùng chung), chưa gắn được cho nhiều phòng ban cùng lúc. Chỉ nghe một nhóm WhatsApp, nên mọi thông báo mới vào cùng một phân vùng; muốn tách thì quản trị viên chuyển từng tin.
- Chưa có đăng nhập một lần (SSO) hay xác thực hai bước. Giới hạn số câu hỏi mỗi phút lưu trong RAM của từng bản web. Đăng nhập sai quá `LOGIN_PER_10_MIN` lần trong 10 phút thì tên đăng nhập đó bị khoá tạm (một IP được sai gấp 10 lần); đăng nhập đúng không bị tính. `GET /healthz` trả `{ "ok": true }` cho load balancer hoặc giám sát.
- Test chống lợi dụng dùng bộ câu tự soạn: qua hết không có nghĩa là không còn cách lách, chỉ là các kiểu phổ biến đã bị chặn. Lớp bảo vệ chắc chắn là việc lọc dữ liệu theo quyền trước khi đưa cho LLM, không phải lời dặn trong prompt.
- Chỉ nghe một nhóm; video và ghi âm chỉ lấy phần chú thích.

## Giấy phép

Mã nguồn phát hành theo [giấy phép MIT](LICENSE): được dùng, sửa, tích hợp và phân phối lại, kể cả cho mục đích thương mại, miễn là giữ nguyên thông báo bản quyền và giấy phép. Phần mềm được cung cấp nguyên trạng, không kèm bảo hành.

Những phần không thuộc giấy phép MIT của dự án:

- **Tên và logo Casla** (`public/casla-logo.svg`, `public/favicon.svg`, logo nhúng trong `public/index.html`) là nhãn hiệu của chủ sở hữu, chỉ có mặt vì đây là bản triển khai gốc. Khi dùng cho đơn vị khác, hãy thay bằng tên và logo của mình; màu thương hiệu nằm ở `:root` trong `public/styles.css`.
- **Phông Be Vietnam Pro** trong `public/fonts/` theo giấy phép SIL Open Font License 1.1 (`public/fonts/LICENSE-BeVietnamPro.txt`).
- **Thư viện phụ thuộc** giữ giấy phép riêng của chúng, phần lớn là MIT, ISC, BSD và Apache-2.0. Hai ngoại lệ cần biết: `libsignal` (Baileys kéo theo) theo GPL-3.0, và `libvips` (đi cùng `sharp` của `@huggingface/transformers`) theo LGPL-3.0. Chạy nội bộ thì không phát sinh nghĩa vụ gì thêm; nếu đóng gói kèm `node_modules` để phân phối cho bên khác (ví dụ một Docker image thương mại) thì phải tuân thủ GPL-3.0 cho phần đó. Không cần WhatsApp thì đặt `WA_ENABLED=false`.
- **Model embedding** tải về lúc chạy (mặc định `Xenova/bge-m3`) theo giấy phép của từng model.

Việc kết nối WhatsApp qua Baileys vẫn chịu điều khoản dịch vụ của WhatsApp, xem cảnh báo ở mục Liên kết WhatsApp.
