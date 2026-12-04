// Nạp thủ công thư mục tài liệu công ty vào chỉ mục: npm run ingest-docs
import { config } from '../config.ts';
import { scanDocs } from '../ingest.ts';
import { closeDb, embedPending, stats } from '../store.ts';

console.log(`Quét ${config.docsDir} …`);
const result = await scanDocs();
console.log(`Tệp: ${result.total}, mới/đã sửa: ${result.added}, đã gỡ: ${result.removed}`);
const embedded = await embedPending();
console.log(`Đã embed ${embedded} đoạn.`, stats());
closeDb();
