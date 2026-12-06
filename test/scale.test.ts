// Kiểm thử các phần giúp hệ thống chịu được kho tài liệu lớn: quét thư mục không đọc lại tệp chưa đổi,
// không gỡ nhầm chỉ mục khi thư mục tài liệu biến mất, và bản sao cột phân quyền ở bảng chunks (mà chỉ mục
// HNSW/GIN lọc theo) luôn khớp với bảng sources.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-scale-'));
const docsDir = path.join(dataDir, 'docs');
process.env.DATA_DIR = dataDir;
process.env.DOCS_DIR = docsDir;
process.env.WA_ENABLED = 'false';
process.env.IMAGE_OCR = 'false';
process.env.EMBEDDING_DIM = '64';

const { setEmbedder } = await import('../src/embeddings.ts');
const { tokenize, formatDate } = await import('../src/text.ts');
const store = await import('../src/store.ts');
const ingest = await import('../src/ingest.ts');
const { db } = await import('../src/db.ts');

/** Embedding "túi từ" băm vào 64 chiều; `gate` cho phép giữ một lượt embed lại để dựng tình huống tranh chấp. */
let gate: Promise<void> | null = null;
const embedded: string[] = [];
function bow(text: string): Float32Array {
  const vec = new Float32Array(64);
  for (const token of tokenize(text)) {
    let h = 0;
    for (const ch of token) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vec[h % 64]! += 1;
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => v / norm);
}
const fakeEmbedder = (id: string) => ({
  id,
  async embed(texts: string[]) {
    embedded.push(...texts);
    if (gate) await gate;
    return texts.map(bow);
  },
});
setEmbedder(fakeEmbedder('fake:a'));

const file = (rel: string) => path.join(docsDir, rel);
function write(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
  fs.writeFileSync(file(rel), text);
}
const body = async (id: string) => (await store.getSource(id))?.extracted ?? null;
const chunkIds = async (id: string) => (await db.all<{ id: number }>('SELECT id FROM chunks WHERE source_id = ? ORDER BY id', id)).map((r) => r.id);

