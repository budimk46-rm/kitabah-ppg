#!/usr/bin/env node
/* check-dashboard-ranking.cjs — Jalankan hitungRingkasanKbm() ASLI dari app.js
   terhadap data Supabase live, lalu cetak tabel Rangking per jenjang persis seperti
   yang tampil di kartu Dashboard. READ-ONLY.

   Pakai:
     node scripts/check-dashboard-ranking.cjs [bulan] [kelompok|ALL] [hadir|freq|materi]
   Contoh:
     node scripts/check-dashboard-ranking.cjs November Kanigoro hadir
     node scripts/check-dashboard-ranking.cjs November ALL freq

   Gunanya: memastikan "—" hanya muncul utk jenjang yang kelompoknya MEMANG tidak
   punya kelas, sedangkan kelas yang ada tapi belum ada pertemuan harus tampil 0%. */
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const ROOT = path.resolve(__dirname, '..');

const src = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const ast = acorn.parse(src, { ecmaVersion: 2022, sourceType: 'script' });
const pick = (name) => {
  for (const node of ast.body) {
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name === name) return src.slice(node.start, node.end);
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations) {
        if (d.id && d.id.name === name) return src.slice(node.start, node.end);
      }
    }
  }
  throw new Error('tidak ketemu di app.js: ' + name);
};
const codeFn = pick('hitungRingkasanKbm');
const codeTing = pick('tingkatanDariKelas');
const codeUrut = pick('tingkatanUntukRanking');
// hitungRingkasanKbm() memakai kelompokSantriId() utk menghitung Total Generus.
// Tanpa ini script error "kelompokSantriId is not defined".
const codeKlpSantri = pick('kelompokSantriId');

const sbSrc = fs.readFileSync(path.join(ROOT, 'supabase.js'), 'utf8');
const BASE = sbSrc.match(/SUPABASE_URL\s*=\s*\n?\s*'([^']+)'/)?.[1];
const KEY = sbSrc.match(/SUPABASE_ANON_KEY\s*=\s*\n?\s*'([^']+)'/)?.[1];
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const PAGE = 1000;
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
const inFilter = (ids) => `in.(${ids.join(',')})`;
const BULAN = process.argv[2] || 'November';
const TA = getTahunAjaran();
const FREKUENSI_MIN_PER_BULAN = { caberawit: 20, pra_remaja: 12, remaja: 12, pra_nikah: 12 };
const FREKUENSI_TINGKATAN_LIST = ['caberawit', 'pra_remaja', 'remaja', 'pra_nikah'];

// Stub SB secukupnya — query-nya sama dgn yg dipakai aplikasi (absensi di-chunk 150).
const cache = {};
const SB = {
  kelas: {
    getByKelompokIds: async (ids) => (cache.k = cache.k || await sbGet('kelas?select=id,kelompok_id,desa_id,nama_kelas,jenjang,semester')).filter(k => ids.includes(k.kelompok_id)),
    getByDesa: async (d) => (cache.k = cache.k || await sbGet('kelas?select=id,kelompok_id,desa_id,nama_kelas,jenjang,semester')).filter(k => k.desa_id === d),
  },
  // Join kelas wajib: kelompokSantriId() membaca s.kelas.desa_id / s.kelas.kelompok_id
  // (kelas gabungan -> santri dihitung milik kelompok asalnya).
  santri: { getAll: async () => (cache.s = cache.s || await sbGet('santri?select=id,nama,kelas_id,kelompok_asal_id,kelas(kelompok_id,desa_id)')) },
  materi: { getAll: async () => (cache.m = cache.m || await sbGet('materi?select=*')) },
  progress: {
    getByKelompokIds: async (ids, ta, bulan) => sbGet(`progress?kelompok_id=${inFilter(ids)}&tahun_ajaran=eq.${encodeURIComponent(ta)}&bulan=eq.${encodeURIComponent(bulan)}&select=id,kelompok_id,materi_id,bulan&order=id`),
  },
  pertemuan: {
    getByKelasIds: async (ids, ta, bulan) => sbGet(`pertemuan?kelas_id=${inFilter(ids)}&tahun_ajaran=eq.${encodeURIComponent(ta)}&bulan=eq.${encodeURIComponent(bulan)}&select=id,kelas_id`),
  },
  absensi: {
    getByPertemuanIds: async (ids) => {
      const uniq = [...new Set(ids)].filter(Boolean);
      if (!uniq.length) return [];
      const CHUNK = 150, parts = [];
      for (let i = 0; i < uniq.length; i += CHUNK) parts.push(uniq.slice(i, i + CHUNK));
      const res = await Promise.all(parts.map(c => sbGet(`absensi?pertemuan_id=${inFilter(c)}&select=pertemuan_id,santri_id,status`)));
      return res.flat();
    },
  },
};
const App = { cache: {} };

