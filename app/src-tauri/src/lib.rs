use serde_json::{json, Value};
use std::{fs, io, io::Read, path::PathBuf, thread};
use tauri::{
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Wry,
};

// Item tray "Size: …" disimpan supaya centangnya bisa disamakan saat ukuran diganti dari tombol di widget.
struct SizeItems(Vec<CheckMenuItem<Wry>>);

// Jendela SELALU berukuran tetap (≥ ukuran L + ruang overshoot animasi); ganti ukuran S/M/L hanya menganimasikan
// kartu di dalamnya. Mengubah ukuran jendela Windows menimbulkan 1 frame kosong/bergeser (WebView2 menggambar ulang).
const WIN_W: f64 = 480.0;
const WIN_H: f64 = 600.0;

// Kotak kartu (lebar, tinggi; logis, menempel pojok kanan atas jendela). Di luar kotak ini klik diteruskan ke desktop.
struct HitSize(std::sync::Mutex<(f64, f64)>);

// Ukuran widget ala macOS (id, label tray, lebar, tinggi dalam piksel logis). Medium = ukuran SPEC.
const SIZES: [(&str, &str, f64, f64); 3] = [
    ("s", "Small", 230.0, 230.0),
    ("m", "Medium", 460.0, 340.0),
    ("l", "Large", 460.0, 580.0),
];

// Hanya bind ke loopback (SPEC bagian 8): tidak bisa diakses dari jaringan.
const ADDR: &str = "127.0.0.1:47821";
const MAX_BODY: usize = 1024 * 1024;

fn cache_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("cache.json"))
}

fn read_cache(app: &AppHandle) -> Option<Value> {
    let text = fs::read_to_string(cache_path(app)?).ok()?;
    serde_json::from_str::<Value>(&text).ok().filter(Value::is_object)
}

// Tulis ke file sementara lalu rename, supaya cache lama tidak rusak kalau app mati di tengah penulisan.
fn save_cache(app: &AppHandle, v: &Value) -> io::Result<()> {
    let path = cache_path(app).ok_or_else(|| io::Error::other("app data dir tidak ada"))?;
    fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec(v)?)?;
    fs::rename(tmp, path)
}

// Tombol "Clear data": hapus cache (mis. data rusak). Data baru datang lagi dari extension saat refresh berikutnya.
#[tauri::command]
fn clear_cache(app: AppHandle) -> Result<(), String> {
    let path = cache_path(&app).ok_or("app data dir tidak ada")?;
    for p in [path.with_extension("json.tmp"), path] {
        match fs::remove_file(&p) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    Ok(())
}

#[tauri::command]
fn get_cache(app: AppHandle) -> Option<Value> {
    read_cache(&app)
}

fn handle(app: &AppHandle, req: &mut tiny_http::Request) -> (u16, &'static str) {
    if *req.method() != tiny_http::Method::Post || req.url() != "/ingest" {
        return (404, "not found");
    }
    // Hanya extension (Origin chrome-extension://...) atau request tanpa Origin; tolak halaman web lain.
    if let Some(o) = req.headers().iter().find(|h| h.field.equiv("Origin")) {
        if !o.value.as_str().starts_with("chrome-extension://") {
            return (403, "origin ditolak");
        }
    }
    let mut body = Vec::new();
    if req.as_reader().take(MAX_BODY as u64 + 1).read_to_end(&mut body).is_err() {
        return (400, "gagal membaca body");
    }
    if body.len() > MAX_BODY {
        return (413, "payload > 1 MB");
    }
    let Ok(mut v) = serde_json::from_slice::<Value>(&body) else {
        return (400, "bukan JSON");
    };
    if !v["status"].is_string() {
        return (400, "status tidak ada");
    }
    let has_data = v["classes"].is_array() && v["tasks"].is_array();
    if v["status"] == "ok" && !has_data {
        return (400, "classes/tasks tidak ada");
    }
    if !has_data {
        // needsLogin/error tanpa data: pertahankan data lama (termasuk fetchedAt), hanya perbarui status.
        let mut old = read_cache(app).unwrap_or_else(|| json!({ "classes": [], "tasks": [] }));
        old["status"] = v["status"].take();
        v = old;
    }
    if save_cache(app, &v).is_err() {
        return (500, "gagal menyimpan cache");
    }
    let _ = app.emit("cache-updated", &v);
    (200, "ok")
}

fn serve(app: AppHandle) {
    let server = match tiny_http::Server::http(ADDR) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("server lokal gagal start di {ADDR}: {e}");
            return;
        }
    };
    for mut req in server.incoming_requests() {
        let (code, msg) = handle(&app, &mut req);
        let _ = req.respond(tiny_http::Response::from_string(msg).with_status_code(code));
    }
}

