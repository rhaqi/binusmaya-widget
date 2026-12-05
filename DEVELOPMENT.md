# Catatan pengembangan — BINUSMaya Widget

Laporan teknis untuk siapa pun (termasuk AI asisten) yang akan meng-update widget ini.
Baca juga `SPEC.md` (desain awal) — dokumen ini mencatat **kondisi sebenarnya** setelah dibangun, termasuk hal yang berbeda dari SPEC.

Versi saat dokumen ditulis: **0.4.1** (Desember 2026). Riwayat: 0.1.0 rilis pertama · 0.3.0 status pengumpulan tugas non-forum · 0.4.0 tombol ukuran ala macOS + animasi ganti ukuran · 0.4.1 tombol "Clear data".

---

## 1. Gambaran singkat

```
lms.binus.ac.id (tab browser)
   │  halaman mengirim request jadwal → extension MEREKAM header+body-nya
   ▼
Extension (Chrome/Edge MV3, service worker)
   │  tiap 30 menit / saat BINUSMaya dibuka: fetch jadwal + cek forum, normalisasi
   │  POST http://127.0.0.1:47821/ingest   (hanya hasil, TANPA token)
   ▼
App Tauri v2 (Windows)
   │  simpan cache.json → kirim event ke WebView
   ▼
Widget (HTML/CSS/JS) di pojok kanan atas desktop
```

Kenapa lewat extension: token login BINUSMaya hanya ada di browser. Extension "menumpang" request asli halaman, jadi tidak perlu login terpisah dan token tidak pernah keluar dari browser.

---

## 2. Peta file

| File | Isi |
|---|---|
| `extension/manifest.json` | Izin: `webRequest`, `storage`, `alarms` + host BINUSMaya & 127.0.0.1 |
| `extension/background.js` | Rekam request, fetch jadwal, cek forum, normalisasi, kirim ke app |
| `extension/popup.html/.js` | Popup diagnosa (bahasa Indonesia): status, tombol Refresh, tabel kelas/tugas, JSON |
| `app/src-tauri/src/lib.rs` | Server lokal, cache, posisi & ukuran tetap jendela, klik tembus, simpan ukuran S/M/L, wallpaper, tray |
| `app/src-tauri/tauri.conf.json` | Jendela (tanpa bingkai, transparan, di belakang app, tanpa taskbar), versi, bundle NSIS |
| `app/src-tauri/capabilities/default.json` | Izin JS → Tauri (core, opener, notification) |
| `app/src/index.html` | Struktur widget |
| `app/src/main.js` | Render, notifikasi deadline, hide tugas, efek kaca dari wallpaper, deteksi wallpaper terang |
| `app/src/styles.css` | Tampilan liquid glass, layout ukuran S/M/L |
| `scripts/release.ps1` | Naikkan versi + build installer + zip extension → `dist/<versi>/` |
| `README.md` | Panduan pasang & pakai untuk pengguna |

---

## 3. API BINUSMaya yang dipakai (hanya baca)

| Untuk | Request |
|---|---|
| Jadwal & tugas per bulan | `POST https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/{Y}-{M}-1` — body & header **disalin dari request asli halaman** |
| Status forum | `GET https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/{classId}/Thread/{threadId}?originMultiClassId=null` — header sama, **tanpa** Content-Type |
| Status tugas non-forum (sejak 0.3.0) | `GET https://apim-bm7-assessment-prod.azure-api.net/func-bm7-assessment-prod/Assessment/ClassId/{classId}/ClassSessionContent/{classSessionContentId}/Opening/Platform/Web` — header sama, **tanpa** Content-Type; `classId` & `classSessionContentId` dari `customParam` |

Header yang disalin (lainnya dibuang): `authorization, academiccareer, institution, roid, roleid, rolename, content-type, accept`.

### Temuan yang berbeda dari SPEC (penting!)

