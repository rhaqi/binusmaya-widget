# BINUSMaya Widget

Widget desktop Windows 11 yang menampilkan jadwal kelas hari ini, kelas berikutnya, dan tugas/forum yang belum lewat deadline dari BINUSMaya.

> **Tidak resmi.** Bukan buatan atau didukung BINUS. Hanya membaca data akunmu sendiri; tidak mengubah apa pun di BINUSMaya.

Terdiri dari dua bagian:
- **Extension** (Chrome / Edge) — mengambil data dari BINUSMaya memakai sesi login di browser-mu.
- **App widget** (Windows) — menampilkan data itu di pojok kanan atas desktop.

## Pasang

### 1. Extension
1. Ekstrak `extension.zip` ke folder yang **tidak akan dipindah/dihapus** (mis. `Documents\binusmaya-extension`).
2. Buka `chrome://extensions` (Edge: `edge://extensions`).
3. Nyalakan **Developer mode**, klik **Load unpacked**, pilih folder tadi.

### 2. App widget
1. Tutup dulu widget lama bila ada (klik kanan ikon tray → **Quit**).
2. Jalankan `BINUSMaya Widget_x.y.z_x64-setup.exe`.
3. Bila muncul **"Windows protected your PC"**: klik **More info → Run anyway** (installer belum bertanda tangan digital).
   - Bila **Smart App Control** menyala, installer akan diblokir tanpa pilihan lanjut. Mematikan SAC tidak bisa dibatalkan tanpa reset Windows — putuskan sendiri.
4. Widget langsung muncul dan akan **otomatis jalan setiap Windows menyala**.

## Pakai

1. Buka **https://lms.binus.ac.id** dan login seperti biasa (buka halaman jadwal sekali).
2. Dalam beberapa detik widget terisi. Selama browser terbuka, data diperbarui otomatis tiap 30 menit.
3. Bila widget menulis **"Open BINUSMaya to refresh"**, sesi login sudah habis — buka BINUSMaya lagi dan tekan F5.

- **Titik merah / kuning / hijau** di kiri atas widget → ganti ukuran Small / Medium / Large (di ukuran Small, arahkan mouse ke widget supaya titiknya muncul).
- **Klik tugas** → membuka halamannya di BINUSMaya (bila tersedia).
- **Clear data** (ukuran Large, kiri bawah) → klik dua kali untuk mengosongkan data widget bila tampil aneh/rusak; data terisi lagi setelah BINUSMaya dibuka.
- **Klik kanan tugas → Hide** → sembunyikan tugas yang sudah kamu kerjakan.
- **Ikon tray** (pojok kanan bawah taskbar, mungkin di dalam tanda `^`):
  - *Show / Hide*, *Refresh*, *Unhide hidden tasks*
  - *Always on top* — widget di atas semua jendela
  - *Size* — Small / Medium / Large
  - *Quit*
- Notifikasi muncul 24 jam dan 3 jam sebelum deadline.

Tips: bila ikon tray tidak kelihatan, buka **Settings → Personalization → Taskbar → Other system tray icons** lalu nyalakan widget ini.

## Keterbatasan

- Status sudah/belum dikumpulkan dicek otomatis untuk forum dan tugas, maks. 10 tugas dengan deadline terdekat per refresh. Bila status tidak terbaca, tugas tetap tampil — sembunyikan manual bila perlu.
- **Win+D** ikut menyembunyikan widget; muncul lagi setelah klik desktop / buka app lain.
- Data hanya diperbarui saat browser terbuka dan sesi BINUSMaya masih berlaku.

## Privasi

- Token login **tidak pernah** disimpan ke disk, log, atau dikirim ke mana pun selain API BINUSMaya.
- Extension hanya mengirim hasil (jadwal & tugas) ke widget di komputer yang sama (`127.0.0.1`), tidak ke internet.
- Hanya memanggil endpoint baca; tidak ada yang mengubah data.

## Update

- **Widget:** Quit dari tray, jalankan installer versi baru (tidak perlu uninstall; data & pengaturan tetap).
- **Extension:** ganti isi foldernya, klik ↻ di `chrome://extensions`, lalu buka BINUSMaya dan tekan F5.

## Hapus

- Widget: **Settings → Apps → Installed apps → BINUSMaya Widget → Uninstall**.
- Extension: **Remove** di `chrome://extensions`.

## Lisensi

MIT — lihat [LICENSE](LICENSE). Catatan teknis untuk pengembang: [DEVELOPMENT.md](DEVELOPMENT.md).

## Build sendiri (developer)

Butuh Node.js, Rust, dan Visual Studio Build Tools (C++).

```powershell
cd app
npm install
npm run tauri build
```

Installer ada di `app/src-tauri/target/release/bundle/nsis/`.