// Widget dikunci di pojok kanan atas area kerja monitor utama (tidak bisa digeser).
// Mengembalikan true bila posisinya perlu dipindah.
fn pin_top_right(win: &WebviewWindow) -> tauri::Result<bool> {
    let Some(m) = win.primary_monitor()? else { return Ok(false) };
    let area = m.work_area();
    let size = win.outer_size()?;
    let margin = (16.0 * m.scale_factor()) as i32;
    let target = PhysicalPosition::new(
        area.position.x + area.size.width as i32 - size.width as i32 - margin,
        area.position.y + margin,
    );
    if win.outer_position()? == target {
        return Ok(false);
    }
    win.set_position(target)?;
    Ok(true)
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

fn read_size(app: &AppHandle) -> String {
    settings_path(app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["size"].as_str().map(str::to_owned))
        .filter(|s| SIZES.iter().any(|x| x.0 == s))
        .unwrap_or_else(|| "m".into())
}

fn save_size(app: &AppHandle, size: &str) -> io::Result<()> {
    let path = settings_path(app).ok_or_else(|| io::Error::other("app config dir tidak ada"))?;
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, json!({ "size": size }).to_string())
}

// Ubah ukuran + posisi dalam SATU SetWindowPos dengan pojok kanan atas tetap. Kalau dua langkah
// (set_size lalu set_position), jendela sempat melebar ke kanan dulu lalu meloncat ke kiri.
fn place(win: &WebviewWindow, w: f64, h: f64) -> tauri::Result<()> {
    let Some(m) = win.primary_monitor()? else { return win.set_size(LogicalSize::new(w, h)) };
    let s = m.scale_factor();
    let area = m.work_area();
    let (pw, ph) = ((w * s).round() as i32, (h * s).round() as i32);
    let margin = (16.0 * s) as i32;
    let x = area.position.x + area.size.width as i32 - pw - margin;
    let y = area.position.y + margin;
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER};
        let hwnd = HWND(win.hwnd()?.0 as _);
        if unsafe { SetWindowPos(hwnd, None, x, y, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE) }.is_ok() {
            return Ok(());
        }
    }
    win.set_size(PhysicalSize::new(pw as u32, ph as u32))?;
    win.set_position(PhysicalPosition::new(x, y))
}

fn card_size(size: &str) -> (f64, f64) {
    let (_, _, w, h) = SIZES.iter().copied().find(|s| s.0 == size).unwrap_or(SIZES[1]);
    (w, h)
}

fn sync_size_checks(app: &AppHandle, size: &str) {
    if let Some(items) = app.try_state::<SizeItems>() {
        for item in &items.0 {
            let _ = item.set_checked(item.id().as_ref() == format!("size-{size}"));
        }
    }
}

#[tauri::command]
fn get_size(app: AppHandle) -> String {
    read_size(&app)
}

// Simpan pilihan ukuran (tombol traffic light / tray). Jendela diubah terpisah lewat resize_window,
// karena urutannya diatur animasi di main.js (membesar: jendela dulu; mengecil: kartu dulu).
#[tauri::command]
fn set_size(app: AppHandle, size: String) -> Result<(), String> {
    if !SIZES.iter().any(|s| s.0 == size) {
        return Err("ukuran tidak dikenal".into());
    }
    save_size(&app, &size).map_err(|e| e.to_string())?;
    sync_size_checks(&app, &size);
    Ok(())
}

// main.js melaporkan ukuran kartu (saat animasi: gabungan ukuran lama & baru) untuk area klik.
#[tauri::command]
fn set_hit_rect(hit: tauri::State<HitSize>, w: f64, h: f64) {
    *hit.0.lock().unwrap() = (w.clamp(0.0, WIN_W), h.clamp(0.0, WIN_H));
}

