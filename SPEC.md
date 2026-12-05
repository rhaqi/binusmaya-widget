# SPEC — BINUSMaya Desktop Widget (Windows 11)

Dokumen handoff untuk Claude Code. Baca semuanya dulu, lalu kerjakan sesuai **Urutan pengerjaan** di bagian akhir.

## 1. Tujuan

Widget desktop kecil (460×340 px) bergaya **iOS liquid glass** yang selalu tampil di desktop Windows 11, berisi:
- **Kelas** hari ini dan kelas berikutnya
- **Tugas & forum** yang belum dikerjakan, diurutkan dari deadline terdekat
- **Notifikasi Windows** menjelang deadline

Sumber data: API internal BINUSMaya (`lms.binus.ac.id`), diambil dengan sesi login milik user sendiri lewat browser extension.

## 2. Arsitektur

```
Chrome/Edge (user login lms.binus.ac.id)
  └─ Extension (Manifest V3)
       1. Merekam header + body request jadwal asli yang dikirim web BINUSMaya
       2. Tiap 30 menit: kirim ulang request jadwal (bulan ini + bulan depan)
       3. Untuk tugas bersumber Forum yang belum selesai: ambil detail thread
       4. Normalisasi → POST JSON ke http://127.0.0.1:47821/ingest
                                   │
App Tauri v2 (Windows)  ◀──────────┘
  ├─ Server HTTP lokal (127.0.0.1 saja) menerima /ingest
  ├─ Simpan cache ke file JSON di app data dir
  ├─ UI widget (HTML/CSS/JS, vanilla — tanpa framework)
  ├─ Tray icon, notifikasi, autostart
  └─ Jendela transparan, tanpa border, efek Acrylic
```

Struktur folder:
```
binusmaya-widget/
├── SPEC.md
├── extension/
│   ├── manifest.json
│   ├── background.js
│   └── popup.html / popup.js   (tombol Refresh + status terakhir)
└── app/                        (proyek Tauri v2)
    ├── src/                    (index.html, style.css, main.js)
    └── src-tauri/
```

## 3. API BINUSMaya (hasil investigasi DevTools)

Semua dipanggil dari origin `https://lms.binus.ac.id`, CORS sudah mengizinkan.

### 3.1 Jadwal + tugas (satu endpoint)

```
POST https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/{YYYY}-{M}-1
```
- Contoh: `.../Month-v1/2026-12-1` (bulan **tanpa** nol di depan).
- Header yang dipakai web: `Authorization: Bearer <JWT>`, `Academiccareer`, `Institution`, `Roid`, `Roleid`, `Rolename`, `Content-Type: application/json`, `Accept`.
- Body: `{ "roleActivity": [ { ...data role mahasiswa... } ] }` (kemungkinan ada field lain; jangan dibangun ulang — **pakai ulang body asli yang direkam**).

Response: array per hari:
```json
[ { "dateStart": "2026-12-01T18:14:18", "Schedule": [ {item}, {item} ] }, ... ]
```

Field penting di tiap `item`:

| Field | Contoh | Arti |
|---|---|---|
| `scheduleId` | uuid | ID unik item (dipakai untuk dedup) |
| `title` | "XXX1 - LEC" | kode kelas + komponen |
| `content` | "Example Course A" | nama mata kuliah |
| `dateStart` / `dateEnd` | "2026-12-01T09:20:00" | waktu lokal (WIB, tanpa offset) |
| `scheduleType` | "Onsite", "Project", … | jenis |
| `assessmentActivity` | null / "THEORY: FINAL PROJECT" | **terisi = tugas** |
| `deliveryModeDesc` | "Face To Face" / online | mode kelas |
| `location` | "Room - 101" / null | ruangan |
| `isCancelled` | false | kelas batal |
| `customParam` | object | detail tambahan (lihat bawah) |

`customParam` pada item tugas:

| Field | Contoh | Arti |
|---|---|---|
| `assessmentId` | uuid | ID assessment |
| `assessmentSource` | "Forum" | sumber tugas; "Forum" = thread forum |
| `title` | "Example Forum Thread" | **judul tugas untuk ditampilkan** |
| `dueDate` | "2026-12-01T23:30:00" | deadline (lokal) |
| `dueDateUtc` | "2026-12-01T16:30:00Z" | deadline UTC — **pakai ini untuk hitung waktu** |
| `classId` | uuid | ID kelas (= `forumId` di API forum) |
| `threadId` | uuid | ID thread forum (jika sumber Forum) |
| `courseCode` / `courseTitleEn` | "COMP0000000" / "Example Course A" | mata kuliah |
| `sessionNumber` | "18" | nomor sesi |
| `progress` | "0" | **jangan dipakai** (tetap 0 walau sudah dibalas) |

