// supabase.js - Kitabah v2 Supabase Client
// Simpan file ini bersama index.html

const SUPABASE_URL = 'https://leastktlugjzupeohqag.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_HWHNNxI8i4BHUpJIL8lEcQ_RwIugn-o';

const SB_HEADERS = {
  'Content-Type': 'application/json',
  'apikey': SUPABASE_ANON_KEY,
  'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
};

// Generic REST API helper.
// GET di-paginasi otomatis (1000 baris per halaman) karena project Supabase ini
// punya batas keras max-rows=1000 di server — Range header "0-9999" dari client
// DIABAIKAN diam-diam oleh PostgREST, jadi query besar (misal progress/pertemuan
// se-31 kelompok) terpotong tanpa error dan bikin angka rekap salah (pernah
// kejadian: progres materi tampil 0% padahal datanya ada, karena kelompok itu
// kebagian halaman yang sudah lewat baris ke-1000).
//
// PENTING: paginasi Range WAJIB disertai ORDER BY yang unik & stabil. PostgREST
// menerjemahkan Range jadi LIMIT/OFFSET, dan tanpa ORDER BY urutan baris antar
// halaman tidak dijamin sama — satu baris bisa muncul 2x di halaman lain sementara
// baris lain HILANG tanpa error apa pun. Pernah kejadian (Nov): query progress
// 31 kelompok mengembalikan 2.481 baris tapi cuma 1.885 baris unik → 596 baris
// hilang, progress materi Desa Timur 2 tampil 0-8% seolah kosong. Karena itu semua
// helper GET besar di file ini memakai `&order=...` dengan `id` sebagai tie-breaker
// terakhir. Sebagai jaring pengaman, sbFetch() mengulang otomatis request
// multi-halaman yang belum punya `order=` memakai `order=id`.
// ── Cache GET di memori (per sesi aplikasi) ─────────────────────────────────
// Satu respons Supabase membawa ±1,1 KB HANYA untuk header, dan banyak halaman
// memanggil URL yang SAMA berulang kali (render ulang, pindah halaman lalu balik,
// beberapa widget butuh data yang sama). Cache 60 detik di bawah + penggabungan
// request identik yang masih jalan memotong request berulang itu tanpa mengubah
// data yang tampil: setiap operasi tulis (POST/PATCH/DELETE) langsung mengosongkan
// cache ini, jadi angka setelah simpan tetap segar.
const SB_GET_TTL = 60 * 1000;
const SB_GET_CACHE_MAX = 150;
const sbGetCache = new Map();    // url → { t, v }
const sbGetInflight = new Map(); // url → Promise (request yg masih jalan)
function sbGetCacheClear() { try { sbGetCache.clear(); } catch (e) {} }

// ── Istilah dapukan: DB tetap "PJP ...", yang tampil "Koordinator ..." ────────
// Isi database SENGAJA TIDAK diubah: dapukan lama tersimpan sebagai "PJP ..."
// (mis. "PJP Kelompok", "PJP KBM", "PJP Desa Sarpras", "PJP Kelompok KBM") supaya
// tetap cocok dengan konfigurasi & data lama. Konversi dilakukan di batas data:
//  · semua yang DIBACA → "Koordinator ..." (yang tampil di layar, PDF, ekspor)
//  · semua yang DITULIS → dikembalikan ke "PJP ..." (database tetap seragam)
// Dua-duanya idempoten, jadi aman dipanggil berulang (baca 2x tetap Koordinator,
// tulis 2x tetap PJP).
const dapukanTampil = (v) => typeof v === 'string' ? v.replace(/\bPJP\b/gi, 'Koordinator') : v;
const dapukanDb = (v) => typeof v === 'string' ? v.replace(/\bKoordinator\b/gi, 'PJP') : v;
// Baris ber-kolom `jabatan` (musyawarah_peserta, anggota) → versi tampilan
const mapJabatanTampil = (rows) => Array.isArray(rows)
  ? rows.map(r => (r && typeof r.jabatan === 'string') ? { ...r, jabatan: dapukanTampil(r.jabatan) } : r)
  : rows;
// Payload tulis ber-kolom `jabatan` → versi database
const mapJabatanDb = (data) => (data && typeof data.jabatan === 'string')
  ? { ...data, jabatan: dapukanDb(data.jabatan) } : data;
// Baris musyawarah_absensi (jabatan_tamu + relasi musyawarah_peserta.jabatan) → tampilan
const mapAbsensiTampil = (rows) => Array.isArray(rows) ? rows.map(r => {
  if (!r) return r;
  const out = { ...r };
  if (typeof out.jabatan_tamu === 'string') out.jabatan_tamu = dapukanTampil(out.jabatan_tamu);
  if (out.musyawarah_peserta && typeof out.musyawarah_peserta.jabatan === 'string') {
    out.musyawarah_peserta = { ...out.musyawarah_peserta, jabatan: dapukanTampil(out.musyawarah_peserta.jabatan) };
  }
  return out;
}) : rows;
const mapAbsensiDb = (data) => (data && typeof data.jabatan_tamu === 'string')
  ? { ...data, jabatan_tamu: dapukanDb(data.jabatan_tamu) } : data;
// Baris musyawarah_konfigurasi (dapukan_wajib[]) → tampilan
const mapKonfigTampil = (rows) => Array.isArray(rows) ? rows.map(r => (r && Array.isArray(r.dapukan_wajib))
  ? { ...r, dapukan_wajib: r.dapukan_wajib.map(dapukanTampil) } : r) : rows;

async function sbFetch(path, options = {}) {
  const url = `${SUPABASE_URL}/rest/v1/${path}`;
  const method = options.method || 'GET';

  if (method !== 'GET') {
    const hasil = await sbFetchRaw(url, options);
    // Ada tulisan → data yang tersimpan di cache bisa sudah tidak akurat.
    sbGetCacheClear();
    return hasil;
  }

  const hit = sbGetCache.get(url);
  if (hit && Date.now() - hit.t < SB_GET_TTL) return hit.v;
  const jalan = sbGetInflight.get(url);
  if (jalan) return jalan; // request identik masih jalan → pakai hasil yang sama
  const p = sbFetchRaw(url, options).then(v => {
    sbGetCache.set(url, { t: Date.now(), v });
    if (sbGetCache.size > SB_GET_CACHE_MAX) sbGetCache.delete(sbGetCache.keys().next().value);
    return v;
  }).finally(() => { sbGetInflight.delete(url); });
  sbGetInflight.set(url, p);
  return p;
}

