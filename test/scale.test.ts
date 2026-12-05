// Kiểm thử các phần giúp hệ thống chịu được kho tài liệu lớn: quét thư mục không đọc lại tệp chưa đổi,
// không gỡ nhầm chỉ mục khi thư mục tài liệu biến mất, và bộ nhớ đệm vector luôn khớp với CSDL.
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

const { setEmbedder } = await import('../src/embeddings.ts');
const { tokenize, formatDate } = await import('../src/text.ts');
const store = await import('../src/store.ts');
const ingest = await import('../src/ingest.ts');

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
const body = (id: string) => store.getSource(id)?.extracted ?? null;
const chunkIds = (id: string) => store.sql.all<{ id: number }>('SELECT id FROM chunks WHERE source_id = ? ORDER BY id', id).map((r) => r.id);

/** Những đoạn mà một lượt nạp lại từ đầu sẽ đưa vào cache: dùng để đối chiếu với cache đang chạy. */
function truth(model: string): string[] {
  return store.sql
    .all<{ id: number; kind: string; department_id: number | null }>(
      `SELECT c.id, s.kind, s.department_id FROM chunks c JOIN sources s ON s.id = c.source_id
       WHERE c.embedding IS NOT NULL AND c.model = ? AND s.deleted = 0`,
      model,
    )
    .map((r) => `${r.id}|${r.kind}|${r.department_id}`)
    .sort();
}

after(() => {
  store.closeDb();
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
  assert.match(body('doc:a.md')!, /12 ngày/);

  // Ngày sửa đổi thì tệp được đọc lại và nội dung mới vào chỉ mục.
  fs.utimesSync(file('a.md'), stat.atime, new Date(stat.mtimeMs + 5000));
  assert.equal((await ingest.scanDocs()).added, 1);
  assert.match(body('doc:a.md')!, /15 ngày/);
});

test('tệp chỉ đổi ngày sửa, nội dung y cũ, thì không cắt đoạn và embed lại', async () => {
  await store.embedPending();
  const before = chunkIds('doc:a.md');
  const stat = fs.statSync(file('a.md'));
  fs.utimesSync(file('a.md'), stat.atime, new Date(stat.mtimeMs + 60_000));
  assert.equal((await ingest.scanDocs()).added, 0);
  assert.deepEqual(chunkIds('doc:a.md'), before);
  assert.equal(store.stats().pendingEmbeddings, 0);
  assert.equal(store.getSource('doc:a.md')!.file_mtime, Math.floor(fs.statSync(file('a.md')).mtimeMs));
});

test('tệp không có chữ được nhớ lại, và thôi nhớ khi tệp bị xoá hoặc có nội dung', async () => {
  write('rong.md', '   \n');
  await ingest.scanDocs();
  assert.equal(store.getSource('doc:rong.md'), undefined);
  assert.ok(store.listDocSkips().has('doc:rong.md'));

  write('rong.md', 'Giờ đã có nội dung: quy định gửi xe.');
  assert.equal((await ingest.scanDocs()).added, 1);
  assert.equal(store.listDocSkips().has('doc:rong.md'), false);

  write('rong2.md', '\n');
  await ingest.scanDocs();
  assert.ok(store.listDocSkips().has('doc:rong2.md'));
  fs.rmSync(file('rong2.md'));
  fs.rmSync(file('rong.md'));
  assert.equal((await ingest.scanDocs()).removed, 1);
  assert.equal(store.listDocSkips().size, 0);
});