Item lain bisa berupa event kampus (mis. "Binus Festival"). Tampilkan event hanya jika setting `showEvents` aktif (default: nonaktif).

**Catatan penting:** tugas yang sama muncul berulang di setiap hari selama rentang `dateStart`–`dateEnd`. Wajib dedup berdasarkan `customParam.assessmentId` (fallback `scheduleId`).

### 3.2 Detail thread forum (status sudah membalas / belum)

```
GET https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/{classId}/Thread/{threadId}?originMultiClassId=null
```
Header: sama seperti request jadwal (minimal `Authorization` + header role).

Field penting:

| Field | Arti |
|---|---|
| `threadTitle` | judul thread |
| `dateEnd` | deadline |
| `isAssessment` | true = forum dinilai |
| `threadStatus` | "Open" |
| `firstResponseDate` | **tahun `0001` = user BELUM membalas**; tanggal asli = sudah |

Sudah diverifikasi: thread yang belum dibalas → `"0001-01-01T00:00:00"`, yang sudah → `"2026-12-01T15:29:02..."`.

### 3.3 Endpoint lain yang ditemukan (opsional, bukan untuk v1)

- `POST .../func-bm7-forum-prod/Forum/ActivityCount` → per `classId`: `postActivityCount` (kemungkinan jumlah post baru).
- `GET .../func-bm7-course-prod/Course/Period/{period}/Component/FYP/Student` → daftar kelas (`classId`, `classCode`).

## 4. Extension (Manifest V3)

**Izin minimal:**
- `host_permissions`: `https://lms.binus.ac.id/*`, `https://func-bm7-schedule-prod.azurewebsites.net/*`, `https://apim-bm7-prod-web.azure-api.net/*`, `http://127.0.0.1:47821/*`
- `permissions`: `webRequest`, `storage`, `alarms`

**Alur:**
1. `chrome.webRequest.onBeforeSendHeaders` (dengan `extraHeaders`, `requestHeaders`) pada URL `*/api/Schedule/Month-v1/*` → simpan header yang relevan (Authorization + header role).
2. `chrome.webRequest.onBeforeRequest` (dengan `requestBody`) pada URL yang sama → simpan body asli (decode `raw` bytes → string JSON).
3. Simpan di `chrome.storage.session` (**bukan** `local`) supaya token hilang saat browser ditutup.
4. Setelah rekaman pertama didapat, dan lewat `chrome.alarms` tiap 30 menit:
   - fetch bulan ini dan bulan depan (`Month-v1/{Y}-{M}-1`) dengan header + body rekaman
   - parsing (bagian 5), lalu untuk tiap tugas Forum yang deadline-nya belum lewat → GET detail thread (maks. ~10 request per siklus, beri jeda kecil)
   - POST hasil ke `http://127.0.0.1:47821/ingest`
5. Kalau dapat **401/403** → tandai `needsLogin`, berhenti fetch sampai rekaman baru masuk (user buka BINUSMaya lagi). Kirim status ini ke app supaya widget bisa menampilkan "Buka BINUSMaya untuk memperbarui".
6. Kalau app tidak menyala (POST ke localhost gagal) → simpan payload terakhir, coba lagi di siklus berikutnya.
7. Popup: status (terakhir sukses jam berapa / perlu login) + tombol **Refresh sekarang**.

Catatan: jika `onBeforeRequest` tidak bisa membaca body (mis. dikirim sebagai stream), fallback: content script di `lms.binus.ac.id` yang melakukan fetch dari konteks halaman. Pilih yang berhasil, dokumentasikan alasannya di komentar.

## 5. Normalisasi data

Payload ke `/ingest`:
```json
{
  "fetchedAt": "2026-12-04T23:10:00+07:00",
  "status": "ok | needsLogin | error",
  "classes": [
    { "id": "scheduleId", "course": "Example Course B", "code": "XXX1 - LEC",
      "start": "ISO", "end": "ISO", "mode": "Online|F2F", "location": "Room - 101|null",
      "cancelled": false }
  ],
  "tasks": [
    { "id": "assessmentId", "title": "Example Forum Thread",
      "course": "Example Course A", "courseCode": "COMP0000000",
      "kind": "forum|project", "activity": "THEORY: FINAL PROJECT",
      "dueUtc": "ISO", "session": 18,
      "done": true | false | null,
      "url": "link ke halaman BINUSMaya jika bisa dibentuk, else null" }
  ]
}
```