async function sbFetchRaw(url, options = {}) {
  const method = options.method || 'GET';

  if (method === 'GET') {
    const PAGE_SIZE = 1000;
    // Tarik semua halaman Range utk satu URL. Return { all, halaman }.
    const tarikSemua = async (u) => {
      let offset = 0;
      let all = [];
      let halaman = 0;
      for (;;) {
        const res = await fetch(u, {
          ...options,
          headers: {
            ...SB_HEADERS,
            ...(options.headers || {}),
            'Range-Unit': 'items',
            'Range': `${offset}-${offset + PAGE_SIZE - 1}`,
          },
        });
        if (!res.ok) {
          const err = await res.text();
          throw new Error(`Supabase error ${res.status}: ${err.slice(0, 300)}`);
        }
        halaman++;
        if (res.status === 204) return { all: halaman === 1 ? null : all, halaman };
        const text = await res.text();
        if (!text || text.trim() === '') return { all: offset === 0 ? null : all, halaman };
        const data = JSON.parse(text);
        if (!Array.isArray(data)) return { all: data, halaman }; // objek tunggal — tidak perlu paginasi
        all = all.concat(data);
        if (data.length < PAGE_SIZE) break; // halaman terakhir
        offset += PAGE_SIZE;
      }
      return { all, halaman };
    };

    const hasil = await tarikSemua(url);
    const all = hasil.all;

    // Jaring pengaman anti baris-hilang: hasil >1 halaman (lebih dari 1000 baris)
    // tapi belum ada ORDER BY → ambil ulang dengan order=id (PK unik), pakai versi
    // yang stabil itu. (Kalau totalnya pas ≤1000 baris, tidak ada risiko sama sekali.)
    if (hasil.halaman > 1 && Array.isArray(all) && all.length > PAGE_SIZE && !/[?&]order=/.test(url)) {
      try {
        const urut = await tarikSemua(url + (url.includes('?') ? '&' : '?') + 'order=id');
        const list = urut.all;
        const ids = new Set(list.map(r => r && r.id));
        // Pastikan memang stabil (tidak ada id kembar) sebelum dipakai.
        if (Array.isArray(list) && list.length && ids.size === list.length) return list;
      } catch (e) {
        // Tabel/view tanpa kolom `id` (atau ada join yg bikin ambigu) → pakai hasil
        // apa adanya, tapi baris kembar dibuang dulu supaya hitungan tidak menggelembung.
        console.warn('sbFetch: gagal menyusun urutan stabil utk', path, '-', e.message);
      }
      const seen = new Set();
      return all.filter(r => {
        if (!r || r.id === undefined) return true;
        if (seen.has(r.id)) return false;
        seen.add(r.id);
        return true;
      });
    }
    return all;
  }

  const res = await fetch(url, {
    ...options,
    headers: { ...SB_HEADERS, ...(options.headers || {}) },
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Supabase error ${res.status}: ${err.slice(0, 300)}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text || text.trim() === '') return null;
  return JSON.parse(text);
}

// Hitung JUMLAH baris TANPA menarik datanya: satu request HEAD yang hasilnya cuma
// angka di header `Content-Range` (±300 byte, body kosong). Ini "penghemat egress"
// terbesar aplikasi: tabel santri ±1.579 baris = ±790 KB per tarikan, sedangkan cek
// jumlahnya cuma ±300 byte — jadi 1 : 2.600.
//
// Dipakai sbSantri.getAll() untuk memutuskan "data berubah atau tidak" sebelum
// menarik ulang tabel besar. Return angka, atau **null** kalau tidak bisa dipastikan
// (offline / proxy memblokir HEAD) — pemanggil WAJIB memperlakukan null sebagai
// "tidak tahu", bukan "nol".
async function sbCount(path) {
  const url = `${SUPABASE_URL}/rest/v1/${path}`;
  const headers = { ...SB_HEADERS, 'Prefer': 'count=exact', 'Range-Unit': 'items', 'Range': '0-0' };
  const bacaTotal = (res) => {
    // Contoh header: "Content-Range: 0-999/1579" → total 1579. Bisa juga "*/0".
    const cr = res.headers.get('content-range') || '';
    const total = parseInt(String(cr).split('/')[1], 10);
    return Number.isFinite(total) ? total : null;
  };
  try {
    let res = await fetch(url, { method: 'HEAD', headers });
    // Jaring pengaman: sebagian proxy/CDN menolak HEAD → ulangi pakai GET (body
    // tetap dibatasi `select=id` + Range 0-0, jadi cuma ±1 baris yang terkirim).
    if (!res.ok) res = await fetch(url, { headers });
    if (!res.ok) return null;
    return bacaTotal(res);
  } catch (e) {
    return null;
  }
}

// Cache persisten di localStorage (bertahan lintas reload/buka-ulang PWA) — khusus
// data referensi yang jarang berubah (kurikulum materi, daftar kelompok, daftar desa).
// App.cache di memori reset tiap reload, tapi localStorage ini tidak, jadi reload
// berulang (umum di PWA HP yang sering di-background lalu dibuka lagi) tidak perlu
// tarik ulang data yang sama dari server tiap kali — hemat egress Supabase.
const LS_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 jam — data referensi yg jarang berubah
// Tabel santri = objek terbesar yang ditarik aplikasi (±1.579 baris, ±790 KB) dan dipakai
// HAMPIR SEMUA halaman (Dashboard, Rekap, Data Santri, Absensi...). Dulu cache-nya cuma
// 30 menit, jadi satu HP yang dipakai kerja 4 jam menarik ±790 KB sampai 8x — ini
// penyumbang terbesar egress Supabase (batas free tier 5 GB/bulan).
//
// Sekarang bertingkat:
//   - umur < 10 menit      → pakai cache, TANPA request apa pun
//   - umur 10 mnt .. 6 jam → cukup "cek jumlah baris" (sbCount, ±300 byte). Kalau jumlah
//                            baris sama, cache dipakai lagi (data dianggap tidak berubah)
//   - umur > 6 jam         → tarik ulang penuh (menangkap perubahan yang TIDAK mengubah
//                            jumlah baris, mis. ganti nama/kelas/pindah kelompok)
// Simpan/hapus/ubah santri lewat aplikasi tetap langsung menghapus cache (lsCacheClear),
// jadi data yang baru diedit sendiri selalu langsung terlihat.
const LS_CACHE_TTL_SANTRI_CEK = 10 * 60 * 1000;     // 10 menit — jeda minimal antar cek
const LS_CACHE_TTL_SANTRI_MAX = 6 * 60 * 60 * 1000; // 6 jam — umur maksimal tanpa tarik ulang
function lsCacheGet(key, ttl) {
  try {
    const raw = localStorage.getItem('kc_' + key);
    if (!raw) return null;
    const { v, t } = JSON.parse(raw);
    if (!t || Date.now() - t > (ttl || LS_CACHE_TTL)) return null;
    return v;
  } catch (e) { return null; }
}
function lsCacheSet(key, v) {
  try { localStorage.setItem('kc_' + key, JSON.stringify({ v, t: Date.now() })); } catch (e) {}
}
// Simpan cache localStorage tapi batasi jumlah key dgn prefix tertentu — dipakai
// data materi yang dipecah per bulan / per jenjang (12 bulan × 16 jenjang kalau
// dibiarkan bisa menghabiskan kuota localStorage ±5 MB di HP).
function lsCacheSetCapped(key, v, prefix, max) {
  lsCacheSet(key, v);
  try {
    const keys = Object.keys(localStorage).filter(k => k.startsWith('kc_' + prefix));
    while (keys.length > max) localStorage.removeItem(keys.shift());
  } catch (e) {}
}
function lsCacheClear() {
  try {
    ['materi', 'kelompok', 'desa', 'santri', 'santri_cek', 'fgd_bk'].forEach(k => localStorage.removeItem('kc_' + k));
    // Varian materi per bulan (getBulan) & per jenjang+semester (getByJenjang).
    Object.keys(localStorage).forEach(k => {
      if (k.startsWith('kc_materi_bln_') || k.startsWith('kc_materi_js_')) localStorage.removeItem(k);
    });
  } catch (e) {}
  sbGetCacheClear();
}

// Daftar kolom eksplisit untuk tabel besar. Kolom yang tidak pernah dibaca aplikasi
// sengaja TIDAK diambil — ini penghemat egress Supabase free tier (batas 5 GB/bulan
// pernah terlampaui sekali, jadi setiap KB di sini penting).
// Yang paling besar: tabel `materi` punya 12 kolom bulan (juli...juni) — 80% berat
// payload kurikulum. Terukur: 1082 KB -> 300 KB (gzip 164 KB -> 16 KB) tiap kali
// daftar kurikulum ditarik, makanya `getAll()` sengaja TANPA kolom bulan.
//
// PENTING: isi kolom bulan itu TETAP DIPAKAI aplikasi (Kurikulum menampilkan target
// per bulan, Absensi & Jurnal menampilkan "Materi yang Disampaikan", Rekap KBM /
// Rekap Desa / Rekap Daerah / Dashboard menghitung target materi -> r['november']).
// Halaman-halaman itu WAJIB memakai KOLOM_MATERI_BULAN (per jenjang+semester) atau
// sbMateri.getBulan() (1 kolom bulan saja) — kalau tidak, materi tidak muncul dan
// target materi terbaca 0 (bug yang pernah terjadi: 8012dd9 menghapus kolom ini).
//
// Kalau nanti ada fitur baru yang butuh kolom lain: tambahkan di sini, JANGAN balik
// ke select=* — dengan select=*, tabel yang ditambah kolom baru otomatis membengkak.
const KOLOM_MATERI = 'id,jenjang,semester,bab,bab_title,sub,sub_title,no,topik,poin,poin_title';
// Nama kolom bulan di tabel `materi` (huruf kecil semua, dipakai sebagai key objek:
// r['november']). Urut tahun ajaran: Juli..Juni.
const BULAN_MATERI = ['juli','agustus','september','oktober','november','desember','januari','februari','maret','april','mei','juni'];
const KOLOM_MATERI_BULAN = KOLOM_MATERI + ',' + BULAN_MATERI.join(',');
// aktif & created_at/updated_at tidak pernah dibaca dari objek santri
// (aktif cuma dipakai sebagai filter query) — hemat ~18% payload.
const KOLOM_SANTRI_DASAR = 'id,kelas_id,nama,nis,jenis_kel,no_hp,nama_ortu,tgl_lahir,tingkatan,tingkatan_override,kelompok_asal_id,simpatisan_wali_id';
// `kelas_sekolah` = kelas sekolah AKTUAL tiap generus (TK-A/TK-B, SD 1..6, SMP 1..3,
// SMA 1..3, KULIAH) — diisi manual di form, dipakai untuk "Kenaikan Kelas Sekolah".
const KOLOM_SANTRI = KOLOM_SANTRI_DASAR + ',kelas_sekolah';
// Kolom kelas_sekolah ditambahkan lewat SQL manual di Supabase (lihat banner di menu
// Data Santri). Supaya aplikasi TIDAK ikut rusak kalau migrasinya belum dijalankan,
// keberadaan kolom itu dicek sekali lalu hasilnya di-cache 5 menit:
//   ada      -> select menyertakan kelas_sekolah
//   tidak ada -> pakai daftar kolom lama, fitur Kelas Sekolah disembunyikan
let _kelasSekolahAda = null;
async function cekKelasSekolah() {
  if (_kelasSekolahAda !== null) return _kelasSekolahAda;
  const cached = lsCacheGet('kelas_sekolah_ada', 5 * 60 * 1000);
  if (typeof cached === 'boolean') { _kelasSekolahAda = cached; return cached; }
  try {
    await sbFetch('santri?select=id,kelas_sekolah&limit=1');
    _kelasSekolahAda = true;
  } catch (e) {
    _kelasSekolahAda = false;
  }
  lsCacheSet('kelas_sekolah_ada', _kelasSekolahAda);
  return _kelasSekolahAda;
}
async function kolomSantri() {
  return (await cekKelasSekolah()) ? KOLOM_SANTRI : KOLOM_SANTRI_DASAR;
}

// aktif cuma filter query, created_at tidak ditampilkan — hemat ~14% payload.
const KOLOM_JAMAAH = 'id,kelompok_id,nama,jenis_kelamin,tgl_lahir,no_hp,keterangan,status_menikah,santri_id,pasangan_id,mtms_id,guru_sekolah_id,sub_pengajian_id,kepala_keluarga';
// Chat di-polling terus-menerus, jadi dikunci ke 6 kolom ini selamanya.
const KOLOM_CHAT = 'id,user_id,nama_lengkap,role,pesan,created_at';

// ============ AUTH (custom, bukan Supabase Auth) ============
// Login: utamakan verifikasi di SERVER lewat RPC `login_anggota` supaya hash sandi
// tidak perlu (dan tidak boleh) dikirim ke browser. Kalau fungsi RPC belum dipasang
// di database, otomatis jatuh ke cara lama (baca hash + bcrypt di browser), jadi
// aplikasi tetap jalan sebelum maupun sesudah penguncian database.
async function sbLogin(username, password) {
  const uname = username.trim();

  const viaRpc = await sbLoginViaRpc(uname, password);
  if (viaRpc) return viaRpc;

  // ---- cara lama (fallback): baca baris + cocokkan hash di browser ----
  let data = await sbFetch(`anggota?username=eq.${encodeURIComponent(uname)}&select=*`);
  if (!data || data.length === 0) {
    const alt = await sbFetch(`anggota?username=ilike.${encodeURIComponent(uname)}&select=*`);
    // ilike mengenal wildcard % dan _, jadi saring ulang agar benar-benar sama (abaikan kapital).
    data = (alt || []).filter(u => (u.username || '').toLowerCase() === uname.toLowerCase());
  }
  if (!data || data.length === 0) throw new Error('Nama pengguna tidak ditemukan.');
  const user = data[0];
  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) throw new Error('Kata sandi salah.');
  if (user.status === 'pending') throw new Error('PENDING');
  if (user.status === 'rejected') throw new Error('REJECTED');
  return mapJabatanTampil([user])[0];
}