test('thư mục tài liệu biến mất hoặc không đọc được thì giữ nguyên chỉ mục', async () => {
  for (let i = 0; i < 30; i++) write(`kho/tai-lieu-${i}.md`, `Tài liệu số ${i}: quy trình nội bộ thứ ${i}.`);
  assert.equal((await ingest.scanDocs()).added, 30);
  const indexed = store.stats().documents;

  // Ổ mạng bị ngắt: thư mục gốc không còn.
  fs.renameSync(docsDir, `${docsDir}-tam`);
  const gone = await ingest.scanDocs({ allowMassRemoval: true });
  assert.deepEqual({ removed: gone.removed, kept: gone.keptMissing }, { removed: 0, kept: indexed });
  assert.equal(store.stats().documents, indexed);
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
  assert.equal(store.stats().documents, indexed);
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

test('bộ nhớ đệm vector luôn khớp với CSDL mà không phải nạp lại cả bảng', async () => {
  await store.embedPending();
  assert.equal(store.cachedVectorKeys(), null, 'chưa ai tìm kiếm thì chưa nạp cache');
  await store.search('quy trình nội bộ');
  const same = (when: string) => assert.deepEqual(store.cachedVectorKeys(), truth('fake:a'), when);
  same('sau lần tìm đầu tiên');
  assert.ok(store.cachedVectorKeys()!.length > 0);

  // Thêm nguồn mới: đoạn chỉ vào cache sau khi embed xong.
  await ingest.ingestAnnouncement({ messageId: 'C1', senderJid: null, senderName: null, ts: 1_800_000_000, text: 'Thông báo lịch bảo trì thang máy toà nhà.' });
  await store.embedPending();
  same('sau khi thêm thông báo');
  assert.ok(store.cachedVectorKeys()!.some((k) => k.startsWith(`${chunkIds('wa:C1')[0]}|announcement|`)));

  // Sửa nội dung: đoạn cũ rời cache ngay, đoạn mới vào sau khi embed.
  ingest.editAnnouncement('C1', 'Thông báo lịch bảo trì thang máy dời sang thứ Bảy.', 1_800_000_100);
  same('ngay sau khi sửa');
  await store.embedPending();
  same('sau khi embed lại bản đã sửa');

  // Đổi phòng ban, thu hồi, xoá hẳn.
  store.sql.run("INSERT INTO departments (name, slug, created_at) VALUES ('Kho', 'kho-test', 0)");
  const dept = store.sql.get<{ id: number }>("SELECT id FROM departments WHERE slug = 'kho-test'")!.id;
  store.setSourceDepartment('wa:C1', dept);
  same('sau khi đổi phòng ban');
  assert.ok(store.cachedVectorKeys()!.some((k) => k.endsWith(`|announcement|${dept}`)));
  assert.equal((await store.search('bảo trì thang máy', { visibility: [] })).some((h) => h.sourceId === 'wa:C1'), false);
  assert.equal((await store.search('bảo trì thang máy', { visibility: [dept] }))[0]?.sourceId, 'wa:C1');

  ingest.revokeAnnouncement('C1');
  same('sau khi thu hồi');
  store.removeSource('doc:kho/tai-lieu-26.md');
  same('sau khi xoá tài liệu');
});

test('đổi model embedding: mọi đoạn được embed lại và cache nạp theo model mới', async () => {
  const total = store.stats().chunks;
  setEmbedder(fakeEmbedder('fake:b'));
  assert.equal(store.stats().pendingEmbeddings, total);
  assert.equal(await store.embedPending(), total);
  assert.equal(store.stats().pendingEmbeddings, 0);
  await store.search('quy trình nội bộ');
  assert.deepEqual(store.cachedVectorKeys(), truth('fake:b'));
  assert.equal(truth('fake:a').length, 0);
});

test('nguồn bị sửa trong lúc đang embed thì vector cũ không bị ghi đè lên nội dung mới', async () => {
  let release!: () => void;
  gate = new Promise((resolve) => (release = resolve));
  const ts = 1_800_000_000;
  await ingest.ingestAnnouncement({ messageId: 'R1', senderJid: null, senderName: null, ts, text: 'Bản cũ: họp toàn công ty lúc chín giờ.' });
  // Lượt embed bản cũ đang bị giữ ở gate; nhường vài nhịp để nó kịp đọc xong lô cần embed.
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(embedded.some((t) => t.includes('Bản cũ')), 'lượt embed bản cũ phải đang chạy dở');
  const oldChunk = chunkIds('wa:R1');
  const newText = 'Bản mới: lịch khám sức khoẻ định kỳ tháng Ba.';
  ingest.editAnnouncement('R1', newText, ts + 10);
  assert.deepEqual(chunkIds('wa:R1'), oldChunk, 'id đoạn được cấp lại cho nội dung mới: đúng tình huống dễ ghi nhầm');
  gate = null;
  release();
  await store.embedPending();

  const row = store.sql.get<{ content: string; embedding: Uint8Array }>("SELECT content, embedding FROM chunks WHERE source_id = 'wa:R1'")!;
  assert.equal(row.content, newText);
  const stored = new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.embedding.byteLength));
  assert.deepEqual([...stored], [...bow(`Thông báo ngày ${formatDate(ts)}\n${newText}`)]);
  assert.equal(store.stats().pendingEmbeddings, 0);
});

test('scanDocs chạy chồng không bỏ sót tệp mới hoặc cờ allowMassRemoval', async () => {
  // Đưa kho về trạng thái sạch rồi tạo nhiều tệp để lượt quét đầu đang chạy dở khi gọi lượt hai.
  for (let i = 0; i < 30; i++) write(`concurrent/doc-${i}.md`, `Tài liệu đồng thời ${i}: nội dung chuẩn ${i}.`);
  const first = ingest.scanDocs();
  write('concurrent/doc-late.md', 'Tài liệu thêm ngay khi đang quét: quy định bổ sung.');
  const second = ingest.scanDocs();
  await first;
  await second;
  assert.ok(store.getSource('doc:concurrent/doc-late.md'), 'lượt quét kế tiếp phải nạp tệp vừa thêm');

  // Xoá quá nửa kho trong lúc một lượt quét thường đang chạy; lượt hai có allowMassRemoval phải được tôn trọng.
  const scan1 = ingest.scanDocs();
  for (let i = 0; i < 25; i++) fs.rmSync(file(`concurrent/doc-${i}.md`));
  const scan2 = ingest.scanDocs({ allowMassRemoval: true });
  await scan1;
  const res2 = await scan2;
  assert.equal(res2.removed, 25);
});

test('listResources tìm được tài nguyên cũ kể cả khi có hơn 500 mục mới hơn', () => {
  store.saveSource(
    { id: 'wa:old-form', kind: 'announcement', title: 'Thông báo cũ', body: 'Form đăng ký thẻ xe cũ', ts: 100 },
    [{ kind: 'link', url: 'https://forms.gle/old-parking-form', title: 'Form thẻ xe đặc biệt 2020', isForm: true }],
  );
  for (let i = 0; i < 520; i++) {
    store.saveSource(
      { id: `wa:bulk-${i}`, kind: 'announcement', title: `Tin ${i}`, body: `Nội dung ${i}`, ts: 2000 + i },
      [{ kind: 'link', url: `https://example.com/item-${i}`, title: `Liên kết ${i}`, isForm: true }],
    );
  }
  const found = store.listResources({ query: 'the xe dac biet 2020', formsOnly: true });
  assert.equal(found.length, 1);
  assert.equal(found[0]!.url, 'https://forms.gle/old-parking-form');
});

test('moveDocumentSource không lỗi UNIQUE khi đích còn bản ghi mồ côi và đồng bộ lại vector cache', async () => {
  write('src-move.md', 'Nội dung tài liệu cần chuyển phòng ban.');
  await ingest.scanDocs();
  await store.embedPending();
  await store.search('chuyển phòng ban');

  // Tạo bản ghi mồ côi tại đích (giả lập tệp cũ vừa bị xoá nhưng chưa kịp dọn DB).
  store.saveSource(
    { id: 'doc:kho/src-move.md', kind: 'document', title: 'cu', body: '', extracted: 'bản cũ mồ côi', ts: 100, departmentId: null },
    [],
  );
  await store.embedPending();
  const staleChunks = chunkIds('doc:kho/src-move.md');
  assert.ok(staleChunks.length > 0);

  const ok = store.moveDocumentSource('doc:src-move.md', 'doc:kho/src-move.md', file('kho/src-move.md'), 'kho/src-move.md', null);
  assert.equal(ok, true);
  assert.equal(store.getSource('doc:src-move.md'), undefined);
  assert.match(store.getSource('doc:kho/src-move.md')!.extracted, /Nội dung tài liệu cần chuyển/);
  assert.equal(store.stats().pendingEmbeddings, 0);
  assert.deepEqual(store.cachedVectorKeys(), truth('fake:b'));
});