// Klik tembus: jendela transparan tetap "menangkap" klik di area kosongnya, jadi posisi mouse dicek ±25×/detik.
// Di luar kartu → set_ignore_cursor_events(true) (klik jatuh ke desktop); di atas kartu → normal.
#[cfg(windows)]
fn watch_cursor(win: WebviewWindow) {
    use windows::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
    let mut ignoring: Option<bool> = None;
    loop {
        thread::sleep(std::time::Duration::from_millis(40));
        let mut p = POINT::default();
        if unsafe { GetCursorPos(&mut p) }.is_err() {
            continue;
        }
        let (Ok(pos), Ok(size), Ok(s)) = (win.outer_position(), win.outer_size(), win.scale_factor()) else { continue };
        let (w, h) = *win.state::<HitSize>().0.lock().unwrap();
        let right = pos.x + size.width as i32;
        let inside = p.x >= right - (w * s).round() as i32 && p.x < right && p.y >= pos.y && p.y < pos.y + (h * s).round() as i32;
        if ignoring != Some(!inside) && win.set_ignore_cursor_events(!inside).is_ok() {
            ignoring = Some(!inside);
        }
    }
}

// Wallpaper yang sedang tampil di monitor tempat widget berada, plus mode tampilnya
// (0 center, 1 tile, 2 stretch, 3 fit, 4 fill, 5 span). Lewat API resmi IDesktopWallpaper,
// karena TranscodedWallpaper tidak selalu sama dengan gambar slideshow yang tampil.
#[cfg(windows)]
fn current_wallpaper(win: &WebviewWindow) -> Option<(PathBuf, i32)> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{DesktopWallpaper, IDesktopWallpaper};
    let pos = win.outer_position().ok()?;
    unsafe {
        // Command sinkron berjalan di main thread yang COM-nya sudah aktif; hasil "sudah diinisialisasi" diabaikan.
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let dw: IDesktopWallpaper = CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL).ok()?;
        let fit = dw.GetPosition().ok()?.0;
        for i in 0..dw.GetMonitorDevicePathCount().ok()? {
            let Ok(id) = dw.GetMonitorDevicePathAt(i) else { continue };
            let hit = dw.GetMonitorRECT(PCWSTR(id.0)).is_ok_and(|r| {
                pos.x >= r.left && pos.x < r.right && pos.y >= r.top && pos.y < r.bottom
            });
            let path = if hit { dw.GetWallpaper(PCWSTR(id.0)).ok() } else { None };
            CoTaskMemFree(Some(id.0 as _));
            if let Some(p) = path {
                let s = p.to_string().ok();
                CoTaskMemFree(Some(p.0 as _));
                return s.filter(|s| !s.is_empty()).map(|s| (PathBuf::from(s), fit));
            }
        }
        None
    }
}

fn wallpaper_source(win: &WebviewWindow) -> (PathBuf, i32) {
    #[cfg(windows)]
    if let Some(found) = current_wallpaper(win) {
        return found;
    }
    let _ = win;
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    (PathBuf::from(appdata).join(r"Microsoft\Windows\Themes\TranscodedWallpaper"), 4)
}

// Kunci (path + waktu ubah) supaya UI hanya memuat ulang gambar saat slideshow berganti.
#[tauri::command]
fn wallpaper_info(window: WebviewWindow) -> Value {
    let (path, fit) = wallpaper_source(&window);
    let modified = fs::metadata(&path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs());
    json!({ "key": format!("{}|{:?}", path.display(), modified), "fit": fit })
}