// Panggil RPC login_anggota. Return:
//   objek user  -> kredensial VALID (hash tidak pernah keluar dari database)
//   null        -> RPC belum ada / tidak bisa dipakai, pemanggil pakai cara lama
//   throw Error -> kredensial salah / akun pending / rejected
async function sbLoginViaRpc(uname, password) {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/login_anggota`, {
      method: 'POST',
      headers: SB_HEADERS,
      body: JSON.stringify({ p_username: uname, p_password: password }),
    });
  } catch (e) {
    return null; // jaringan bermasalah -> coba cara lama
  }
  if (res.status === 404 || res.status === 400) return null; // fungsi belum dibuat -> pakai cara lama
  if (!res.ok) {
    // RPC ada tapi menolak/mengalami gangguan (401/403/5xx). Jangan diam-diam
    // jatuh ke cara lama: setelah Tahap 2 (hak baca password_hash dicabut),
    // cara lama pasti gagal dan pesan errornya jadi menyesatkan.
    throw new Error(`Layanan login sedang bermasalah (${res.status}). Coba lagi beberapa saat.`);
  }
  let rows;
  try { rows = await res.json(); } catch (e) { return null; }
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0] || {};
  const kode = row.status_code || 'ok';
  if (kode === 'no_user') throw new Error('Nama pengguna tidak ditemukan.');
  if (kode === 'bad_password') throw new Error('Kata sandi salah.');
  if (kode === 'empty_password') throw new Error('Kata sandi salah.');
  if (kode !== 'ok' || !row.profil) return null;
  const user = row.profil;
  if (user.status === 'pending') throw new Error('PENDING');
  if (user.status === 'rejected') throw new Error('REJECTED');
  return mapJabatanTampil([user])[0];
}

// Cek sandi (dipakai fitur ganti password sendiri). Utamakan RPC `cek_password`,
// fallback ke perbandingan hash lokal bila hash-nya masih ada di sesi.
async function sbCekPassword(username, plain, hashKnown) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/cek_password`, {
      method: 'POST',
      headers: SB_HEADERS,
      body: JSON.stringify({ p_username: username, p_password: plain }),
    });
    if (res.ok) {
      const v = await res.json();
      if (typeof v === 'boolean') return v;
    }
  } catch (e) { /* jatuh ke fallback */ }
  if (hashKnown) return verifyPassword(plain, hashKnown);
  return false;
}

// Verifikasi hash bcrypt. Tidak ada lagi jalur "plaintext dianggap cocok" dan
// tidak ada jalur SHA-256: seluruh 358 akun sudah bcrypt, jadi jalur lemah itu
// hanya memperbesar risiko.
async function verifyPassword(plain, hash) {
  if (!hash || typeof hash !== 'string') return false;
  if (hash.startsWith('$2')) {
    if (window.dcodeIO && window.dcodeIO.bcrypt) {
      return window.dcodeIO.bcrypt.compareSync(plain, hash);
    }
    // Library verifikasi belum termuat (mis. CDN terblokir / halaman baru setengah jalan).
    // Jangan balas "kata sandi salah" — sandinya bisa saja benar.
    throw new Error('Verifikasi sandi belum siap dimuat. Muat ulang halaman ini lalu coba lagi.');
  }
  return false;
}

// Hash password baru — WAJIB bcrypt. Tidak ada fallback SHA-256: lebih baik gagal
// terang-terangan daripada diam-diam menyimpan hash lemah ke database.
async function hashPassword(plain) {
  if (window.dcodeIO && window.dcodeIO.bcrypt) {
    const salt = window.dcodeIO.bcrypt.genSaltSync(10);
    return window.dcodeIO.bcrypt.hashSync(plain, salt);
  }
  throw new Error('Library pengaman sandi belum termuat. Muat ulang halaman ini lalu coba lagi.');
}


// ============ USERS ============
const sbUsers = {
  // password_hash sengaja TIDAK diambil: daftar user tidak butuh, dan makin sedikit
  // jalur baca hash makin kecil risikonya kalau database dikunci nanti.
  getAll: () => sbFetch('anggota?select=id,username,nama_lengkap,role,jabatan,status,kelompok_id,desa_id,akses_menu,akses_lintas,no_hp,created_at&order=created_at.asc').then(mapJabatanTampil),
  getPending: () => sbFetch('anggota?status=eq.pending&select=id,username,nama_lengkap,role,kelompok_id,desa_id,created_at&order=created_at.asc'),
  // Statistik Dashboard cuma butuh ANGKA jumlah akun & pendaftar — dulu menarik seluruh
  // tabel anggota (358 baris ±158 KB) hanya untuk 2 angka. Sekarang header-only (±300 byte).
  countAll: () => sbCount('anggota?select=id'),
  countPending: () => sbCount('anggota?status=eq.pending&select=id'),
  approve: (id) => sbFetch(`anggota?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) }),
  reject: (id) => sbFetch(`anggota?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'rejected' }) }),
  delete: (id) => sbFetch(`anggota?id=eq.${id}`, { method: 'DELETE' }),
  register: async (data) => {
    // RPC daftar_anggota kadang balas status non-2xx meski datanya SUNGGUHAN masuk
    // (kuirk lama Supabase) — jadi jangan langsung percaya/curigai dari status fetch-nya.
    // Cara paling pasti: cek ULANG ke database apakah barisnya benar-benar kebuat.
    await fetch(`${SUPABASE_URL}/rest/v1/rpc/daftar_anggota`, {
      method: 'POST',
      headers: SB_HEADERS,
      body: JSON.stringify({
        p_username: data.username,
        p_password: data.password_hash,
        p_nama: data.nama_lengkap,
        p_role: data.role,
        p_jabatan: dapukanDb(data.jabatan || ''),
        p_kelompok_id: data.kelompok_id || null,
        p_desa_id: data.desa_id || null,
      })
    });
    const cek = await sbFetch(`anggota?username=ilike.${encodeURIComponent(data.username)}&select=id`);
    if (!cek || !cek.length) {
      throw new Error('Pendaftaran gagal tersimpan. Coba lagi beberapa saat, atau hubungi admin kalau terus berulang.');
    }
    // No. HP belum didukung oleh RPC daftar_anggota (fungsi lama) — kirim lewat
    // PATCH terpisah begitu barisnya sudah kebuat, dicocokkan lewat username.
    if (data.no_hp) {
      try {
        await sbFetch(`anggota?username=ilike.${encodeURIComponent(data.username)}`, {
          method: 'PATCH', body: JSON.stringify({ no_hp: data.no_hp }),
        });
      } catch(e) { /* diamkan — kalaupun gagal, pop-up wajib saat login pertama tetap jadi jaring pengaman */ }
    }
    // Tidak cek response status — data sudah masuk
    return null;
  },
  update: (id, data) => sbFetch(`anggota?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(mapJabatanDb(data)) }),
  // "User Sedang Online" — heartbeat ringan + query yang aktif dalam N menit terakhir
  pingActive: (id) => sbFetch(`anggota?id=eq.${id}`, { method: 'PATCH', headers:{'Prefer':'return=minimal'}, body: JSON.stringify({ last_active: new Date().toISOString() }) }).catch(()=>{}),
  getOnline: (sinceIso) => sbFetch(`anggota?last_active=gte.${encodeURIComponent(sinceIso)}&status=eq.approved&select=id,nama_lengkap,role,kelompok_id,desa_id,last_active&order=last_active.desc`),
};

// ============ KELOMPOK & DESA ============
const sbKelompok = {
  getAll: async () => {
    const cached = lsCacheGet('kelompok');
    if (cached) return cached;
    const data = await sbFetch('kelompok?select=id,nama,desa_id,desa(id,nama)&order=desa_id,nama');
    lsCacheSet('kelompok', data);
    return data;
  },
  getByDesa: (desaId) => sbFetch(`kelompok?desa_id=eq.${desaId}&select=id,nama,desa_id&order=nama`),
};
const sbDesa = {
  getAll: async () => {
    const cached = lsCacheGet('desa');
    if (cached) return cached;
    const data = await sbFetch('desa?select=id,nama&order=id');
    lsCacheSet('desa', data);
    return data;
  },
};

// ============ MATERI ============
const sbMateri = {
  getAll: async () => {
    const cached = lsCacheGet('materi');
    if (cached) return cached;
    // Dipecah 2 (per semester) — bukan 1 request raksasa (~1552 baris kurikulum
    // sekaligus bisa bikin proses JSON.parse di HP lemah kerasa macet lama),
    // dan bukan 16 request kecil-kecil (sisa cara lama yang malah bikin banyak
    // koneksi bersamaan nabrak batas server gratis).
    const [sem1, sem2] = await Promise.all([
      sbFetch(`materi?semester=eq.1&select=${KOLOM_MATERI}&order=jenjang,id`),
      sbFetch(`materi?semester=eq.2&select=${KOLOM_MATERI}&order=jenjang,id`),
    ]);
    const data = [...(sem1||[]), ...(sem2||[])];
    lsCacheSet('materi', data);
    return data;
  },
  // Dipakai halaman yang MEMBUTUHKAN isi target bulanan (Absensi & Jurnal, Kurikulum)
  // → ikutkan 12 kolom bulan. Query-nya per jenjang+semester (bukan seluruh 1552 baris
  // kurikulum), jadi payload tetap kecil. Tanpa `limit`: sbFetch() sudah memaginasi
  // GET sendiri lewat Range header (1000 baris/halaman).
  getByJenjang: async (jenjang, semester) => {
    const cacheKey = `materi_js_${jenjang}_${semester}`;
    const cached = lsCacheGet(cacheKey);
    if (cached) return cached;
    const data = await sbFetch(`materi?jenjang=eq.${encodeURIComponent(jenjang)}&semester=eq.${semester}&select=${KOLOM_MATERI_BULAN}&order=id`);
    lsCacheSetCapped(cacheKey, data, 'materi_js_', 4);
    return data;
  },
  // Hanya SATU kolom bulan untuk seluruh kurikulum (≈15 KB gzip) — dipakai halaman
  // Rekap/Dashboard yang cuma menilai target materi satu bulan tertentu. Hasilnya
  // [{id, november}, ...] untuk ditempel ke App.cache.materi lewat ensureMateriBulan().
  // PENTING: jangan pasang `limit`/`offset` manual di sini. sbFetch() sudah memaginasi
  // dengan header Range (0-999, 1000-1999, ...) karena max-rows server = 1000 dan
  // tabel materi ±1552 baris. Kalau offset manual digabung dengan Range, PostgREST
  // menolak dengan 416 / PGRST103 ("Requested range not satisfiable").
  getBulan: async (bulan) => {
    const col = String(bulan || '').toLowerCase();
    if (!BULAN_MATERI.includes(col)) return [];
    // Cache 24 jam per kolom bulan: isinya cuma target kurikulum yang berubah
    // beberapa kali per tahun, sedangkan dulu kolom yang sama ditarik ulang tiap
    // kali Dashboard/Rekap dibuka (±15 KB + 1,1 KB header sekali jalan).
    const cacheKey = 'materi_bln_' + col;
    const cached = lsCacheGet(cacheKey);
    if (cached) return cached;
    const data = await sbFetch(`materi?select=id,${col}&order=id`);
    lsCacheSetCapped(cacheKey, data, 'materi_bln_', 6);
    return data;
  },
  // Curriculum diedit lewat app — hapus cache localStorage biar edit langsung kebaca,
  // bukan nunggu TTL 6 jam habis dulu.
  update: (id, data) => sbFetch(`materi?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(data) }).then(r => { lsCacheClear(); return r; }),
  insert: (data) => sbFetch('materi', { method: 'POST', headers: {'Prefer':'return=representation'}, body: JSON.stringify(data) }).then(r => { lsCacheClear(); return r; }),
  delete: (id) => sbFetch(`materi?id=eq.${id}`, { method: 'DELETE' }).then(r => { lsCacheClear(); return r; }),
};