Aturan:
- **Kelas** = item dengan `assessmentActivity == null` dan bukan event.
- **Tugas** = item dengan `assessmentActivity != null`. Dedup per `assessmentId`.
- `kind = "forum"` jika `customParam.assessmentSource == "Forum"`, selain itu `"project"`.
- `done`: forum → dari `firstResponseDate` (tahun 0001 → `false`, selain itu `true`); non-forum → `null` (status upload belum diketahui).
- Jangan sertakan token, header, atau body request dalam payload.

## 6. App Tauri v2

- **Server lokal**: listen **hanya** di `127.0.0.1:47821`. Endpoint `POST /ingest`. Validasi bentuk JSON; tolak payload > 1 MB. Cek header `Origin` = `chrome-extension://<id>` atau kosong (opsional, cukup jika mudah).
- **Cache**: simpan payload terakhir ke `app_data_dir/cache.json`; dimuat saat start supaya widget langsung terisi.
- **Jendela**: 460×340, `decorations: false`, `transparent: true`, `skipTaskbar: true`, `resizable: false`, bisa di-drag (area header = `data-tauri-drag-region`). Ingat posisi terakhir.
- **Efek kaca**: pakai `windowEffects` Tauri dengan `acrylic` (Windows 11). CSS `backdrop-filter` tidak bisa mem-blur desktop.
- **Tray**: menu Tampilkan/Sembunyikan, Refresh (memicu UI baca ulang cache), Selalu di atas (toggle), Keluar.
- **Autostart**: plugin `tauri-plugin-autostart`, aktif default.
- **Notifikasi** (`tauri-plugin-notification`): untuk tugas `done != true`, kirim sekali saat sisa ≤ 24 jam dan sekali saat ≤ 3 jam. Simpan ID yang sudah dinotifikasi agar tidak dobel.
- **Klik item** → buka `url` di browser default (`tauri-plugin-opener`), jika ada.
- **Klik kanan tugas** → "Sembunyikan" (simpan daftar ID tersembunyi lokal). Berguna untuk tugas upload yang statusnya tidak terdeteksi.

## 7. Desain UI (liquid glass)

Ukuran 460×340, layout dua kolom. Acuan visual: mockup di bagian 9.

- **Header** (lebar penuh): tanggal "Jumat, 4 Des" (20px), sub "2 kelas · 3 tugas aktif"; kanan atas ikon refresh + jam update terakhir.
- **Kolom kiri**:
  - Kapsul **Berikutnya / Sekarang**: jam besar (22px, tabular), nama matkul, mode + "40 mnt lagi". Jika kelas sedang berlangsung: label "Sekarang" dan denyut halus.
  - **Hari ini**: daftar kelas hari ini; yang sudah lewat ditampilkan redup + ikon centang.
- **Kolom kanan**: kapsul **Tugas dan forum** + jumlah; tiap baris: titik urgensi, ikon jenis (forum/file), judul (truncate), sisa waktu ("6j", "5h"). Forum yang sudah dibalas tampil redup + centang (atau disembunyikan bila list penuh).
- **Warna urgensi**: merah < 24 jam, kuning < 3 hari, abu-abu lebih lama, hijau = sudah dibalas.
- **Gaya**: radius kartu 28px, kapsul 18px; latar putih transparan ~14%, border 1px putih ~35%, inset highlight atas; teks putih dengan tingkatan opacity; font `Segoe UI Variable`; angka `font-variant-numeric: tabular-nums`; ikon garis tipis (mis. Tabler Icons, bundel lokal — jangan pakai CDN).
- **State lain**: "Buka BINUSMaya untuk memperbarui" (needsLogin), "Belum ada data" (cache kosong), label "data terakhir: X jam lalu" jika > 2 jam.
- Light/dark: v1 cukup gaya gelap-transparan seperti mockup.

## 8. Keamanan & etika

- Token **tidak pernah** ditulis ke disk, log, atau dikirim ke host selain API BINUSMaya. Tidak ada `console.log` header/token.
- Server lokal hanya bind ke `127.0.0.1`.
- Frekuensi request wajar: 30 menit, plus refresh manual. Hanya endpoint baca (GET/POST query); **jangan** memanggil endpoint yang mengubah data.
- Hanya data akun user sendiri.

## 9. Mockup acuan (HTML)