1. **Bulan tanpa data → HTTP 204 dengan body kosong.** Bukan error; dilewati. Error hanya bila *kedua* bulan kosong.
2. **`dueDateUtc` kadang tanpa akhiran `Z`** (mis. `2026-12-15T16:30:00`). Helper `utc()` menambahkan `Z`; tanpa itu jam bergeser 7 jam.
3. **`scheduleType`** yang terlihat: `Assignment, Event, Online, Onsite, Project`. Item `Event` (pengumuman/acara kampus) **dikeluarkan** dari daftar kelas.
4. **URL halaman forum:** `https://lms.binus.ac.id/lms/course/{classId}/session/{classSessionId}/forum/thread/{threadId}` — butuh `classSessionId` dari `customParam` (tidak ada di SPEC).
5. **`firstResponseDate` bertahun `0001`** = belum membalas forum.
6. ~~Tugas non-forum belum ada endpoint status~~ → **terpecahkan di 0.3.0** (endpoint Assessment di atas, ditemukan user lewat DevTools):
   - Web BINUSMaya kadang menambah akhiran `/s.<hash>` di URL; **tanpa akhiran sudah berhasil** (diverifikasi Des 2026). Bila suatu saat gagal (mis. 404), periksa lagi di DevTools — jangan menebak hash-nya.
   - Status dari `totalAttemp` (**typo dari server**, tanpa "t") dan `lastAttempt`: `totalAttemp > 0` atau `lastAttempt != null` → sudah; `totalAttemp == 0` dan `lastAttempt == null` → belum; bentuk lain → `null`.
   - **Jangan** pakai field `status` (bernilai `"Incomplete"` baik sudah maupun belum kumpul) atau `assessmentStatus`.
   - Request gagal → `done` tetap `null` (bukan "belum").
   - Tugas yang terbukti sudah dikumpulkan diingat di `chrome.storage.local.doneAssessments` (**ID assessment saja**, tanpa token; dipangkas ke ID yang masih ada di jadwal) → tidak dicek ulang.

Batas panggilan per refresh: 2 jadwal + maks. **10 detail gabungan** (forum + tugas, deadline terdekat dulu, hanya yang deadline-nya belum lewat), jeda 300 ms (`MAX_DETAIL`, fungsi `checkDetails`). Popup menampilkan kolom asal status per tugas (`dicek: …`, `diingat (sudah)`, `gagal HTTP …`, `tidak dicek`) dan, bila respons tak terbaca, **nama field saja** untuk diagnosa. Refresh: alarm tiap **30 menit** (keputusan user), plus saat BINUSMaya dibuka bila sukses terakhir > 5 menit lalu.

---

## 4. Format data extension → app

`POST /ingest` (JSON, maks. 1 MB):

```json
{
  "status": "ok",              // ok | needsLogin | error
  "fetchedAt": "ISO-8601",
  "classes": [{ "id", "course", "start", "end", "mode", "location", "cancelled" }],
  "tasks":   [{ "id", "title", "course", "kind", "dueUtc", "done", "url" }]
}
```

- `start`/`end` berzona `+07:00`; `dueUtc` berakhiran `Z`.
- `kind`: `forum | project` (semua tugas non-forum dianggap `project`); `mode`: `F2F | Online`; `done`: `true | false | null`.
- Kirim hanya `{ "status": "needsLogin" }` → app **menggabungkan** status ke cache lama (data lama tetap tampil dengan catatan "Open BINUSMaya to refresh").
- App menolak: Origin selain `chrome-extension://` (403), body > 1 MB (413), JSON rusak / tanpa `status` / `ok` tanpa array (400).

---

## 5. App Tauri — detail penting