const hitungRingkasanKbm = new Function(
  'SB', 'App', 'getTahunAjaran', 'currentMonthName', 'ensureMateriBulan',
  'FREKUENSI_MIN_PER_BULAN', 'FREKUENSI_TINGKATAN_LIST', 'tingkatanDariKelas',
  'kelompokSantriId',
  `${codeTing}\n${codeUrut}\n${codeKlpSantri}\n${codeFn}\nreturn hitungRingkasanKbm;`
)(
  SB, App, () => TA, () => BULAN, async () => {},
  FREKUENSI_MIN_PER_BULAN, FREKUENSI_TINGKATAN_LIST, (nama) => {
    const e = (nama || '').toUpperCase().trim();
    if (e.startsWith('CABERAWIT')) return 'caberawit';
    if (e.startsWith('PRA REMAJA')) return 'pra_remaja';
    if (e.startsWith('REMAJA')) return 'remaja';
    if (e.startsWith('PRA NIKAH')) return 'pra_nikah';
    return null;
  }
);

(async () => {
  const kelompokList = await sbGet('kelompok?select=id,nama,desa_id');
  const namaById = Object.fromEntries(kelompokList.map(k => [k.id, k.nama]));
  const argKlp = process.argv[3] || 'ALL';
  const scope = argKlp !== 'ALL'
    ? kelompokList.filter(k => String(k.nama).toLowerCase().includes(argKlp.toLowerCase())).map(k => k.id)
    : kelompokList.map(k => k.id);
  App.cache.kelompok = kelompokList;
  if (!scope.length) { console.error('Kelompok tidak ketemu:', argKlp); process.exit(1); }

  const mode = process.argv[4] || 'hadir';
  const kbm = await hitungRingkasanKbm(scope, BULAN);

  // Mode "cek": cari sel dimana Kehadiran punya angka tapi Kepatuhan Frekuensi "—",
  // atau sebaliknya. Kalau ada, premis "ada absensi -> frekuensi terisi" dilanggar kode.
  if (mode === 'cek') {
    const T = FREKUENSI_TINGKATAN_LIST;
    let mismatch = 0, materiNull = 0;
    kbm.perKelompok.forEach(r => {
      T.forEach(t => {
        const h = r.hadirByTingkatan[t], f = r.freqByTingkatan[t], m = r.materiByTingkatan[t];
        const hNull = h.pct === null, fNull = f.pct === null;
        if (hNull !== fNull) {
          mismatch++;
          console.log(`MISMATCH ${namaById[r.kelompokId]} / ${t}: kehadiran=${hNull ? '-' : h.pct + '%'} (${h.totalH}/${h.totalSlot}) | frekuensi=${fNull ? '-' : f.pct + '%'} (${f.actual}/${f.target})`);
        }
        if (!hNull && m.pct === null) {
          materiNull++;
          console.log(`MATERI "-" ${namaById[r.kelompokId]} / ${t}: kehadiran=${h.pct}% (${h.totalH}/${h.totalSlot}), target materi=${m.target}`);
        }
      });
    });
    const sel = kbm.perKelompok.length * T.length;
    console.log(`\n${BULAN}: ${kbm.perKelompok.length} kelompok x ${T.length} jenjang = ${sel} sel`);
    console.log(`Mismatch kehadiran vs frekuensi : ${mismatch}`);
    console.log(`Sel kehadiran ada, materi "-"  : ${materiNull}`);
    return;
  }

  const key = mode === 'hadir' ? 'hadirByTingkatan' : mode === 'freq' ? 'freqByTingkatan' : 'materiByTingkatan';
  const label = { caberawit: 'Caberawit', pra_remaja: 'Pra Remaja', remaja: 'Remaja', pra_nikah: 'Pra Nikah' };
  const fmt = (v) => (v === null ? '-' : v + '%');

  console.log(`\nTahun ajaran ${TA} | bulan ${BULAN} | ${scope.length} kelompok | mode ${mode}`);
  console.log('("-" = tidak ada kelas jenjang itu, "0%" = kelas ada tapi belum ada pertemuan/absensi)\n');
  console.log('KELOMPOK'.padEnd(20) + FREKUENSI_TINGKATAN_LIST.map(t => label[t].padEnd(15)).join(''));
  kbm.perKelompok.forEach(r => {
    const cells = FREKUENSI_TINGKATAN_LIST.map(t => {
      const v = r[key][t];
      const d = mode === 'hadir' ? `${v.totalH}/${v.totalSlot}` : `${v.actual}/${v.target}`;
      return `${fmt(v.pct)} (${d})`.padEnd(15);
    });
    console.log(String(namaById[r.kelompokId]).slice(0, 19).padEnd(20) + cells.join(''));
  });
  console.log('');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });

