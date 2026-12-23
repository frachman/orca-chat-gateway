import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest, isActionItem } from '../src/digest/builder.js';

const positives = [
  'tolong kirim laporan besok', 'Tolong dicek ya', 'tlg update statusnya', 'mohon bantuannya untuk review',
  'Harap isi formulir sebelum Jumat', 'bisa tolong cek servernya?', 'bisa minta tolong kirim file', 'bisakah kamu kirim notulen',
  'jangan lupa bawa laptop', 'segera kabari tim', 'tindak lanjut dari rapat kemarin', 'tindaklanjut vendor', 'to-do: rapikan dokumen',
  'deadline Senin depan', 'tenggat pengumpulan Rabu', 'Kita perlu update dokumen ini', 'Semua harus submit hari ini',
  'ok. tolong kirim ya', 'jgn lupa bayar', 'mhn dicek', 'fu ke klien', 'deadlinenya Jumat', 'deadline-nya Jumat', 'todo: rapikan', 'To-Do: rapikan', 'TOLONG DICEK', 'Mohon izin untuk pindah jadwal',
];
const negatives = [
  'perlu banget kopi nih', 'harus nya sih enak', 'harusnya sih enak', 'tidak perlu repot', 'nggak perlu dikirim', 'gak harus hari ini', 'tak harus',
  'ga perlu deh', 'nggak usah segera', 'mohon maaf ya telat', 'apakah perlu rapat?', 'kenapa harus hari ini?', 'bisakah hujan reda',
  'dia bilang tolong kirim', 'katanya harap tenang', 'dia nulis "tolong kirim laporan"', '> tolong kirim laporan', 'tolong-menolong itu bagus',
  'harapan kita besar', 'Tidak perlu repot', 'TIDAK PERLU', 'Nggak perlu dikirim', 'Gak harus hari ini', 'Tak harus', 'Katanya harap tenang', 'Perlu Banget kopi', 'tdk perlu', 'nda perlu', 'ndak harus', 'gk perlu', 'harap maklum', 'mohon doanya', 'mohon maklum', 'kung fu film', 'kung fu ya', 'kung fu dong', 'kung fu sama dia', 'mhn maaf telat', 'halo semua', 'makan siang di mana', '',
];

test('detects common Indonesian requests', () => { for (const t of positives) assert.equal(isActionItem(t), true, t); });
test('ignores casual, negated, quoted and question-only Indonesian text', () => { for (const t of negatives) assert.equal(isActionItem(t), false, t); });
test('keeps existing English patterns', () => {
  for (const t of ['TODO: fix it', 'new action item for you', 'Please send the report', 'can you check this', 'we need to ship', 'let me follow up']) assert.equal(isActionItem(t), true, t);
  for (const t of ['pleasant weather', 'nothing to see', 'meeting lasts 2 hrs', 'hrs', 'nothing to do today', 'what to do now', 'to do list is empty']) assert.equal(isActionItem(t), false, t);
});
test('long adversarial input stays fast', () => {
  const t0 = Date.now();
  isActionItem('tidak perlu '.repeat(333));
  assert.ok(Date.now() - t0 < 500);
});
test('buildDigest lists Indonesian action items', () => {
  const r = buildDigest([
    { group: 'Team', sender: 'A', text: 'tolong kirim laporan besok', timestamp: '2026-01-01T00:00:00Z' },
    { group: 'Team', sender: 'B', text: 'perlu banget kopi nih', timestamp: '2026-01-01T00:01:00Z' },
  ], new Date('2025-12-31'), new Date('2026-01-02'));
  assert.deepEqual(r.actionItems, ['Team — tolong kirim laporan besok']);
});