- **Port:** `127.0.0.1:47821` (konstanta `ADDR` di `lib.rs` dan `APP_URL` di `background.js` — ubah keduanya bersamaan).
- **Penyimpanan** (`%APPDATA%\id.binusmaya.widget\`): `cache.json` (data terakhir, ditulis atomik), `settings.json` (ukuran S/M/L).
- **localStorage WebView:** `hiddenTasks`, `notified` (agar notifikasi tidak dobel).
- **Posisi:** dikunci kanan atas, 16 px dari tepi area kerja; dipasang ulang bila jendela tergeser / skala layar berubah.
- **Ukuran kartu** (`SIZES` di `lib.rs` = `DIM` di `main.js`, **ubah keduanya bersamaan**): S 230×230 (radius 24), M 460×340 (28), L 460×580 (30). Jumlah baris per ukuran: `ROWS` di `main.js`.
- **Jendela berukuran TETAP** `WIN_W×WIN_H` = 480×600 (sejak 0.4.0), transparan; kartu kaca menempel di pojok kanan atasnya. Ganti ukuran S/M/L hanya menganimasikan kartu (CSS). Alasan: setiap resize jendela Windows memunculkan **1 frame kosong / kartu meloncat** (WebView2 menggambar ulang) — terbukti dari rekaman layar user. `WIN_W/WIN_H` harus ≥ ukuran L + overshoot pegas (±3%).
- **Klik tembus** (`watch_cursor` di `lib.rs`): area transparan jendela tetap menangkap klik, jadi posisi mouse dicek tiap 40 ms (`GetCursorPos`); di luar kotak kartu → `set_ignore_cursor_events(true)` (klik jatuh ke desktop). Kotak kartu dilaporkan JS lewat command `set_hit_rect` (saat animasi: gabungan ukuran lama & baru). Menu klik kanan "Hide" dijepit di dalam kartu.
- **Tombol traffic light** (kiri tanggal): merah S, kuning M, hijau L; aktif = warna penuh, lainnya redup; hover → huruf S/M/L. Di S: lebih kecil, melayang di pojok, muncul saat hover. Klik → `changeSize()` → command `set_size` (simpan `settings.json` + samakan centang tray). Tray "Size" mengirim event `size-requested` → animasi yang sama.
- **Animasi ganti ukuran** (`changeSize` di `main.js`): squish 2% (lewat lebar/tinggi, bukan transform, supaya kaca tak bergeser) + isi lama fade-out 150 ms → isi baru disusun → kartu memegas 450 ms `cubic-bezier(.3,1.3,.5,1)` (overshoot ±3%), radius ikut berubah → isi baru fade + scale 0.96→1. Klik selama animasi diabaikan. `prefers-reduced-motion` (Windows: Animation effects off) → langsung tanpa animasi. Jangan pakai `requestAnimationFrame` untuk menunggu (berhenti saat widget di-Hide → animasi macet).
- **Tombol "Clear data"** (hanya ukuran L, kiri bawah; sejak 0.4.1): klik 1× → "Click again to clear" (merah, 3 detik), klik 2× → command `clear_cache` (hapus `cache.json`) + kosongkan localStorage `hiddenTasks` & `notified`. Ukuran tidak ikut. Data di **extension** tidak dihapus; widget terisi lagi saat extension refresh berikutnya.
- **Mode S:** catatan "Open BINUSMaya…" disembunyikan (tak muat); jam & ikon refresh jadi kuning + tooltip.
- **Lapisan:** `alwaysOnBottom` (di belakang app). Tray "Always on top" membalik. Win+D tetap menyembunyikan widget — **diterima** (opsi A).
- **Efek kaca:** acrylic Windows tidak dipakai (kotak abu persegi di balik sudut bulat). Wallpaper asli diambil lewat COM `IDesktopWallpaper` (per monitor, ikut slideshow; dicek tiap 60 detik), lalu **di-blur sekali di canvas** (`buildWall`, resolusi ×0.25, tepi di-*clamp* agar blur tidak menggelap di tepi monitor) dan dipasang sebagai gambar biasa di `#wall`, ditambat ke **tepi kanan** jendela → selaras selama animasi. Dulu blur memakai CSS `filter` pada elemen seukuran monitor → dihitung ulang tiap frame → stutter.
- **Wallpaper terang:** `updateTone()` mengukur persentil-80 kecerahan wallpaper **di bawah kartu** → variabel CSS `--dim` (maks 0.22) + class `.bright` (bayangan teks lebih tegas, teks abu jadi putih).
- **Autostart:** hanya aktif di build rilis (installer), tidak di `cargo run`/debug.
- **Notifikasi:** 24 jam & 3 jam sebelum deadline, sekali per tugas.

---

## 6. Aturan keamanan (wajib dipatuhi di setiap update)

- Token **tidak boleh** ditulis ke disk, log, atau console, dan tidak dikirim ke mana pun selain API BINUSMaya. Header disimpan hanya di `chrome.storage.session` (hilang saat browser ditutup / extension di-reload).
- Server lokal **hanya** bind ke `127.0.0.1`.
- **Hanya endpoint baca.** Jangan menambah panggilan yang mengubah data (submit, balas forum, dll.).
- Hanya data akun pengguna sendiri.
- Tidak memuat apa pun dari CDN/internet di widget (semua aset lokal).

---

## 7. Cara mengetes perubahan

| Bagian | Cara |
|---|---|
| Extension | `chrome://extensions` → ↻ reload → buka lms.binus.ac.id → **F5** (token ikut terhapus saat reload) → buka popup extension |
| Widget (cepat, debug) | `cd app\src-tauri` → `cargo build` → jalankan `target\debug\app.exe` (tutup versi terpasang dulu: tray → Quit) |
| Widget (rilis) | `scripts\release.ps1` → pasang installer dari `dist\<versi>\` |

Catatan: perubahan hanya di `app/src` (HTML/CSS/JS) tetap perlu `cargo build` ulang, karena file web ditanam ke dalam exe.

---

## 8. Prosedur rilis update

1. Ubah kode, tes (bagian 7).
2. Jalankan dari folder proyek:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version 0.1.1
   ```
   Script menaikkan versi di `tauri.conf.json`, `package.json`, `Cargo.toml`, `manifest.json`, build installer, dan membuat `dist\0.1.1\` berisi installer, `extension.zip`, `README.md`.
3. Pengguna: tray → Quit → jalankan installer baru (tanpa uninstall; data tetap). Extension: ganti folder → ↻ reload → F5 di BINUSMaya.

Aturan nomor versi: perbaikan kecil → angka terakhir (0.1.**1**); fitur baru → angka tengah (0.**2**.0).

---

## 9. Masalah yang pernah terjadi & solusinya

| Gejala | Penyebab | Solusi |
|---|---|---|
| Build Rust/installer: *"An Application Control policy has blocked this file"* | Smart App Control menyala | Matikan SAC (permanen) di Windows Security |
| `cargo` tidak dikenal di PowerShell | PATH belum memuat `%USERPROFILE%\.cargo\bin` | Buka terminal baru, atau tambahkan ke PATH sesi |
| Popup: "Respon kosong (HTTP 204)" | Bulan depan belum ada jadwal | Sudah ditangani (lihat temuan 1) |
| Jam tugas mundur 7 jam | `dueDateUtc` tanpa `Z` | Helper `utc()` |
| Data tidak berubah setelah reload extension | Token di storage session terhapus | Buka BINUSMaya, tekan F5 |
| Widget "app widget tidak menyala" di popup | App belum jalan / port dipakai proses lain | Jalankan app; pastikan tidak ada dua instance |
| Ikon tray tidak terlihat | Tersembunyi di overflow `^` | Settings → Personalization → Taskbar → Other system tray icons |
| Kotak abu persegi / title bar klasik | Percobaan acrylic & `SetWindowRgn` | Ditinggalkan; pakai kaca dari wallpaper |
| Animasi ganti ukuran tersendat | CSS `filter: blur()` dihitung ulang tiap frame | Blur sekali di canvas (`buildWall`) |
| 1 frame widget kosong / kartu meloncat ke kiri saat ganti ukuran | Resize jendela Windows (WebView2 menggambar ulang) | Jendela ukuran tetap + klik tembus (0.4.0) |
| Widget tampil dobel / aneh | Dua proses app jalan (autostart + dibuka manual) | Tutup lewat tray → Quit, jalankan sekali saja |

---

## 10. Ide / pekerjaan berikutnya (belum dikerjakan)

- ~~Status submit tugas non-forum~~ — selesai di 0.3.0.
- Memori proses GPU WebView2 naik-turun ±120–800 MB mengikuti aktivitas sistem (bukan bocor; diselidiki Des 2026). Sudah dibuktikan **bukan** dari klik tembus (uji nyala-mati 2×/detik stabil). Belum diuji: memperkecil `#wall` (sekarang seukuran monitor) jadi seukuran jendela dengan `background-position`. Ukur saat laptop tidak dipakai.
- Tombol kosongkan data di popup extension (bila data rusak berasal dari extension).
- Forum yang sudah dibalas belum diingat seperti tugas (masih dicek ulang tiap refresh, memakai jatah 10 request).
- URL "buka" untuk tugas non-forum masih `null` (format halaman belum diketahui — cek di DevTools, jangan ditebak).
- Toggle tampilkan item `Event` (ada komentar `shortcut:` di `normalize`).
- Popup extension masih berbahasa Indonesia; widget berbahasa Inggris.
- Auto-update (plugin updater Tauri) — butuh hosting rilis + kunci tanda tangan; layak bila dibagikan luas.
- Code signing installer agar tidak muncul peringatan SmartScreen.
- Nama exe masih `app.exe` (bawaan template) — user memilih tidak diganti.
