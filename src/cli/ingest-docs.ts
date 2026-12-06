// Nạp thủ công thư mục tài liệu công ty vào chỉ mục: npm run ingest-docs [-- --prune]
import { config } from '../config.ts';
import { scanDocs } from '../ingest.ts';
import { closeDb, embedPending, stats } from '../store.ts';

// --prune: cho phép gỡ hàng loạt tài liệu không còn trong thư mục (mặc định giữ lại nếu quá nửa kho vắng mặt).
const prune = process.argv.includes('--prune');
console.log(`Quét ${config.docsDir} …`);
const result = await scanDocs({ allowMassRemoval: prune });
console.log(`Tệp: ${result.total}, mới/đã sửa: ${result.added}, đã gỡ: ${result.removed}`);
if (result.keptMissing > 0) console.log(`Giữ lại ${result.keptMissing} tài liệu không còn thấy trong thư mục (xem cảnh báo ở trên).`);
const embedded = await embedPending();
console.log(`Đã embed ${embedded} đoạn.`, await stats());
await closeDb();