// ============ KELAS ============
// `id` di akhir ORDER BY = tie-breaker supaya paginasi Range (1000 baris/halaman)
// tidak melompat/mengulang baris saat banyak kelas bernama sama antar kelompok.
const sbKelas = {
  getByKelompok: (kelompokId) =>
    sbFetch(`kelas?kelompok_id=eq.${kelompokId}&select=id,kelompok_id,desa_id,nama_kelas,jenjang,semester&order=nama_kelas,jenjang,semester,id`),
  // Ambil kelas untuk BANYAK kelompok sekaligus dalam satu request
  getByKelompokIds: (kelompokIds) => {
    const ids = [...new Set(kelompokIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`kelas?kelompok_id=in.(${ids.join(',')})&select=id,kelompok_id,desa_id,nama_kelas,jenjang,semester&order=nama_kelas,jenjang,semester,id`);
  },
  getByDesa: (desaId) =>
    sbFetch(`kelas?desa_id=eq.${desaId}&select=id,kelompok_id,desa_id,nama_kelas,jenjang,semester&order=nama_kelas,jenjang,semester,id`),
  insert: async (data) => {
    try {
      return await sbFetch('kelas', { method: 'POST', headers: {'Prefer':'return=representation'}, body: JSON.stringify(data) });
    } catch(e) {
      if (e.message && e.message.includes('409')) return [data];
      throw e;
    }
  },
  delete: (id) => sbFetch(`kelas?id=eq.${id}`, { method: 'DELETE' }),
  update: (id, data) => sbFetch(`kelas?id=eq.${id}`, { method: 'PATCH', headers:{'Prefer':'return=representation'}, body: JSON.stringify(data) }),
};

// ============ SANTRI ============
// `id` di akhir ORDER BY = tie-breaker (nama kembar lumrah) supaya paginasi Range stabil.
const sbSantri = {
  getByKelas: async (kelasId) =>
    sbFetch(`santri?kelas_id=eq.${kelasId}&aktif=eq.true&select=${await kolomSantri()}&order=nama,id`),
  delete: (id) => sbFetch(`santri?id=eq.${id}`, { method: 'DELETE' }).then(r => { lsCacheClear(); return r; }),
  // Ambil santri untuk BANYAK kelas sekaligus dalam satu request
  getByKelasIds: async (kelasIds) => {
    const ids = [...new Set(kelasIds)].filter(Boolean);
    if (!ids.length) return [];
    return sbFetch(`santri?kelas_id=in.(${ids.join(',')})&aktif=eq.true&select=${await kolomSantri()}&order=nama,id`);
  },
  getUnassigned: async (kelompokIds) => {
    const ids = [...new Set(Array.isArray(kelompokIds) ? kelompokIds : [kelompokIds])].filter(Boolean);
    if (!ids.length) return [];
    return sbFetch(`santri?aktif=eq.true&kelas_id=is.null&kelompok_asal_id=in.(${ids.map(id=>`"${id}"`).join(',')})&select=${await kolomSantri()}&order=nama,id`);
  },
  getByKelompok: async (kelompokId) =>
    sbFetch(`santri?aktif=eq.true&select=${await kolomSantri()},kelas!inner(kelompok_id,jenjang,nama_kelas)&kelas.kelompok_id=eq.${kelompokId}&order=nama,id`),
  // Di-cache localStorage bertingkat (lihat LS_CACHE_TTL_SANTRI_* di atas). Mutasi
  // (insert/update/delete) di bawah otomatis hapus cache ini.
  getAll: async () => {
    const cached = lsCacheGet('santri', LS_CACHE_TTL_SANTRI_MAX);
    if (cached) {
      const cekTerakhir = lsCacheGet('santri_cek') || 0;
      // Baru dicek < 10 menit lalu → tidak perlu request apa pun.
      if (Date.now() - cekTerakhir < LS_CACHE_TTL_SANTRI_CEK) return cached;
      // Cek murah (±300 byte): jumlah baris di server masih sama dengan isi cache?
      const jumlahServer = await sbCount('santri?aktif=eq.true&select=id');
      if (jumlahServer !== null && jumlahServer === cached.length) {
        lsCacheSet('santri_cek', Date.now());
        return cached;
      }
      // Tidak bisa dipastikan (offline/proxy blokir HEAD) → pakai cache, JANGAN catat
      // 'santri_cek' supaya cek dicoba lagi di pemanggilan berikutnya.
      if (jumlahServer === null) return cached;
      // Jumlah baris berubah → ada santri baru/keluar, lanjut tarik ulang penuh.
    }
    // TANPA `limit`: sbFetch() sudah memaginasi GET lewat Range (1000 baris/halaman).
    // `limit=5000` dulu memasang batas keras di server — begitu santri aktif >5000,
    // baris sisanya hilang diam-diam dan semua hitungan kehadiran/generus jadi kurang.
    const data = await sbFetch(`santri?aktif=eq.true&select=${await kolomSantri()},kelas(id,kelompok_id,desa_id,jenjang,nama_kelas,kelompok(nama,desa_id))&order=nama,id`);
    lsCacheSet('santri', data);
    lsCacheSet('santri_cek', Date.now());
    return data;
  },
  insert: (data) => sbFetch('santri', {
    method: 'POST',
    headers: {'Prefer':'return=representation'},
    body: JSON.stringify(Array.isArray(data) ? data : [data])
  }).then(r => { lsCacheClear(); return r; }),
  update: (id, data) => sbFetch(`santri?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(data) }).then(r => { lsCacheClear(); return r; }),
  softDelete: (id) => sbFetch(`santri?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ aktif: false }) }).then(r => { lsCacheClear(); return r; }),
};