#[tauri::command]
fn wallpaper(window: WebviewWindow) -> Result<tauri::ipc::Response, String> {
    fs::read(wallpaper_source(&window).0).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

// Posisi jendela relatif ke monitornya (piksel logis CSS), untuk menaruh potongan wallpaper yang pas di belakang kartu.
#[tauri::command]
fn geometry(window: WebviewWindow) -> Result<Value, String> {
    let m = window.current_monitor().map_err(|e| e.to_string())?.ok_or("monitor tidak ditemukan")?;
    let s = m.scale_factor();
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    Ok(json!({
        "monW": m.size().width as f64 / s,
        "monH": m.size().height as f64 / s,
        "x": (pos.x - m.position().x) as f64 / s,
        "y": (pos.y - m.position().y) as f64 / s,
        "w": size.width as f64 / s,
        "h": size.height as f64 / s,
    }))
}

fn build_tray(app: &App) -> tauri::Result<()> {
    let toggle = MenuItem::with_id(app, "toggle", "Show / Hide", true, None::<&str>)?;
    let refresh = MenuItem::with_id(app, "refresh", "Refresh", true, None::<&str>)?;
    let unhide = MenuItem::with_id(app, "unhide", "Unhide hidden tasks", true, None::<&str>)?;
    let top = CheckMenuItem::with_id(app, "top", "Always on top", true, false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let current = read_size(app.handle());
    let size_items = SIZES
        .iter()
        .map(|(id, label, ..)| {
            CheckMenuItem::with_id(app, format!("size-{id}"), format!("Size: {label}"), true, *id == current, None::<&str>)
        })
        .collect::<tauri::Result<Vec<_>>>()?;

    let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![&toggle, &refresh, &unhide, &top, &sep1];
    items.extend(size_items.iter().map(|i| i as &dyn IsMenuItem<Wry>));
    items.extend([&sep2 as &dyn IsMenuItem<Wry>, &quit]);
    let menu = Menu::with_items(app, &items)?;
    app.manage(SizeItems(size_items.clone()));

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("BINUSMaya Widget")
        .menu(&menu)
        .on_menu_event(move |app, e| {
            let Some(w) = app.get_webview_window("main") else { return };
            let id = e.id.as_ref();
            if let Some(size) = id.strip_prefix("size-") {
                // Windows sudah membalik centang item yang diklik: kembalikan dulu ke ukuran tersimpan.
                // Widget yang menjalankan animasi lalu memanggil set_size (centang ikut diperbarui di sana);
                // permintaan saat animasi masih berjalan diabaikan, jadi centang tetap benar.
                sync_size_checks(app, &read_size(app));
                let _ = app.emit("size-requested", size);
                return;
            }
            match id {
                "toggle" => {
                    let _ = if w.is_visible().unwrap_or(false) { w.hide() } else { w.show() };
                }
                "refresh" => {
                    let _ = app.emit("reload-cache", ());
                }
                "unhide" => {
                    let _ = app.emit("unhide-all", ());
                }
                "top" => {
                    // Default widget "menempel" di desktop (di belakang jendela lain); toggle ini menaruhnya di atas.
                    let on = top.is_checked().unwrap_or(false);
                    let _ = w.set_always_on_bottom(!on);
                    let _ = w.set_always_on_top(on);
                }
                "quit" => app.exit(0),
                _ => {}
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![get_cache, clear_cache, get_size, set_size, set_hit_rect, wallpaper, wallpaper_info, geometry])
        .on_window_event(|w, e| {
            // Kalau Windows memindahkan widget (ganti resolusi/skala, Win+panah), kembalikan ke kanan atas.
            if matches!(e, tauri::WindowEvent::Moved(_) | tauri::WindowEvent::ScaleFactorChanged { .. }) {
                if let Some(win) = w.app_handle().get_webview_window(w.label()) {
                    if pin_top_right(&win).unwrap_or(false) {
                        let _ = w.app_handle().emit("layout-changed", ());
                    }
                }
            }
        })
        .setup(|app| {
            app.manage(HitSize(std::sync::Mutex::new(card_size(&read_size(app.handle())))));
            if let Some(win) = app.get_webview_window("main") {
                place(&win, WIN_W, WIN_H)?;
                #[cfg(windows)]
                {
                    let w = win.clone();
                    thread::spawn(move || watch_cursor(w));
                }
            }
            build_tray(app)?;
            // Autostart hanya untuk build rilis, supaya exe debug tidak ikut terdaftar di startup Windows.
            #[cfg(not(debug_assertions))]
            {
                use tauri_plugin_autostart::ManagerExt;
                let _ = app.autolaunch().enable();
            }
            let handle = app.handle().clone();
            thread::spawn(move || serve(handle));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
