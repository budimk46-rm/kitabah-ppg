#!/usr/bin/env node
/* audit-hadir-tanpa-frekuensi.cjs — READ-ONLY.
   Premis user: absensi cuma bisa diisi kalau ada pertemuan, jadi kalau "Kehadiran"
   ada angkanya, "Kepatuhan Frekuensi" & "Progress Materi" WAJIB ada angkanya juga.

   Script ini mencari 3 kemungkinan penyebab angka itu hilang walau absensi ada:
     A. Pertemuan/absensi menempel di kelas yang nama_kelas/jenjang-nya TIDAK dikenali
        tingkatanUntukRanking() -> kelas itu tidak masuk bucket jenjang mana pun,
        jadi kolom jenjang tampil "—" walau grupnya punya absensi.
     B. Pertemuan/absensi ada, tapi kurikulum jenjang+semester kelas itu tidak punya
        baris materi di bulan tsb -> target materi 0 -> "Progress Materi" = "—".
     C. pertemuan.bulan beda dgn bulan dari pertemuan.tanggal -> pertemuan "hilang"
        dari bulan yang dipilih user (kehadiran bulan itu ikut hilang, bukan "—").

   Pakai: node scripts/audit-hadir-tanpa-frekuensi.cjs [tahunAjaran]
   Default tahun ajaran = berjalan (Juli..Desember 2026 utk TA 2026/2027).
*/
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PAGE = 1000;