// ============ PERTEMUAN ============
// `id` sbg tie-breaker: banyak pertemuan bertanggal SAMA (satu tanggal, banyak kelas),
// tanpa itu paginasi Range bisa mengulang/menghilangkan baris.
const sbPertemuan = {
  getByKelas: (kelasId, ta, bulan) =>
    sbFetch(`pertemuan?kelas_id=eq.${kelasId}${ta?'&tahun_ajaran=eq.'+encodeURIComponent(ta):''}${bulan?'&bulan=eq.'+encodeURIComponent(bulan):''}&select=*&order=tanggal.desc,id`),
  // Ambil pertemuan untuk BANYAK kelas sekaligus dalam satu request.
  // bulan opsional — kalau diisi, scope ke 1 bulan saja (jauh lebih hemat drpd tarik
  // satu tahun ajaran penuh tiap buka halaman rekap).
  getByKelasIds: (kelasIds, ta, bulan) => {
    const ids = [...new Set(kelasIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`pertemuan?kelas_id=in.(${ids.join(',')})${ta?'&tahun_ajaran=eq.'+encodeURIComponent(ta):''}${bulan?'&bulan=eq.'+encodeURIComponent(bulan):''}&select=*&order=tanggal.desc,id`);
  },
  insert: (data) => sbFetch('pertemuan', {
    method: 'POST',
    headers: {'Prefer':'return=representation'},
    body: JSON.stringify(data)
  }),
  update: (id, data) => sbFetch(`pertemuan?id=eq.${id}`, {
    method: 'PATCH',
    headers: {'Prefer':'return=representation'},
    body: JSON.stringify(data)
  }),
  delete: (id) => sbFetch(`pertemuan?id=eq.${id}`, { method: 'DELETE' }),
};

// ============ JURNAL ============
const sbJurnal = {
  // anggota(nama_lengkap) via guru_id — biar admin bisa tau siapa yg terakhir isi jurnal ini.
  getByPertemuan: (pertemuanId) =>
    sbFetch(`jurnal?pertemuan_id=eq.${pertemuanId}&select=*,jurnal_materi(*),anggota(nama_lengkap)`),
  upsert: (data) => sbFetch('jurnal?on_conflict=pertemuan_id,guru_id', {
    method: 'POST',
    headers: {'Prefer': 'resolution=merge-duplicates,return=minimal'},
    body: JSON.stringify(data)
  }),
  insertMateri: (jurnalId, materiEntries, bulanTarget) => {
    // materiEntries: [{id, status}] — status 'tuntas' | 'belum_tuntas'
    const rows = materiEntries.map(m => ({ jurnal_id: jurnalId, materi_id: m.id, status: m.status || 'tuntas', bulan_target: bulanTarget }));
    return sbFetch('jurnal_materi', {
      method: 'POST',
      headers: {'Prefer': 'resolution=ignore-duplicates'},
      body: JSON.stringify(rows)
    });
  },
  deleteMateri: (jurnalId) => sbFetch(`jurnal_materi?jurnal_id=eq.${jurnalId}`, { method: 'DELETE' }),
  // Ambil SEMUA materi yang pernah dipilih guru (status apa saja) untuk BANYAK kelompok
  // sekaligus, lewat join jurnal_materi -> jurnal -> pertemuan -> kelas (biar tau kelas_id-nya,
  // tanpa perlu daftar ID pertemuan yang bisa ribuan/kepanjangan buat 1 URL). Dipakai Rekap KBM
  // buat bedain "Tuntas" vs "Belum Tuntas" vs "Belum Dibahas" — bukan cuma progress (Tuntas) doang.
  // bulan opsional — scope ke bulan_target tertentu saja (jauh lebih hemat drpd tarik
  // histori satu tahun ajaran penuh tiap buka halaman rekap).
  getMateriByKelompokIds: (kelompokIds, bulan) => {
    const ids = [...new Set(kelompokIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`jurnal_materi?select=id,materi_id,status,bulan_target,jurnal!inner(pertemuan!inner(kelas_id,kelas!inner(kelompok_id)))&jurnal.pertemuan.kelas.kelompok_id=in.(${ids.join(',')})${bulan?'&bulan_target=eq.'+encodeURIComponent(bulan):''}&order=id`);
  },
};

// ============ ABSENSI ============
const sbAbsensi = {
  // anggota(nama_lengkap) via dicatat_oleh — biar admin bisa tau siapa yg terakhir isi absensi ini.
  getByPertemuan: (pertemuanId) =>
    sbFetch(`absensi?pertemuan_id=eq.${pertemuanId}&select=*,santri(nama),anggota(nama_lengkap)&order=santri(nama)`),
  // Ambil absensi untuk BANYAK pertemuan sekaligus dalam sedikit request (bukan satu per satu).
  // Dipecah per 150 id supaya URL tidak kepanjangan, tiap chunk jalan paralel.
  // Hemat egress: cuma kolom yang dipakai rekap (tanpa join nama santri & kolom audit).
  getByPertemuanIds: async (ids) => {
    const uniqueIds = [...new Set(ids)].filter(Boolean);
    if (!uniqueIds.length) return [];
    const CHUNK = 150;
    const chunks = [];
    for (let i = 0; i < uniqueIds.length; i += CHUNK) chunks.push(uniqueIds.slice(i, i + CHUNK));
    const results = await Promise.all(chunks.map(c =>
      sbFetch(`absensi?pertemuan_id=in.(${c.join(',')})&select=pertemuan_id,santri_id,status&order=pertemuan_id,santri_id`)
    ));
    return results.flat();
  },
  upsertBulk: (rows) => sbFetch('absensi?on_conflict=pertemuan_id,santri_id', {
    method: 'POST',
    headers: {'Prefer': 'resolution=merge-duplicates,return=minimal'},
    body: JSON.stringify(rows)
  }),
};

// ============ PROGRESS ============
// `&order=id` WAJIB ada: tabel progress gampang lewat 1000 baris (2.481 baris utk
// 1 bulan × 31 kelompok), dan tanpa ORDER BY paginasi Range jadi tidak stabil —
// baris bisa dobel & sebagian hilang (penyebab "Progress Materi" suatu desa tampil
// 0%/kosong padahal datanya ada). `id` = PK, unik & tidak pernah berubah.
const sbProgress = {
  getByKelompok: (kelompokId, ta, bulan) =>
    sbFetch(`progress?kelompok_id=eq.${kelompokId}${ta?'&tahun_ajaran=eq.'+encodeURIComponent(ta):''}${bulan?'&bulan=eq.'+encodeURIComponent(bulan):''}&select=*&order=id`),
  // Ambil progress untuk BANYAK kelompok sekaligus dalam satu request.
  // bulan opsional — scope ke 1 bulan saja (jauh lebih hemat drpd tarik satu tahun
  // ajaran penuh tiap buka halaman rekap).
  getByKelompokIds: (kelompokIds, ta, bulan) => {
    const ids = [...new Set(kelompokIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`progress?kelompok_id=in.(${ids.join(',')})${ta?'&tahun_ajaran=eq.'+encodeURIComponent(ta):''}${bulan?'&bulan=eq.'+encodeURIComponent(bulan):''}&select=*&order=id`);
  },
  toggle: async (kelompokId, materiId, bulan, userId, ta) => {
    const existing = await sbFetch(
      `progress?kelompok_id=eq.${kelompokId}&materi_id=eq.${encodeURIComponent(materiId)}&bulan=eq.${bulan}${ta?'&tahun_ajaran=eq.'+encodeURIComponent(ta):''}`
    );
    if (existing && existing.length > 0) {
      await sbFetch(`progress?id=eq.${existing[0].id}`, { method: 'DELETE' });
      return 'unchecked';
    } else {
      await sbFetch('progress', {
        method: 'POST',
        headers: {'Prefer':'resolution=ignore-duplicates'},
        body: JSON.stringify({ kelompok_id: kelompokId, materi_id: materiId, bulan, user_id: userId, tahun_ajaran: ta || null })
      });
      return 'checked';
    }
  },
  toggle_add: async (kelompokId, materiId, bulan, userId, ta) => {
    try {
      await sbFetch('progress', {
        method: 'POST',
        headers: {'Prefer':'resolution=ignore-duplicates'},
        body: JSON.stringify({ kelompok_id: kelompokId, materi_id: materiId, bulan, user_id: userId, tahun_ajaran: ta || null })
      });
    } catch(e) {}
  },
  getAll: () => sbFetch('progress?select=*&order=id'),
};

// ============ MUSYAWARAH ============
const sbMusyawarah = {
  getAll: () => sbFetch('musyawarah?select=*,anggota(nama_lengkap)&order=tanggal.desc&limit=200'),
  getByLevel: (level) => sbFetch(`musyawarah?level=eq.${level}&select=*,anggota(nama_lengkap)&order=tanggal.desc`),
  getByKelompok: (kid) => sbFetch(`musyawarah?kelompok_id=eq.${kid}&select=*,anggota(nama_lengkap)&order=tanggal.desc`),
  getByDesa: (desa) => sbFetch(`musyawarah?desa_id=eq.${encodeURIComponent(desa)}&select=*,anggota(nama_lengkap)&order=tanggal.desc`),
  insert: (data) => sbFetch('musyawarah', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  update: (id, data) => sbFetch(`musyawarah?id=eq.${id}`, { method:'PATCH', body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`musyawarah?id=eq.${id}`, { method:'DELETE' }),
};

// ============ MUSYAWARAH PESERTA ============
// Kolom `jabatan` = dapukan peserta. Disimpan di database sebagai "PJP ..." apa adanya,
// tapi dibaca/ditulis lewat pemetaan dapukan (lihat dapukanTampil / dapukanDb di atas)
// supaya yang tampil di aplikasi selalu "Koordinator ...".
const sbMusPeserta = {
  getByKelompok: (kid) =>
    sbFetch(`musyawarah_peserta?kelompok_id=eq.${kid}&aktif=eq.true&order=urutan,nama&select=*`).then(mapJabatanTampil),
  // Ambil pengurus untuk BANYAK kelompok sekaligus (1 request) — dipakai halaman Data BK
  // untuk tombol WhatsApp pengurus BK tiap kelompok. Kolom sengaja dipilih seperlunya
  // (bukan select=*) supaya egress tetap kecil.
  getByKelompokIds: (kelompokIds) => {
    const ids = [...new Set(kelompokIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`musyawarah_peserta?kelompok_id=in.(${ids.join(',')})&aktif=eq.true&order=urutan,nama&select=id,kelompok_id,nama,jabatan,no_hp,wa_link,urutan`).then(mapJabatanTampil);
  },
  getByDesa: (desaId) =>
    sbFetch(`musyawarah_peserta?desa_id=eq.${encodeURIComponent(desaId)}&aktif=eq.true&order=urutan,nama&select=*`).then(mapJabatanTampil),
  getByDaerah: () =>
    sbFetch(`musyawarah_peserta?level_daerah=eq.true&aktif=eq.true&order=urutan,nama&select=*`).then(mapJabatanTampil),
  insert: (data) => sbFetch('musyawarah_peserta', {
    method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(mapJabatanDb(data))
  }).then(mapJabatanTampil),
  update: (id, data) => sbFetch(`musyawarah_peserta?id=eq.${id}`, { method:'PATCH', body:JSON.stringify(mapJabatanDb(data)) }).then(mapJabatanTampil),
  softDelete: (id) => sbFetch(`musyawarah_peserta?id=eq.${id}`, { method:'PATCH', body:JSON.stringify({aktif:false}) }),
};

// ============ MUSYAWARAH ABSENSI ============
const sbMusAbsensi = {
  getByMusyawarah: (musId) =>
    sbFetch(`musyawarah_absensi?musyawarah_id=eq.${musId}&select=*,musyawarah_peserta(nama,jabatan,no_hp,wa_link)&order=created_at`).then(mapAbsensiTampil),
  upsertPeserta: async (rows) => {
    // Supabase mungkin return 409, abaikan
    try {
      return await sbFetch('musyawarah_absensi?on_conflict=musyawarah_id,peserta_id', {
        method:'POST',
        headers:{'Prefer':'resolution=merge-duplicates,return=minimal'},
        body:JSON.stringify(Array.isArray(rows) ? rows.map(mapAbsensiDb) : rows)
      });
    } catch(e) {
      if (e.message && e.message.includes('409')) return null;
      throw e;
    }
  },
  insertTamu: async (data) => {
    try {
      return await sbFetch('musyawarah_absensi', {
        method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(mapAbsensiDb(data))
      }).then(mapAbsensiTampil);
    } catch(e) {
      if (e.message && e.message.includes('409')) {
        // Data mungkin sudah masuk, return dummy
        return [data];
      }
      throw e;
    }
  },
  delete: (id) => sbFetch(`musyawarah_absensi?id=eq.${id}`, { method:'DELETE' }),
  update: (id, data) => sbFetch(`musyawarah_absensi?id=eq.${id}`, { method:'PATCH', body:JSON.stringify(mapAbsensiDb(data)) }),
  deleteByMusyawarah: (musId) => sbFetch(`musyawarah_absensi?musyawarah_id=eq.${musId}`, { method:'DELETE' }),
};

// ============ MUSYAWARAH KONFIGURASI ============
// `dapukan_wajib` disimpan di database sebagai "PJP ..." dan dibaca sebagai "Koordinator ..."
// (pemetaan dapukan — lihat dapukanTampil/dapukanDb di atas) supaya daftar centang di
// Konfigurasi Peserta Musyawarah sama persis dengan dapukan peserta di Data Pengurus.
const sbMusKonfig = {
  get: async (level, kelompokId, desaId) => {
    // Coba spesifik dulu
    let q = `musyawarah_konfigurasi?level_musyawarah=eq.${level}`;
    if (kelompokId) q += `&kelompok_id=eq.${kelompokId}`;
    else q += '&kelompok_id=is.null';
    if (desaId) q += `&desa_id=eq.${encodeURIComponent(desaId)}`;
    else q += '&desa_id=is.null';
    let res = await sbFetch(q + '&select=*&limit=1');
    if (res && res.length) return mapKonfigTampil(res);
    // Fallback: cari global (null/null)
    if (kelompokId || desaId) {
      const q2 = `musyawarah_konfigurasi?level_musyawarah=eq.${level}&kelompok_id=is.null&desa_id=is.null&select=*&limit=1`;
      res = await sbFetch(q2);
      if (res && res.length) return mapKonfigTampil(res);
    }
    return [];
  },
  upsert: async (data) => {
    // dapukan_wajib dari layar masih versi tampilan ("Koordinator ...") → simpan sbg "PJP ..."
    const dapukanWajibDb = Array.isArray(data.dapukan_wajib) ? data.dapukan_wajib.map(dapukanDb) : data.dapukan_wajib;
    // Manual upsert karena unique constraint dengan NULL gagal di PostgreSQL
    let q = `musyawarah_konfigurasi?level_musyawarah=eq.${data.level_musyawarah}`;
    if (data.kelompok_id) q += `&kelompok_id=eq.${data.kelompok_id}`;
    else q += '&kelompok_id=is.null';
    if (data.desa_id) q += `&desa_id=eq.${encodeURIComponent(data.desa_id)}`;
    else q += '&desa_id=is.null';
    const existing = await sbFetch(q + '&select=id,dapukan_wajib,peserta_dikecualikan&limit=1');
    if (existing && existing.length) {
      // Update — cuma timpa field yg BENERAN dikirim di `data` (biarin field lain apa
      // adanya), biar manggil upsert() cuma buat ubah peserta_dikecualikan (mis. tombol
      // "Keluarkan Peserta") gak sampe ngosongin dapukan_wajib yg udah diatur, ATAU
      // sebaliknya (Konfigurasi Peserta biasa cuma ngirim dapukan_wajib doang, gak sampe
      // ngosongin peserta_dikecualikan yg udah ada).
      const body = { dibuat_oleh: data.dibuat_oleh, updated_at: data.updated_at };
      // existing[0].dapukan_wajib = nilai mentah dari database (sudah "PJP ..."), jangan dipetakan lagi
      body.dapukan_wajib = dapukanWajibDb !== undefined ? dapukanWajibDb : existing[0].dapukan_wajib;
      body.peserta_dikecualikan = data.peserta_dikecualikan !== undefined ? data.peserta_dikecualikan : existing[0].peserta_dikecualikan;
      return await sbFetch(`musyawarah_konfigurasi?id=eq.${existing[0].id}`, {
        method: 'PATCH',
        headers: {'Prefer':'return=representation'},
        body: JSON.stringify(body),
      });
    } else {
      // Insert
      return await sbFetch('musyawarah_konfigurasi', {
        method: 'POST',
        headers: {'Prefer':'return=representation'},
        body: JSON.stringify({ ...data, dapukan_wajib: dapukanWajibDb }),
      });
    }
  },
};

// ============ PENILAIAN ============
const sbPenilaian = {
  getByKelas: (kelasId, bulan, ta) =>
    sbFetch(`penilaian?kelas_id=eq.${kelasId}&bulan=eq.${encodeURIComponent(bulan)}&tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*&order=id`),
  getByKelompok: (klpId, bulan, ta) =>
    sbFetch(`penilaian?kelompok_id=eq.${klpId}&bulan=eq.${encodeURIComponent(bulan)}&tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*&order=id`),
  upsert: (data) =>
    sbFetch('penilaian', { method:'POST', headers:{'Prefer':'return=representation,resolution=merge-duplicates'}, body:JSON.stringify(data) }),
};

// ============ SARPRAS ============
const sbSarpras = {
  getByKelompok: (klpId) => sbFetch(`sarpras?kelompok_id=eq.${klpId}&select=*&order=created_at`),
  getAll: () => sbFetch('sarpras?select=*&order=kelompok_id,created_at&limit=5000'),
  insert: async (data) => {
    try { return await sbFetch('sarpras', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`sarpras?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`sarpras?id=eq.${id}`, { method:'DELETE' }),
};

// ============ MT/MS ============
const sbMtMs = {
  getByKelompok: (klpId) => sbFetch(`mt_ms?kelompok_id=eq.${klpId}&select=*&order=nama_lengkap`),
  getAll: () => sbFetch('mt_ms?select=*&order=nama_lengkap&limit=5000'),
  insert: async (data) => {
    try { return await sbFetch('mt_ms', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`mt_ms?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`mt_ms?id=eq.${id}`, { method:'DELETE' }),
};

// ============ DATA GURU SEKOLAH ============
const sbGuruSekolah = {
  getByKelompok: (klpId) => sbFetch(`guru_sekolah?kelompok_id=eq.${klpId}&select=*&order=nama_lengkap`),
  getAll: () => sbFetch('guru_sekolah?select=*&order=nama_lengkap&limit=5000'),
  insert: async (data) => {
    try { return await sbFetch('guru_sekolah', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`guru_sekolah?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`guru_sekolah?id=eq.${id}`, { method:'DELETE' }),
};

// ============ PROGRAM KERJA ============
const sbProker = {
  getAll: (tahun) => sbFetch(`program_kerja?tahun=eq.${tahun}&select=*&order=bidang,bulan_mulai`),
  insert: async (data) => {
    try { return await sbFetch('program_kerja', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`program_kerja?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`program_kerja?id=eq.${id}`, { method:'DELETE' }),
};

const sbLaporan = {
  getByProgram: (prokerId) => sbFetch(`laporan_kegiatan?program_kerja_id=eq.${prokerId}&select=*&order=tanggal_kegiatan.desc`),
  getAll: (tahun) => sbFetch(`laporan_kegiatan?select=*,program_kerja!inner(tahun)&program_kerja.tahun=eq.${tahun}&order=tanggal_kegiatan.desc`),
  insert: async (data) => {
    try { return await sbFetch('laporan_kegiatan', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`laporan_kegiatan?id=eq.${id}`, { method:'PATCH', body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`laporan_kegiatan?id=eq.${id}`, { method:'DELETE' }),
};

const sbSumberDana = {
  getAll: (tahun) => sbFetch(`sumber_dana?tahun=eq.${tahun}&select=*&order=created_at`),
  insert: async (data) => {
    try { return await sbFetch('sumber_dana', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`sumber_dana?id=eq.${id}`, { method:'PATCH', body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`sumber_dana?id=eq.${id}`, { method:'DELETE' }),
};

const sbProkerEvaluasi = {
  getByTahun: (tahun) => sbFetch(`proker_evaluasi?tahun=eq.${tahun}&select=*`),
  upsert: async (data) => {
    // Manual upsert (unique bidang+tahun) — sama pola kayak musKonfig, cari dulu baris
    // existing-nya, PATCH kalau ada, POST kalau belum ada.
    const existing = await sbFetch(`proker_evaluasi?bidang=eq.${encodeURIComponent(data.bidang)}&tahun=eq.${data.tahun}&select=id`);
    if (existing?.length) {
      return await sbFetch(`proker_evaluasi?id=eq.${existing[0].id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify({ catatan: data.catatan, updated_by: data.updated_by, updated_at: new Date().toISOString() }) });
    }
    return await sbFetch('proker_evaluasi', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) });
  },
};

// ============ SETTINGS ============
const sbSettings = {
  get: async (key) => {
    const d = await sbFetch(`settings?key=eq.${key}&select=value`);
    return d && d.length ? d[0].value : '';
  },
  set: (key, value) => sbFetch('settings', {
    method: 'POST',
    headers: {'Prefer': 'resolution=merge-duplicates'},
    body: JSON.stringify({ key, value })
  }),
};

// ============ FORM SUBMISSIONS (link publik tanpa login) ============
const sbFormSubmissions = {
  insert: (data) => sbFetch('form_submissions', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  getPending: (jenis, kelompokId) =>
    sbFetch(`form_submissions?jenis=eq.${jenis}&kelompok_id=eq.${kelompokId}&status=eq.pending&select=*&order=created_at.asc`),
  // Versi umum — bisa scoped ke kelompok, desa, atau daerah
  getPendingScoped: (jenis, scopeType, scopeRef) => {
    let filter = `jenis=eq.${jenis}&status=eq.pending`;
    if (scopeType === 'kelompok') filter += `&kelompok_id=eq.${scopeRef}`;
    else if (scopeType === 'desa') filter += `&desa_id=eq.${scopeRef}`;
    else filter += `&level_daerah=eq.true`;
    return sbFetch(`form_submissions?${filter}&select=*&order=created_at.asc`);
  },
  updateStatus: (id, data) => sbFetch(`form_submissions?id=eq.${id}`, { method:'PATCH', body:JSON.stringify(data) }),
};

// ============ LIVE CHAT ============
const sbChat = {
  getRecent: (limit=100) => sbFetch(`chat_messages?select=${KOLOM_CHAT}&order=created_at.desc&limit=${limit}`),
  getSince: (sinceIso) => sbFetch(`chat_messages?created_at=gt.${encodeURIComponent(sinceIso)}&select=${KOLOM_CHAT}&order=created_at.asc`),
  // Query ringan — cuma ambil waktu pesan terakhir, dipakai untuk badge notifikasi (bukan isi pesan)
  getLatestTimestamp: () => sbFetch(`chat_messages?select=created_at&order=created_at.desc&limit=1`),
  // Query ringan — cuma id+user_id (bukan isi pesan) sejak waktu tertentu, buat HITUNG JUMLAH
  // pesan belum dibaca (badge angka), bukan cuma "ada/tidak ada" kayak getLatestTimestamp.
  getIdsSince: (sinceIso, limit=100) => sbFetch(`chat_messages?select=id,user_id&created_at=gt.${encodeURIComponent(sinceIso)}&order=created_at.desc&limit=${limit}`),
  insert: (data) => sbFetch('chat_messages', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
};

// ============ RAPORT CABERAWIT ============
const sbMateriRaport = {
  getByJenjangSemester: (jenjang, semester) =>
    sbFetch(`materi_raport?jenjang=eq.${encodeURIComponent(jenjang)}&semester=eq.${semester}&select=*&order=urutan`),
  // Ambil materi untuk BANYAK jenjang sekaligus (dipakai rekap lintas kelas/kelompok)
  getByJenjangListSemester: (jenjangList, semester) => {
    const list = [...new Set(jenjangList)].filter(Boolean);
    if (!list.length) return Promise.resolve([]);
    const inList = list.map(j => `"${j}"`).join(',');
    return sbFetch(`materi_raport?jenjang=in.(${inList})&semester=eq.${semester}&select=*&order=urutan`);
  },
};
const sbRaportNilai = {
  getBySantri: (santriId, semester, ta) =>
    sbFetch(`raport_nilai?santri_id=eq.${santriId}&semester=eq.${semester}&tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*&order=id`),
  // Ambil nilai untuk BANYAK santri sekaligus (dipakai rekap kelompok/desa/daerah)
  // `order=id` wajib — 1.400+ santri × puluhan materi gampang lewat 1000 baris,
  // tanpa ORDER BY paginasi Range bisa dobel/hilang.
  getBySantriIds: (santriIds, semester, ta) => {
    const ids = [...new Set(santriIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`raport_nilai?santri_id=in.(${ids.join(',')})&semester=eq.${semester}&tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*&order=id`);
  },
  upsertBulk: (rows) => sbFetch('raport_nilai?on_conflict=santri_id,materi_raport_id,semester,tahun_ajaran', {
    method: 'POST',
    headers: {'Prefer': 'resolution=merge-duplicates,return=minimal'},
    body: JSON.stringify(rows)
  }),
};
const sbRaportCatatan = {
  get: (santriId, semester, ta) =>
    sbFetch(`raport_catatan?santri_id=eq.${santriId}&semester=eq.${semester}&tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*`),
  upsert: (data) => sbFetch('raport_catatan?on_conflict=santri_id,semester,tahun_ajaran', {
    method: 'POST',
    headers: {'Prefer': 'resolution=merge-duplicates,return=minimal'},
    body: JSON.stringify(data)
  }),
};

// ============ ACTIVITY LOG ============
// ============ NAV LOG (klik menu, dasar laporan User Tidak Aktif) ============
const sbNavLog = {
  insert: (userId) => sbFetch('user_nav_log', { method:'POST', headers:{'Prefer':'return=minimal'}, body: JSON.stringify({ user_id: userId }) }).catch(()=>{}),
  getInRange: (startIso, endIso) =>
    sbFetch(`user_nav_log?created_at=gte.${encodeURIComponent(startIso)}&created_at=lt.${encodeURIComponent(endIso)}&select=user_id&order=id`),
};

// ============ DATA JAMAAH ============
// ============ PENEROBOSAN PUSAT ============
const sbPenerobosan = {
  getByKelompokBulan: (klpId, bulan, tahun) =>
    sbFetch(`penerobosan_laporan?kelompok_id=eq.${klpId}&bulan=eq.${bulan}&tahun=eq.${tahun}&select=*&order=id`),
  getByKelompokIds: (ids, bulan, tahun) => {
    const list = [...new Set(ids)].filter(Boolean);
    if (!list.length) return Promise.resolve([]);
    return sbFetch(`penerobosan_laporan?kelompok_id=in.(${list.join(',')})&bulan=eq.${bulan}&tahun=eq.${tahun}&select=*&order=id`);
  },
  upsert: (data) => sbFetch('penerobosan_laporan?on_conflict=kelompok_id,bulan,tahun', {
    method: 'POST', headers: {'Prefer':'return=representation,resolution=merge-duplicates'}, body: JSON.stringify(data),
  }),
};

// ============ PENEROBOSAN PUSAT - DESA ============
const sbPenerobosanDesa = {
  getByDesaBulan: (desaId, bulan, tahun) =>
    sbFetch(`penerobosan_desa_laporan?desa_id=eq.${encodeURIComponent(desaId)}&bulan=eq.${bulan}&tahun=eq.${tahun}&select=*`),
  upsert: (data) => sbFetch('penerobosan_desa_laporan?on_conflict=desa_id,bulan,tahun', {
    method: 'POST', headers: {'Prefer':'return=representation,resolution=merge-duplicates'}, body: JSON.stringify(data),
  }),
};

// ============ ABSENSI PENGAJIAN (Pengajian Kelompok & Sub Kelompok) ============
const sbSubPengajian = {
  getByKelompok: (klpId) => sbFetch(`sub_pengajian?kelompok_id=eq.${klpId}&select=*&order=nama`),
  insert: (data) => sbFetch('sub_pengajian', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  update: (id, data) => sbFetch(`sub_pengajian?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`sub_pengajian?id=eq.${id}`, { method:'DELETE' }),
};
const sbPengajianPertemuan = {
  getByKelompok: (klpId, jenis, subId, bulan, tahun) => {
    let url = `pengajian_pertemuan?kelompok_id=eq.${klpId}&jenis=eq.${jenis}`;
    url += jenis === 'sub' ? `&sub_pengajian_id=eq.${subId}` : '';
    url += bulan ? `&bulan=eq.${bulan}` : '';
    url += tahun ? `&tahun=eq.${tahun}` : '';
    return sbFetch(url + '&select=*&order=tanggal.desc');
  },
  insert: (data) => sbFetch('pengajian_pertemuan', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  update: (id, data) => sbFetch(`pengajian_pertemuan?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`pengajian_pertemuan?id=eq.${id}`, { method:'DELETE' }),
};
const sbPengajianAbsensi = {
  getByPertemuan: (pid) => sbFetch(`pengajian_absensi?pertemuan_id=eq.${pid}&select=*`),
  upsertBulk: (rows) => sbFetch('pengajian_absensi?on_conflict=pertemuan_id,jamaah_id', {
    method:'POST', headers:{'Prefer':'return=representation,resolution=merge-duplicates'}, body:JSON.stringify(rows),
  }),
};
const sbPengajianOverride = {
  getByScope: (klpId, jenis, subId) => {
    let url = `pengajian_peserta_override?kelompok_id=eq.${klpId}&jenis=eq.${jenis}`;
    url += jenis === 'sub' ? `&sub_pengajian_id=eq.${subId}` : '&sub_pengajian_id=is.null';
    return sbFetch(url + '&select=*');
  },
  insert: (data) => sbFetch('pengajian_peserta_override', { method:'POST', headers:{'Prefer':'return=representation'}, body:JSON.stringify(data) }),
  delete: (id) => sbFetch(`pengajian_peserta_override?id=eq.${id}`, { method:'DELETE' }),
};

const sbJamaah = {
  getByKelompok: (kid) => sbFetch(`jamaah?kelompok_id=eq.${kid}&aktif=eq.true&select=${KOLOM_JAMAAH}&order=nama,id`),
  // `kolom` opsional: kalau pemanggil cuma butuh SATU kolom (mis. Dashboard yang hanya
  // menghitung JUMLAH jamaah per kelompok), kirim 'kelompok_id'. Payload turun dari
  // ±180 byte/baris jadi ±30 byte/baris (±83% hemat), hasil hitungan tetap sama.
  getByKelompokIds: (ids, kolom) => {
    const list = [...new Set(ids)].filter(Boolean);
    if (!list.length) return Promise.resolve([]);
    const select = kolom || KOLOM_JAMAAH;
    const order = kolom ? select : 'nama,id';
    return sbFetch(`jamaah?kelompok_id=in.(${list.join(',')})&aktif=eq.true&select=${select}&order=${order}`);
  },
  // Jumlah jamaah 1 kelompok sebagai ANGKA (±300 byte, header saja) — bukan seluruh baris.
  // Return null kalau tidak bisa dipastikan (lihat sbCount).
  countByKelompok: (kid) => sbCount(`jamaah?kelompok_id=eq.${kid}&aktif=eq.true&select=id`),
  insert: async (data) => {
    try { return await sbFetch('jamaah', { method:'POST', headers:{'Prefer':'return=representation'}, body: JSON.stringify(data) }); }
    catch(e) { if (e.message?.includes('409')) return [data]; throw e; }
  },
  update: (id, data) => sbFetch(`jamaah?id=eq.${id}`, { method:'PATCH', headers:{'Prefer':'return=representation'}, body: JSON.stringify(data) }),
  softDelete: (id) => sbFetch(`jamaah?id=eq.${id}`, { method:'PATCH', body: JSON.stringify({ aktif: false }) }),
};

// ============ TAUTAN KELUARGA JAMAAH ============
const sbJamaahKeluarga = {
  getByJamaah: (jamaahId) => sbFetch(`jamaah_keluarga?jamaah_id=eq.${jamaahId}&select=*`),
  getBySantriIds: (santriIds) => {
    const ids = [...new Set(santriIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`jamaah_keluarga?santri_id=in.(${ids.join(',')})&select=*&order=id`);
  },
  getByJamaahIds: (jamaahIds) => {
    const ids = [...new Set(jamaahIds)].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    return sbFetch(`jamaah_keluarga?jamaah_id=in.(${ids.join(',')})&select=*&order=id`);
  },
  insertBulk: async (rows) => {
    if (!rows.length) return null;
    // Simpan satu-satu (bukan 1 request gabungan) — kalau ada 1 baris bermasalah,
    // baris lain tetap berhasil tersimpan, tidak ikut gagal semua.
    for (const row of rows) {
      try {
        await sbFetch('jamaah_keluarga', { method:'POST', headers:{'Prefer':'return=minimal,resolution=ignore-duplicates'}, body: JSON.stringify(row) });
      } catch(e) { console.error('Gagal tautkan 1 anak:', row, e); }
    }
    return null;
  },
  deleteByIds: (ids) => {
    if (!ids.length) return Promise.resolve(null);
    return sbFetch(`jamaah_keluarga?id=in.(${ids.join(',')})`, { method:'DELETE' });
  },
};

const sbSimpatisan = {
  getByKelompok: (kelompokId) => sbFetch(`simpatisan?kelompok_id=eq.${kelompokId}&select=*&order=nama.asc`),
  insert: (data) => sbFetch('simpatisan', {
    method: 'POST',
    headers: {'Prefer':'return=representation'},
    body: JSON.stringify(data),
  }),
  update: (id, data) => sbFetch(`simpatisan?id=eq.${id}`, {
    method: 'PATCH',
    headers: {'Prefer':'return=representation'},
    body: JSON.stringify(data),
  }),
  delete: (id) => sbFetch(`simpatisan?id=eq.${id}`, { method: 'DELETE' }),
};

const sbKonfirmasiPendataan = {
  getByTahunAjaran: (ta) => sbFetch(`konfirmasi_pendataan?tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*`),
  getByKelompok: (kelompokId, ta) => sbFetch(`konfirmasi_pendataan?kelompok_id=eq.${kelompokId}&tahun_ajaran=eq.${encodeURIComponent(ta)}&select=*`),
  confirm: (kelompokId, ta, userId, jumlahJamaah, jumlahGenerus) => sbFetch(`konfirmasi_pendataan?on_conflict=kelompok_id,tahun_ajaran`, {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({
      kelompok_id: kelompokId, tahun_ajaran: ta, confirmed_by: userId, confirmed_at: new Date().toISOString(),
      jumlah_jamaah: jumlahJamaah, jumlah_generus: jumlahGenerus,
    }),
  }),
};

// ============ CATATAN BK (penyebab, solusi berjenjang, PIC) ============
// Satu baris per (santri, bulan, tahun_ajaran) — lihat db/catatan-bk.sql.
// Penyebab + solusi kelompok diisi level kelompok; desa & daerah menambah solusi
// mereka sendiri di baris yang sama (upsert ke constraint unik yang sama).
const sbCatatanBK = {
  // Satu request per periode untuk SEMUA kelompok dalam cakupan user (bukan per
  // baris generus). kelompok_id bertipe text ('K01'), jadi harus dikutip.
  getByPeriode: (bulan, ta, kelompokIds) => {
    const ids = [...new Set(Array.isArray(kelompokIds) ? kelompokIds : [kelompokIds])].filter(Boolean);
    if (!ids.length) return Promise.resolve([]);
    const inList = ids.map(id => `"${id}"`).join(',');
    return sbFetch(`catatan_bk?bulan=eq.${encodeURIComponent(bulan)}&tahun_ajaran=eq.${encodeURIComponent(ta)}&kelompok_id=in.(${inList})&select=*&order=kelompok_id,nama_generus`);
  },
  // Sekaligus dipakai untuk baris baru & pembaruan (merge-duplicates hanya
  // menimpa kolom yang dikirim, kolom lain tetap).
  upsert: (data) => sbFetch('catatan_bk?on_conflict=santri_id,bulan,tahun_ajaran', {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(data),
  }),
  delete: (id) => sbFetch(`catatan_bk?id=eq.${id}`, { method: 'DELETE' }),
};

// Materi FGD - BK: referensi hasil Rapat Kerja Bidang BK (masalah/solusi/program kerja),
// isinya statis (tidak diedit lewat app) jadi di-cache localStorage 6 jam spt materi kurikulum.
const sbFgdBk = {
  getAll: async () => {
    const cached = lsCacheGet('fgd_bk');
    if (cached) return cached;
    const data = await sbFetch('fgd_bk?select=*&order=urutan');
    lsCacheSet('fgd_bk', data);
    return data;
  },
};

const sbActivityLog = {
  insert: (data) => sbFetch('activity_log', { method:'POST', headers:{'Prefer':'return=minimal'}, body:JSON.stringify(data) }).catch(e => console.error('Gagal simpan activity_log:', e)),
  getAll: (limit=300) => sbFetch(`activity_log?select=*&order=created_at.desc&limit=${limit}`),
  getByUser: (userId, limit=300) => sbFetch(`activity_log?user_id=eq.${userId}&select=*&order=created_at.desc&limit=${limit}`),
  deleteRange: (fromIso, toIso) => sbFetch(`activity_log?created_at=gte.${fromIso}&created_at=lte.${toIso}`, { method:'DELETE' }),
  deleteAll: () => sbFetch(`activity_log?id=not.is.null`, { method:'DELETE' }),
  getLoginsInRange: (startIso, endIso) =>
    sbFetch(`activity_log?action=eq.login&created_at=gte.${encodeURIComponent(startIso)}&created_at=lt.${encodeURIComponent(endIso)}&select=user_id,created_at`),
};

// Export semua
window.SB = {
  login: sbLogin,
  cekPassword: sbCekPassword,
  anggota: sbUsers,
  kelompok: sbKelompok,
  desa: sbDesa,
  materi: sbMateri,
  kelas: sbKelas,
  santri: sbSantri,
  // true/false: apakah kolom `santri.kelas_sekolah` sudah ada di database
  cekKelasSekolah,
  // Cek sinkron (tanpa nunggu network) — dipakai form supaya bisa digambar langsung.
  kelasSekolahSiap: () => _kelasSekolahAda !== false,
  // Pemetaan istilah dapukan (DB "PJP ..." ⇄ tampilan "Koordinator ...") — dipakai app.js
  // untuk data yang diambil lewat sbFetch langsung (bukan lewat helper di file ini).
  dapukanTampil,
  dapukanDb,
  pertemuan: sbPertemuan,
  jurnal: sbJurnal,
  absensi: sbAbsensi,
  progress: sbProgress,
  settings: sbSettings,
  musyawarah: sbMusyawarah,
  musPeserta: sbMusPeserta,
  musAbsensi: sbMusAbsensi,
  musKonfig: sbMusKonfig,
  proker: sbProker,
  laporan: sbLaporan,
  sumberDana: sbSumberDana,
  prokerEvaluasi: sbProkerEvaluasi,
  mtMs: sbMtMs,
  guruSekolah: sbGuruSekolah,
  sarpras: sbSarpras,
  penilaian: sbPenilaian,
  activityLog: sbActivityLog,
  materiRaport: sbMateriRaport,
  raportNilai: sbRaportNilai,
  raportCatatan: sbRaportCatatan,
  chat: sbChat,
  navLog: sbNavLog,
  jamaah: sbJamaah,
  jamaahKeluarga: sbJamaahKeluarga,
  simpatisan: sbSimpatisan,
  subPengajian: sbSubPengajian,
  pengajianPertemuan: sbPengajianPertemuan,
  pengajianAbsensi: sbPengajianAbsensi,
  pengajianOverride: sbPengajianOverride,
  penerobosan: sbPenerobosan,
  penerobosanDesa: sbPenerobosanDesa,
  formSubmissions: sbFormSubmissions,
  konfirmasiPendataan: sbKonfirmasiPendataan,
  catatanBK: sbCatatanBK,
  fgdBk: sbFgdBk,
  clearLocalCache: lsCacheClear,
};
