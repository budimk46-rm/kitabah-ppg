# AGENTS.md — Aturan kerja repo Kitabah PPG SIDUTA

Aplikasi PWA statis yang **dideploy lewat GitHub Pages dari branch `main`**
(`https://budimk46-rm.github.io/kitabah-ppg/`). Tidak ada CI build: `app.min.js`
harus ikut di-commit, dan **push ke `main` = deploy**.

## Aturan wajib setiap ada permintaan perubahan dari user

1. Edit sumbernya di `app.js` / `supabase.js` / `index.html`. **Jangan** mengedit
   `app.min.js` manual — hasil build, bukan sumber.
2. `npm run validate` → harus `app.js OK` & `supabase.js OK`.
3. `npm run build` → regenerate `app.min.js` (+ `.map`) dan `supabase.min.js`.
4. Bump versi supaya perangkat user tidak memakai bundle lama:
   - `index.html`: `app.min.js?v=YYYYMMDDx` (naikkan huruf terakhir)
   - `sw.js`: `const CACHE_NAME = 'ppg-siduta-cache-vNN';` (NN + 1)
5. Uji dulu sebelum push: jalankan smoke test / skrip uji (boleh dengan stub
   `document`/`SB`/`App`). **Hapus file `_tmp_*`** setelah selesai.
6. `git add` **hanya file yang relevan** — jangan menyapu `deploy/`, dokumen
   review, `scripts/*.cjs` baru, `ui-preview.html`, atau `_tmp_*`.
7. Commit dengan gaya repo: `feat(scope): …`, `fix(scope): …`, `chore(scope): …`.
8. `git push origin main` — **langsung, tanpa menunggu instruksi tambahan**
   (permintaan eksplisit user: agent yang commit & push setiap ada perubahan).
9. Verifikasi hasil deploy (±1 menit setelah push), pakai query acak `?t=<guid>`
   agar tidak kena cache CDN:
   - `…/index.html` → berisi `app.min.js?v=<versi baru>`
   - `…/app.min.js` → memuat marker fitur yang baru ditambah
   - `…/sw.js` → `CACHE_NAME` baru
10. Laporkan ke user: apa yang berubah, hasil build, dan ingatkan **reload
    aplikasi (kadang perlu 2x)** karena service worker cache-first.

## Catatan teknis

- Satu router `navigate()` untuk semua role; halaman Data BK ada di
  `renderDataBK()` (app.js, sekitar baris 7000-an).
- Service worker: `index.html` network-first; `app.min.js` & app shell
  cache-first (stale-while-revalidate). Karena itu bump versi itu wajib.
- `git push` di PowerShell bisa exit code 1 walau **sukses** (git menulis
  progres ke stderr). Cek baris `xxxxxxx..yyyyyyy  main -> main`.
- Perubahan lama yang **bukan** bagian task dan jangan di-commit tanpa diminta:
  `.gitignore` (modified), `deploy/`, `REKOMENDASI_UIUX_2026.md`, `REVIEW_*.md`,
  `Buka Preview UI.bat`, `ui-preview.html`, `scripts/*.cjs` baru, `.gitattributes`.

## Perintah cepat (alur rilis)

```powershell
npm run validate
npm run build
git add app.js app.min.js index.html sw.js
git commit -m "feat(scope): ringkasan perubahan"
git push origin main
```

Setelah push, cek live:

```powershell
$u = 'https://budimk46-rm.github.io/kitabah-ppg/index.html?t=' + [guid]::NewGuid().ToString('N')
(Invoke-WebRequest -Uri $u -UseBasicParsing).Content -match 'app\.min\.js\?v=[0-9A-Za-z]+'
```