const sbSrc = fs.readFileSync(path.join(ROOT, 'supabase.js'), 'utf8');
const BASE = sbSrc.match(/SUPABASE_URL\s*=\s*'([^']+)'/)?.[1];
const KEY = sbSrc.match(/SUPABASE_ANON_KEY\s*=\s*'([^']+)'/)?.[1];
if (!BASE || !KEY) {
  console.error('Gagal membaca SUPABASE_URL / SUPABASE_ANON_KEY dari supabase.js');
  process.exit(1);
}
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function sbGet(p) {
  let off = 0, all = [];
  for (;;) {
    const res = await fetch(`${BASE}/rest/v1/${p}`, {
      headers: { ...H, 'Range-Unit': 'items', Range: `${off}-${off + PAGE - 1}` },
    });
    const t = await res.text();
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${t.slice(0, 300)}`);
    if (!t || !t.trim()) return all;
    const d = JSON.parse(t);
    if (!Array.isArray(d)) return d;
    all = all.concat(d);
    if (d.length < PAGE) break;
    off += PAGE;
  }
  return all;
}

function getTahunAjaran(d = new Date()) {
  const y = d.getFullYear();
  return d.getMonth() + 1 >= 7 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
}

// Samakan persis dgn tingkatanDariKelas() + tingkatanUntukRanking() di app.js
function tingkatanUntukRanking(kelas) {
  const nama = (kelas.nama_kelas || '').toUpperCase().trim();
  if (nama.startsWith('CABERAWIT')) return 'caberawit';
  if (nama.startsWith('PRA REMAJA')) return 'pra_remaja';
  if (nama.startsWith('REMAJA')) return 'remaja';
  if (nama.startsWith('PRA NIKAH')) return 'pra_nikah';
  const jenjang = (kelas.jenjang || '').toUpperCase().trim();
  if (jenjang === 'PAUD TK' || nama.startsWith('PAUD')) return 'caberawit';
  return null;
}

const BULAN_SEM1 = ['Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

(async () => {
  const ta = process.argv[2] || getTahunAjaran();
  console.log(`\n=== Audit "ada absensi tapi frekuensi/materi kosong" — TA ${ta} ===\n`);

  const [kelasAll, materiAll, kelompokAll, pertemuanAll] = await Promise.all([
    sbGet('kelas?select=id,kelompok_id,desa_id,nama_kelas,jenjang,semester'),
    sbGet('materi?select=id,jenjang,semester,juli,agustus,september,oktober,november,desember'),
    sbGet('kelompok?select=id,nama'),
    sbGet(`pertemuan?tahun_ajaran=eq.${encodeURIComponent(ta)}&select=id,kelas_id,tanggal,bulan,tahun_ajaran`),
  ]);

  const kelasById = Object.fromEntries(kelasAll.map(k => [k.id, k]));
  const klpNama = Object.fromEntries(kelompokAll.map(k => [k.id, k.nama]));
  const pertemuanIds = pertemuanAll.map(p => p.id);

  let absensiAll = [];
  const CHUNK = 150;
  for (let i = 0; i < pertemuanIds.length; i += CHUNK) {
    const part = pertemuanIds.slice(i, i + CHUNK);
    absensiAll = absensiAll.concat(await sbGet(`absensi?pertemuan_id=in.(${part.join(',')})&select=pertemuan_id,santri_id,status`));
  }
  const absensiPerPertemuan = {};
  absensiAll.forEach(a => { absensiPerPertemuan[a.pertemuan_id] = (absensiPerPertemuan[a.pertemuan_id] || 0) + 1; });

  // Target materi per (jenjang|semester) untuk tiap bulan
  const targetMap = {};
  BULAN_SEM1.forEach(b => { targetMap[b] = {}; });
  materiAll.forEach(r => {
    const key = `${(r.jenjang || '').toUpperCase()}|${String(r.semester)}`;
    BULAN_SEM1.forEach(b => {
      const v = r[b.toLowerCase()];
      if (v && String(v).trim()) targetMap[b][key] = (targetMap[b][key] || 0) + 1;
    });
  });

  const kasusA = [], kasusB = [], kasusC = [];
  BULAN_SEM1.forEach(b => {
    const pertemuanBulan = pertemuanAll.filter(p => String(p.bulan || '').toLowerCase() === b.toLowerCase());
    const aktif = pertemuanBulan.filter(p => (absensiPerPertemuan[p.id] || 0) > 0);
    const kelasAbsen = new Set(aktif.map(p => p.kelas_id));

    pertemuanBulan.forEach(p => {
      if (!p.tanggal) return;
      const namaBulanTanggal = BULAN_SEM1[new Date(p.tanggal + 'T00:00:00').getMonth()];
      if (namaBulanTanggal && namaBulanTanggal.toLowerCase() !== b.toLowerCase()) {
        kasusC.push({ bulan: b, tanggal: p.tanggal, kelas: kelasById[p.kelas_id], jumlahAbsensi: absensiPerPertemuan[p.id] || 0 });
      }
    });

    kelasAbsen.forEach(kelasId => {
      const k = kelasById[kelasId];
      if (!k) { kasusA.push({ bulan: b, kelasId, alasan: 'kelas_id tidak ada di tabel kelas' }); return; }
      const t = tingkatanUntukRanking(k);
      if (!t) kasusA.push({ bulan: b, kelas: k, alasan: 'nama_kelas/jenjang tidak dikenali aturan ranking' });
      const key = `${(k.jenjang || '').toUpperCase()}|${String(k.semester)}`;
      if (!(targetMap[b][key] || 0)) kasusB.push({ bulan: b, kelas: k, tingkatan: t });
    });
  });

  const fmtKelas = (k) => `${klpNama[k.kelompok_id] || k.kelompok_id} / ${k.nama_kelas} (${k.jenjang}, sem ${k.semester})`;

  // D. Kelas yang jenjangnya tidak match PERSIS dengan kurikulum (app.js:2322 pakai
  // `r.jenjang === k.jenjang`, case-sensitive & tanpa trim). Kalau beda spasi/huruf,
  // target materi = 0 -> "Progress Materi" = "—" walau absensi & frekuensi normal.
  const jenjangMateri = new Set(materiAll.map(r => r.jenjang));
  const jenjangMateriUpper = new Set(materiAll.map(r => String(r.jenjang || '').toUpperCase().trim()));
  const kasusD = [];
  kelasAll.forEach(k => {
    if (!k.jenjang) { kasusD.push({ kelas: k, alasan: 'jenjang kosong' }); return; }
    if (jenjangMateri.has(k.jenjang)) return;
    kasusD.push({
      kelas: k,
      alasan: jenjangMateriUpper.has(String(k.jenjang).toUpperCase().trim())
        ? `beda penulisan: kelas="${k.jenjang}" vs kurikulum="${[...jenjangMateri].find(j => String(j).toUpperCase().trim() === String(k.jenjang).toUpperCase().trim())}"`
        : `tidak ada di kurikulum sama sekali: "${k.jenjang}"`,
    });
  });

  console.log(`Kelas: ${kelasAll.length} | pertemuan TA ini: ${pertemuanAll.length} | baris absensi: ${absensiAll.length}`);
  console.log(`Kurikulum: ${materiAll.length} baris\n`);

  console.log(`A. Kelas PUNYA absensi tapi jenjangnya tidak dikenali (kolom jenjang -> "—"): ${kasusA.length}`);
  [...new Map(kasusA.map(x => [`${x.kelas ? x.kelas.id : x.kelasId}|${x.bulan}`, x])).values()]
    .slice(0, 25).forEach(x => console.log(`   • ${x.bulan}: ${x.kelas ? fmtKelas(x.kelas) : x.kelasId} -> ${x.alasan}`));

  console.log(`\nB. Kelas PUNYA absensi tapi kurikulum bulan itu kosong (Progress Materi -> "—"): ${kasusB.length}`);
  [...new Map(kasusB.map(x => [`${x.kelas.id}|${x.bulan}`, x])).values()]
    .slice(0, 25).forEach(x => console.log(`   • ${x.bulan}: ${fmtKelas(x.kelas)}`));

  console.log(`\nC. Pertemuan yang kolom bulan != bulan di tanggal: ${kasusC.length}`);
  kasusC.slice(0, 25).forEach(x => console.log(`   • kolom bulan ${x.bulan}, tanggal ${x.tanggal} (${x.jumlahAbsensi} absensi) ${x.kelas ? fmtKelas(x.kelas) : ''}`));

  console.log(`\nD. Kelas yang jenjangnya TIDAK match persis kurikulum (target materi -> 0): ${kasusD.length}`);
  kasusD.slice(0, 25).forEach(x => console.log(`   • ${fmtKelas(x.kelas)} -> ${x.alasan}`));

  const total = kasusA.length + kasusB.length + kasusC.length + kasusD.length;
  console.log(total
    ? `\n>>> Ada ${total} temuan: premis "absensi ada -> frekuensi/materi pasti ada angka" TIDAK selalu benar di data ini.`
    : '\n>>> 0 temuan: setiap kelas yang punya absensi punya jenjang dikenali & kurikulum bulan itu. Jadi kalau UI tampil "—", penyebabnya bukan data.');
  console.log('');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
