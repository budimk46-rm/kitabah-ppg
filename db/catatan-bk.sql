-- ############################################################################
-- CATATAN BK — penjelasan & tindak lanjut generus yang masuk Data BK
--
-- Latar belakang: Data BK menampilkan generus dengan kehadiran di bawah 50%
-- (atau kelasnya belum punya pertemuan). Angka itu tidak menjelaskan APA
-- penyebabnya. Tabel ini menyimpan catatan per generus per bulan:
--
--   penyebab            -> diisi user level kelompok (BK kelompok / PJP)
--   solusi_kelompok/PIC -> diisi user level kelompok
--   solusi_desa/PIC     -> diisi user level desa kalau kelompok belum dapat solusi
--   solusi_daerah/PIC   -> diisi user level daerah kalau desa juga belum dapat
--   hasil               -> 'selesai' / 'belum_teratasi' (penutup, oleh desa/daerah)
--
-- STATUS TIDAK DISIMPAN sebagai kolom: selalu diturunkan dari isi kolom
-- (lihat statusCatatanBK() di app.js) supaya tidak bisa melenceng.
--
-- Satu baris per (santri, bulan, tahun_ajaran) — constraint unik di bawah yang
-- dipakai aplikasi untuk upsert (`on_conflict=santri_id,bulan,tahun_ajaran`).
--
-- Aman dijalankan berulang (idempotent). Jalankan di Supabase SQL Editor
-- project LAMA dan project BARU setelah migrasi.
-- ############################################################################

create table if not exists public.catatan_bk (
  id                uuid primary key default gen_random_uuid(),
  santri_id         uuid not null references public.santri(id) on delete cascade,
  -- Snapshot: rekap bulan lalu tetap terbaca walau nama/kelompok generus berubah.
  nama_generus      text not null,
  kelompok_id       text,          -- id kelompok bertipe text ('K01', 'K02', ...)
  desa_id           text,          -- id desa bertipe text ('D1', 'D2', ...)
  bulan             text not null, -- 'Juli' ... 'Juni'
  tahun_ajaran      text not null, -- '2025/2026'

  -- Level KELOMPOK
  kategori_penyebab text,          -- opsional, saran dari Materi FGD - BK
  penyebab          text,
  solusi_kelompok   text,
  pic_kelompok      text,
  minta_desa        boolean not null default false,
  minta_desa_at     timestamptz,

  -- Level DESA
  solusi_desa       text,
  pic_desa          text,
  minta_daerah      boolean not null default false,
  minta_daerah_at   timestamptz,

  -- Level DAERAH
  solusi_daerah     text,
  pic_daerah        text,

  -- Penutup (desa/daerah/admin)
  hasil             text,          -- 'selesai' | 'belum_teratasi' | null
  hasil_catatan     text,

  -- Jejak pengisian (pakai identitas ASLI, bukan role pinjaman akses lintas)
  diisi_oleh        uuid,
  diisi_nama        text,
  diisi_at          timestamptz not null default now(),
  diubah_oleh       uuid,
  diubah_nama       text,
  diubah_at         timestamptz,

  constraint catatan_bk_unik unique (santri_id, bulan, tahun_ajaran)
);

-- Query utama aplikasi: satu periode + sekumpulan kelompok (cakupan user).
create index if not exists catatan_bk_periode_klp_idx
  on public.catatan_bk (bulan, tahun_ajaran, kelompok_id);
create index if not exists catatan_bk_periode_desa_idx
  on public.catatan_bk (bulan, tahun_ajaran, desa_id);

-- Hak akses: aplikasi menulis langsung dari browser dengan anon key (login
-- custom di tabel anggota, BUKAN Supabase Auth), sama seperti tabel lain.
-- Pembatasan per-peran dilakukan di aplikasi + direkam di diisi_oleh/diubah_oleh.
grant select, insert, update, delete on table public.catatan_bk to anon, authenticated;
grant all on table public.catatan_bk to service_role;

-- Cek hasil pemasangan (harus 0, tanpa error):
--   select count(*) from public.catatan_bk;
--
-- Cek isi rekap satu bulan:
--   select kelompok_id, nama_generus, penyebab, solusi_kelompok, solusi_desa,
--          solusi_daerah, hasil
--   from public.catatan_bk
--   where bulan = 'Desember' and tahun_ajaran = '2025/2026'
--   order by kelompok_id, nama_generus;