```html
<style>
.g{width:460px;height:340px;border-radius:28px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.35);box-shadow:inset 0 1px 0 rgba(255,255,255,.55);color:#fff;font-family:"Segoe UI Variable","Segoe UI",sans-serif;padding:18px 20px;box-sizing:border-box;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:auto 1fr;gap:14px 16px}
.cap{border-radius:18px;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.28);box-shadow:inset 0 1px 0 rgba(255,255,255,.4)}
.lb{font-size:11px;letter-spacing:.04em;color:rgba(255,255,255,.65);margin:0 0 8px}
.row{display:flex;align-items:center;gap:8px;font-size:13px;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.12)}
.row:last-child{border:none}
.t{font-variant-numeric:tabular-nums;color:rgba(255,255,255,.7);width:38px;font-size:12px}
.d{width:8px;height:8px;border-radius:50%;flex:none}
.due{margin-left:auto;font-size:11px;font-variant-numeric:tabular-nums;color:rgba(255,255,255,.75)}
</style>
<div class="g">
  <div style="grid-column:1/3;display:flex;justify-content:space-between">
    <div><div style="font-size:20px;font-weight:500">Jumat, 4 Des</div>
    <div style="font-size:12px;color:rgba(255,255,255,.7)">2 kelas · 3 tugas aktif</div></div>
    <div style="font-size:11px;color:rgba(255,255,255,.65)">⟳ 23:10</div>
  </div>
  <div style="display:flex;flex-direction:column;gap:10px">
    <div class="cap" style="padding:12px 14px">
      <p class="lb">Berikutnya</p>
      <div style="font-size:22px;font-weight:500;font-variant-numeric:tabular-nums">13:20</div>
      <div style="font-size:13px">Course B</div>
      <div style="font-size:11px;color:rgba(255,255,255,.7)">Online · 40 mnt lagi</div>
    </div>
    <div style="padding:0 4px">
      <p class="lb">Hari ini</p>
      <div class="row" style="opacity:.55"><span class="t">07:20</span>Course C<span class="due">✓</span></div>
      <div class="row" style="opacity:.55"><span class="t">09:20</span>Course C<span class="due">✓</span></div>
    </div>
  </div>
  <div class="cap" style="padding:12px 14px">
    <p class="lb" style="display:flex;justify-content:space-between">Tugas dan forum<span>3</span></p>
    <div class="row"><span class="d" style="background:#ff6b6b"></span>Final Project<span class="due" style="color:#ffb4b4">6j</span></div>
    <div class="row"><span class="d" style="background:#ffd166"></span>Forum S21 IA<span class="due">5h</span></div>
    <div class="row"><span class="d" style="background:rgba(255,255,255,.5)"></span>Course B FP<span class="due">7h</span></div>
    <div class="row" style="opacity:.55"><span class="d" style="background:#6be3a1"></span>Forum S18<span class="due">✓</span></div>
  </div>
</div>
```

## 10. Urutan pengerjaan

1. **Cek prasyarat** di laptop: Node.js, Rust (`rustup`), Visual Studio Build Tools (C++), WebView2 (bawaan Win11). Bantu user install yang belum ada.
2. **Extension dulu, tanpa app**: rekam header/body, fetch jadwal, parsing → tampilkan hasil normalisasi di popup/console (tanpa token). User load via `chrome://extensions` → Developer mode → Load unpacked, lalu buka BINUSMaya. Verifikasi bersama user bahwa daftar kelas & tugas benar.
3. **Detail forum**: tambah cek `firstResponseDate`; verifikasi dengan satu forum yang sudah dan belum dibalas.
4. **App Tauri**: scaffold, server `/ingest`, cache, UI statis dari data cache.
5. **Sambungkan** extension → app. Uji alur penuh.
6. **Polish**: Acrylic, drag + simpan posisi, tray, notifikasi, autostart, klik kanan sembunyikan.
7. **Build installer** (`npm run tauri build`) dan tulis `README.md` singkat cara pasang + pakai.

Setiap selesai satu langkah, tunjukkan hasilnya ke user sebelum lanjut.

## 11. Hal yang belum diketahui (catat, jangan ditebak)

- Status submit tugas **non-forum** (upload file) belum ada endpoint-nya → `done: null`, user bisa sembunyikan manual.
- Format URL halaman tugas/forum BINUSMaya untuk tombol "buka" → cari dari navigasi web saat langkah 2; jika belum ketemu, `url: null`.
- Masa berlaku token belum diukur → tangani lewat 401/403 (bagian 4.5).