/** Số đoạn có bản sao kind / department_id / deleted lệch với nguồn của nó: phải luôn bằng 0. */
async function drifted(): Promise<number> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chunks c JOIN sources s ON s.id = c.source_id
     WHERE c.kind <> s.kind OR c.department_id IS DISTINCT FROM s.department_id OR c.deleted <> s.deleted`,
  );
  return row?.n ?? -1;
}

after(async () => {
  await store.closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('tệp giữ nguyên kích thước và ngày sửa thì không bị mở ra đọc lại', async () => {
  write('a.md', 'Nghỉ phép năm: 12 ngày.');
  assert.equal((await ingest.scanDocs()).added, 1);

  // Đổi nội dung nhưng giữ nguyên số byte và ngày sửa: nếu lượt quét còn đọc + băm tệp thì sẽ nạp lại.
  const stat = fs.statSync(file('a.md'));
  fs.writeFileSync(file('a.md'), 'Nghỉ phép năm: 15 ngày.');
  // (stat.mtime bị làm tròn tới mili giây nên có thể lệch 1ms so với ngày sửa thật: đặt lại theo phần nguyên.)
  fs.utimesSync(file('a.md'), stat.atime, new Date(Math.floor(stat.mtimeMs)));
  assert.equal((await ingest.scanDocs()).added, 0);
  assert.match((await body('doc:a.md'))!, /12 ngày/);

  // Ngày sửa đổi thì tệp được đọc lại và nội dung mới vào chỉ mục.
  fs.utimesSync(file('a.md'), stat.atime, new Date(stat.mtimeMs + 5000));
  assert.equal((await ingest.scanDocs()).added, 1);
  assert.match((await body('doc:a.md'))!, /15 ngày/);
});

test('tệp chỉ đổi ngày sửa, nội dung y cũ, thì không cắt đoạn và embed lại', async () => {
  await store.embedPending();
  const before = await chunkIds('doc:a.md');
  const stat = fs.statSync(file('a.md'));
  fs.utimesSync(file('a.md'), stat.atime, new Date(stat.mtimeMs + 60_000));
  assert.equal((await ingest.scanDocs()).added, 0);
  assert.deepEqual(await chunkIds('doc:a.md'), before);
  assert.equal((await store.stats()).pendingEmbeddings, 0);
  assert.equal((await store.getSource('doc:a.md'))!.file_mtime, Math.floor(fs.statSync(file('a.md')).mtimeMs));
});

test('tệp không có chữ được nhớ lại, và thôi nhớ khi tệp bị xoá hoặc có nội dung', async () => {
  write('rong.md', '   \n');
  await ingest.scanDocs();
  assert.equal(await store.getSource('doc:rong.md'), undefined);
  assert.ok((await store.listDocSkips()).has('doc:rong.md'));

  write('rong.md', 'Giờ đã có nội dung: quy định gửi xe.');
  assert.equal((await ingest.scanDocs()).added, 1);
  assert.equal((await store.listDocSkips()).has('doc:rong.md'), false);

  write('rong2.md', '\n');
  await ingest.scanDocs();
  assert.ok((await store.listDocSkips()).has('doc:rong2.md'));
  fs.rmSync(file('rong2.md'));
  fs.rmSync(file('rong.md'));
  assert.equal((await ingest.scanDocs()).removed, 1);
  assert.equal((await store.listDocSkips()).size, 0);
});

test('thư mục tài liệu biến mất hoặc không đọc được thì giữ nguyên chỉ mục', async () => {
  for (let i = 0; i < 30; i++) write(`kho/tai-lieu-${i}.md`, `Tài liệu số ${i}: quy trình nội bộ thứ ${i}.`);
  assert.equal((await ingest.scanDocs()).added, 30);
  const indexed = (await store.stats()).documents;

  // Ổ mạng bị ngắt: thư mục gốc không còn.
  fs.renameSync(docsDir, `${docsDir}-tam`);
  const gone = await ingest.scanDocs({ allowMassRemoval: true });
  assert.deepEqual({ removed: gone.removed, kept: gone.keptMissing }, { removed: 0, kept: indexed });
  assert.equal((await store.stats()).documents, indexed);
  fs.renameSync(`${docsDir}-tam`, docsDir);
  assert.deepEqual(await ingest.scanDocs(), { added: 0, removed: 0, total: indexed, keptMissing: 0 });

  // Một thư mục con không đọc được (root thì quyền nào cũng đọc được nên bỏ qua phần này).
  if (process.getuid?.() !== 0) {
    fs.chmodSync(file('kho'), 0o000);
    try {
      const blocked = await ingest.scanDocs({ allowMassRemoval: true });
      assert.deepEqual({ removed: blocked.removed, kept: blocked.keptMissing }, { removed: 0, kept: 30 });
    } finally {
      fs.chmodSync(file('kho'), 0o755);
    }
  }
  assert.equal((await store.stats()).documents, indexed);
});

test('quá nửa kho vắng mặt cùng lúc thì chỉ gỡ khi được cho phép', async () => {
  for (let i = 0; i < 25; i++) fs.rmSync(file(`kho/tai-lieu-${i}.md`));
  const cautious = await ingest.scanDocs();
  assert.deepEqual({ removed: cautious.removed, kept: cautious.keptMissing }, { removed: 0, kept: 25 });

  const forced = await ingest.scanDocs({ allowMassRemoval: true });
  assert.deepEqual({ removed: forced.removed, kept: forced.keptMissing }, { removed: 25, kept: 0 });

  // Xoá lẻ vài tệp thì vẫn gỡ ngay như trước.
  fs.rmSync(file('kho/tai-lieu-25.md'));
  assert.equal((await ingest.scanDocs()).removed, 1);
});

test('bản sao cột phân quyền ở chunks luôn khớp sources qua mọi thao tác', async () => {
  await store.embedPending();
  assert.equal(await drifted(), 0, 'sau khi nạp');

  await ingest.ingestAnnouncement({ messageId: 'C1', senderJid: null, senderName: null, ts: 1_800_000_000, text: 'Thông báo lịch bảo trì thang máy toà nhà.' });
  await store.embedPending();
  assert.equal(await drifted(), 0, 'sau khi thêm thông báo');

  await ingest.editAnnouncement('C1', 'Thông báo lịch bảo trì thang máy dời sang thứ Bảy.', 1_800_000_100);
  await store.embedPending();
  assert.equal(await drifted(), 0, 'sau khi sửa');

  const dept = (await db.get<{ id: number }>("INSERT INTO departments (name, slug, created_at) VALUES ('Kho', 'kho-test', 0) RETURNING id"))!.id;
  await store.setSourceDepartment('wa:C1', dept);
  assert.equal(await drifted(), 0, 'sau khi đổi phòng ban');
  assert.equal((await store.search('bảo trì thang máy', { visibility: [] })).some((h) => h.sourceId === 'wa:C1'), false);
  assert.equal((await store.search('bảo trì thang máy', { visibility: [dept] }))[0]?.sourceId, 'wa:C1');

  // Thông báo đã sửa mà giữ tiêu đề/ngày/người gửi thì đoạn không đổi được giữ vector, không embed lại.
  await ingest.editAnnouncement('C1', 'Thông báo lịch bảo trì thang máy dời sang thứ Bảy.', 1_800_000_200);
  assert.equal((await store.stats()).pendingEmbeddings, 0, 'nội dung y cũ thì dùng lại vector');
  assert.equal((await store.getSource('wa:C1'))!.department_id, dept, 'sửa tin không đổi phòng ban');
  assert.equal(await drifted(), 0);

  await ingest.revokeAnnouncement('C1');
  assert.equal(await drifted(), 0, 'sau khi thu hồi');
  await store.removeSource('doc:kho/tai-lieu-26.md');
  assert.equal((await chunkIds('doc:kho/tai-lieu-26.md')).length, 0, 'xoá nguồn thì đoạn đi theo khoá ngoại');
});

test('đổi model embedding: mọi đoạn được embed lại, tìm kiếm chỉ dùng vector của model hiện tại', async () => {
  const total = (await store.stats()).chunks;
  setEmbedder(fakeEmbedder('fake:b'));
  assert.equal((await store.stats()).pendingEmbeddings, total);
  assert.ok((await store.search('quy trình nội bộ thứ 27', { scope: 'document' })).length > 0, 'chưa embed lại vẫn tìm được theo từ khoá');
  assert.equal(await store.embedPending(), total);
  assert.equal((await store.stats()).pendingEmbeddings, 0);
  assert.equal((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM chunks WHERE model = 'fake:a'"))!.n, 0);
});

test('nguồn bị sửa trong lúc đang embed thì vector cũ không bị ghi lên nội dung mới', async () => {
  let release!: () => void;
  gate = new Promise((resolve) => (release = resolve));
  const ts = 1_800_000_000;
  await ingest.ingestAnnouncement({ messageId: 'R1', senderJid: null, senderName: null, ts, text: 'Bản cũ: họp toàn công ty lúc chín giờ.' });
  // Lượt embed bản cũ chạy nền và bị giữ ở gate: đợi tới khi nó đã đọc xong lô cần embed.
  for (let i = 0; i < 200 && !embedded.some((t) => t.includes('Bản cũ')); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(embedded.some((t) => t.includes('Bản cũ')), 'lượt embed bản cũ phải đang chạy dở');
  const oldChunk = await chunkIds('wa:R1');
  const newText = 'Bản mới: lịch khám sức khoẻ định kỳ tháng Ba.';
  await ingest.editAnnouncement('R1', newText, ts + 10);
  assert.notDeepEqual(await chunkIds('wa:R1'), oldChunk);
  gate = null;
  release();
  await store.embedPending();

  const row = (await db.get<{ content: string; embedding: string }>("SELECT content, embedding::text AS embedding FROM chunks WHERE source_id = 'wa:R1'"))!;
  assert.equal(row.content, newText);
  const stored = JSON.parse(row.embedding) as number[];
  const expected = [...bow(`Thông báo ngày ${formatDate(ts)}\n${newText}`)];
  assert.ok(stored.every((v, i) => Math.abs(v - expected[i]!) < 2e-3), 'vector đã lưu là của nội dung mới (halfvec làm tròn ~1e-3)');
  assert.equal((await store.stats()).pendingEmbeddings, 0);
});

test('scanDocs chạy chồng không bỏ sót tệp mới hoặc cờ allowMassRemoval', async () => {
  // Đưa kho về trạng thái sạch rồi tạo nhiều tệp để lượt quét đầu đang chạy dở khi gọi lượt hai.
  for (let i = 0; i < 30; i++) write(`concurrent/doc-${i}.md`, `Tài liệu đồng thời ${i}: nội dung chuẩn ${i}.`);
  const first = ingest.scanDocs();
  write('concurrent/doc-late.md', 'Tài liệu thêm ngay khi đang quét: quy định bổ sung.');
  const second = ingest.scanDocs();
  await first;
  await second;
  assert.ok(await store.getSource('doc:concurrent/doc-late.md'), 'lượt quét kế tiếp phải nạp tệp vừa thêm');

  // Xoá quá nửa kho trong lúc một lượt quét thường đang chạy; lượt hai có allowMassRemoval phải được tôn trọng.
  const scan1 = ingest.scanDocs();
  for (let i = 0; i < 25; i++) fs.rmSync(file(`concurrent/doc-${i}.md`));
  const scan2 = ingest.scanDocs({ allowMassRemoval: true });
  await scan1;
  const res2 = await scan2;
  assert.equal(res2.removed, 25);
});

test('listResources tìm được tài nguyên cũ kể cả khi có hơn 500 mục mới hơn', async () => {
  await store.saveSource(
    { id: 'wa:old-form', kind: 'announcement', title: 'Thông báo cũ', body: 'Form đăng ký thẻ xe cũ', ts: 100 },
    [{ kind: 'link', url: 'https://forms.gle/old-parking-form', title: 'Form thẻ xe đặc biệt 2020', isForm: true }],
  );
  for (let i = 0; i < 520; i++) {
    await store.saveSource(
      { id: `wa:bulk-${i}`, kind: 'announcement', title: `Tin ${i}`, body: `Nội dung ${i}`, ts: 2000 + i },
      [{ kind: 'link', url: `https://example.com/item-${i}`, title: `Liên kết ${i}`, isForm: true }],
    );
  }
  const found = await store.listResources({ query: 'the xe dac biet 2020', formsOnly: true });
  assert.equal(found.length, 1);
  assert.equal(found[0]!.url, 'https://forms.gle/old-parking-form');
});

test('moveDocumentSource không lỗi UNIQUE khi đích còn bản ghi mồ côi và giữ nguyên vector', async () => {
  write('src-move.md', 'Nội dung tài liệu cần chuyển phòng ban.');
  await ingest.scanDocs();
  await store.embedPending();
  const kept = await chunkIds('doc:src-move.md');

  // Tạo bản ghi mồ côi tại đích (giả lập tệp cũ vừa bị xoá nhưng chưa kịp dọn DB).
  await store.saveSource(
    { id: 'doc:kho/src-move.md', kind: 'document', title: 'cu', body: '', extracted: 'bản cũ mồ côi', ts: 100, departmentId: null },
    [],
  );
  await store.embedPending();
  const staleChunks = await chunkIds('doc:kho/src-move.md');
  assert.ok(staleChunks.length > 0);

  const ok = await store.moveDocumentSource('doc:src-move.md', 'doc:kho/src-move.md', file('kho/src-move.md'), 'kho/src-move.md', null);
  assert.equal(ok, true);
  assert.equal(await store.getSource('doc:src-move.md'), undefined);
  assert.match((await store.getSource('doc:kho/src-move.md'))!.extracted, /Nội dung tài liệu cần chuyển/);
  assert.deepEqual(await chunkIds('doc:kho/src-move.md'), kept, 'đoạn (và vector) của tài liệu được giữ, bản mồ côi bị gỡ');
  assert.equal((await store.stats()).pendingEmbeddings, 0);
  assert.equal(await drifted(), 0);
});
