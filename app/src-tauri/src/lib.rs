use serde_json::{json, Value};
use std::{fs, io, io::Read, path::PathBuf, thread};
use tauri::{
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    App, AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Wry,
};

// The tray's "Size: …" items, kept so their checkmarks can follow size changes made from the widget's buttons.
struct SizeItems(Vec<CheckMenuItem<Wry>>);

// The window ALWAYS keeps this size (≥ the Large card plus animation overshoot); switching S/M/L only animates the
// card inside it. Resizing a native window produces one blank/shifted frame while WebView2 repaints.
// On a small screen (e.g. 1366×768 at 125%) place() shrinks the window to fit, and main.js shrinks the Large card with it.
const WIN_W: f64 = 700.0;
const WIN_H: f64 = 640.0;

// Tray "Always on top" state, so the window goes back to the right layer after typing a nickname.
struct OnTop(std::sync::atomic::AtomicBool);

// The card's box (width, height; logical px, pinned to the window's top-right). Clicks outside it fall through to the desktop.
struct HitSize(std::sync::Mutex<(f64, f64)>);

// macOS-style widget sizes (id, tray label, width, height in logical px). Medium matches the SPEC size.
const SIZES: [(&str, &str, f64, f64); 3] = [
    ("s", "Small", 230.0, 230.0),
    ("m", "Medium", 460.0, 340.0),
    ("l", "Large", 680.0, 600.0),
];

// Widget scale (tray → Settings → Scale). Auto (0): follows Windows scaling up to 125% and stays at 125% above
// that, so it doesn't take over the screen at 150%/175%. 100% / 125%: that size whatever Windows uses.
// The window never resizes for this (a native resize glitches): the page is always zoomed so 1 CSS px = MAP
// physical px, and main.js scales the card with a CSS transform by widget_scale() = scale / MAP.
// Stored as f64 bits so the 40 ms cursor thread can read it without locking.
struct ScaleCap(std::sync::atomic::AtomicU64);
struct ScaleItems(Vec<CheckMenuItem<Wry>>);
const SCALE_CAPS: [(&str, &str, f64); 3] =
    [("scale-auto", "Scale: Auto (up to 125%)", 0.0), ("scale-100", "Scale: 100%", 1.0), ("scale-125", "Scale: 125%", 1.25)];

fn read_scale_cap(app: &AppHandle) -> f64 {
    read_settings(app)["scaleCap"].as_f64().filter(|c| SCALE_CAPS.iter().any(|x| x.2 == *c)).unwrap_or(0.0)
}

// Physical px per CSS px, fixed: the largest widget scale there is, so the window fits every choice.
const MAP: f64 = 1.25;

// The widget's chosen size in physical px per design px, given the monitor's Windows scale.
fn ui_scale(app: &AppHandle, s: f64) -> f64 {
    let cap = app.try_state::<ScaleCap>().map(|c| f64::from_bits(c.0.load(std::sync::atomic::Ordering::Relaxed))).unwrap_or(0.0);
    if cap > 0.0 { cap } else { s.min(1.25) }
}

fn sync_scale_checks(app: &AppHandle, cap: f64) {
    if let Some(items) = app.try_state::<ScaleItems>() {
        for (item, x) in items.0.iter().zip(SCALE_CAPS) {
            let _ = item.set_checked(x.2 == cap);
        }
    }
}

// Called by the widget in the middle of its pop-out/pop-in animation (tray → Settings → Scale emits scale-requested).
#[tauri::command]
fn set_scale(app: AppHandle, window: WebviewWindow, cap: f64) -> Result<f64, String> {
    if !SCALE_CAPS.iter().any(|x| x.2 == cap) {
        return Err("unknown scale".into());
    }
    update_settings(&app, |v| v["scaleCap"] = json!(cap)).map_err(|e| e.to_string())?;
    app.state::<ScaleCap>().0.store(cap.to_bits(), std::sync::atomic::Ordering::Relaxed);
    sync_scale_checks(&app, cap);
    Ok(widget_scale(app, window))
}

// Card scale for main.js: the chosen widget scale relative to the page's fixed MAP (e.g. 100% → 0.8).
#[tauri::command]
fn widget_scale(app: AppHandle, window: WebviewWindow) -> f64 {
    let s = window.current_monitor().ok().flatten().map(|m| m.scale_factor()).unwrap_or(1.0);
    ui_scale(&app, s) / MAP
}

// Bind to loopback only (SPEC section 8) so nothing on the network can reach it.
const ADDR: &str = "127.0.0.1:47821";
const MAX_BODY: usize = 1024 * 1024;

fn cache_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("cache.json"))
}

fn read_cache(app: &AppHandle) -> Option<Value> {
    let text = fs::read_to_string(cache_path(app)?).ok()?;
    serde_json::from_str::<Value>(&text).ok().filter(Value::is_object)
}

// Write to a temp file and rename, so the old cache survives if the app dies mid-write.
fn save_cache(app: &AppHandle, v: &Value) -> io::Result<()> {
    let path = cache_path(app).ok_or_else(|| io::Error::other("no app data dir"))?;
    fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_vec(v)?)?;
    fs::rename(tmp, path)
}

// "Clear data" button: delete the cache (e.g. when it's corrupted). Fresh data arrives on the extension's next refresh.
#[tauri::command]
fn clear_cache(app: AppHandle) -> Result<(), String> {
    let path = cache_path(&app).ok_or("no app data dir")?;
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

fn is_extension_origin(o: &str) -> bool {
    o.starts_with("chrome-extension://") || o.starts_with("moz-extension://")
}

fn handle(app: &AppHandle, req: &mut tiny_http::Request) -> (u16, &'static str) {
    if *req.method() != tiny_http::Method::Post || req.url() != "/ingest" {
        return (404, "not found");
    }
    // Accept only browser extensions (chrome-extension:// or moz-extension://) or requests without an Origin; reject web pages.
    if let Some(o) = req.headers().iter().find(|h| h.field.equiv("Origin")) {
        if !is_extension_origin(o.value.as_str()) {
            return (403, "origin rejected");
        }
    }
    let mut body = Vec::new();
    if req.as_reader().take(MAX_BODY as u64 + 1).read_to_end(&mut body).is_err() {
        return (400, "could not read body");
    }
    if body.len() > MAX_BODY {
        return (413, "payload > 1 MB");
    }
    let Ok(mut v) = serde_json::from_slice::<Value>(&body) else {
        return (400, "not JSON");
    };
    if !v["status"].is_string() {
        return (400, "missing status");
    }
    let has_data = v["classes"].is_array() && v["tasks"].is_array();
    if v["status"] == "ok" && !has_data {
        return (400, "missing classes/tasks");
    }
    if !has_data {
        // needsLogin/error without data: keep the old data (fetchedAt included) and update only the status.
        let mut old = read_cache(app).unwrap_or_else(|| json!({ "classes": [], "tasks": [] }));
        old["status"] = v["status"].take();
        v = old;
    }
    if save_cache(app, &v).is_err() {
        return (500, "could not save cache");
    }
    let _ = app.emit("cache-updated", &v);
    (200, "ok")
}

fn serve(app: AppHandle) {
    let server = match tiny_http::Server::http(ADDR) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("local server failed to start on {ADDR}: {e}");
            return;
        }
    };
    for mut req in server.incoming_requests() {
        let origin = req.headers().iter()
            .find(|h| h.field.equiv("Origin"))
            .map(|h| h.value.as_str().to_owned())
            .filter(|o| is_extension_origin(o));
        let mut res = if req.method().as_str() == "OPTIONS" && origin.is_some() {
            tiny_http::Response::from_string("")
                .with_status_code(204)
                .with_header(tiny_http::Header::from_bytes("Access-Control-Allow-Methods", "POST, OPTIONS").unwrap())
                .with_header(tiny_http::Header::from_bytes("Access-Control-Allow-Headers", "Content-Type").unwrap())
        } else {
            let (code, msg) = handle(&app, &mut req);
            tiny_http::Response::from_string(msg).with_status_code(code)
        };
        if let Some(o) = origin {
            if let Ok(h) = tiny_http::Header::from_bytes("Access-Control-Allow-Origin", o.as_bytes()) {
                res.add_header(h);
            }
        }
        let _ = req.respond(res);
    }
}

// The widget is locked to the top-right of the primary monitor's work area (it can't be dragged).
// Returns true when it had to be moved.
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

// settings.json: { size, nickname, nicknameSkipped, smallPage }. Every write merges, so no key wipes another.
fn read_settings(app: &AppHandle) -> Value {
    settings_path(app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn update_settings(app: &AppHandle, f: impl FnOnce(&mut Value)) -> io::Result<()> {
    let path = settings_path(app).ok_or_else(|| io::Error::other("no app config dir"))?;
    let mut v = read_settings(app);
    f(&mut v);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, v.to_string())
}

fn read_size(app: &AppHandle) -> String {
    read_settings(app)["size"]
        .as_str()
        .filter(|s| SIZES.iter().any(|x| x.0 == *s))
        .unwrap_or("m")
        .into()
}

fn save_size(app: &AppHandle, size: &str) -> io::Result<()> {
    update_settings(app, |v| v["size"] = json!(size))
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Value {
    read_settings(&app)
}

// Nickname: trimmed, max 24 characters; empty = back to the random slang greeting. Stays on this PC only.
#[tauri::command]
fn set_nickname(app: AppHandle, nickname: String, skipped: bool) -> Result<String, String> {
    let nick: String = nickname.trim().chars().take(24).collect();
    let saved = nick.clone();
    update_settings(&app, |v| {
        v["nickname"] = json!(nick);
        v["nicknameSkipped"] = json!(skipped);
    })
    .map_err(|e| e.to_string())?;
    Ok(saved)
}

#[tauri::command]
fn set_small_page(app: AppHandle, page: u8) -> Result<(), String> {
    update_settings(&app, |v| v["smallPage"] = json!(page.min(2))).map_err(|e| e.to_string())
}

// The widget sits behind other windows, so to type a nickname it comes forward with keyboard focus for a moment,
// then goes back to its normal layer (end_typing).
#[tauri::command]
fn begin_typing(window: WebviewWindow) {
    let _ = window.set_always_on_bottom(false);
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
}

#[tauri::command]
fn end_typing(window: WebviewWindow, on_top: tauri::State<OnTop>) {
    let top = on_top.0.load(std::sync::atomic::Ordering::Relaxed);
    let _ = window.set_always_on_top(top);
    let _ = window.set_always_on_bottom(!top);
}

// Set size and position in ONE SetWindowPos call, keeping the top-right corner fixed. Doing it in two steps
// (set_size, then set_position) makes the window grow to the right first and then jump left.
fn place(win: &WebviewWindow, w: f64, h: f64) -> tauri::Result<()> {
    let Some(m) = win.primary_monitor()? else { return win.set_size(LogicalSize::new(w, h)) };
    let s = m.scale_factor();
    let area = m.work_area();
    let margin = (16.0 * s) as i32;
    // Above the cap the page is zoomed out, so its CSS pixels stay at the capped physical size.
    let _ = win.set_zoom(MAP / s);
    let s = MAP;
    // Never bigger than the work area (minus the 16 px margin on each side).
    let pw = ((w * s).round() as i32).min(area.size.width as i32 - 2 * margin);
    let ph = ((h * s).round() as i32).min(area.size.height as i32 - 2 * margin);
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

// Save the chosen size (traffic-light buttons / tray). The window itself never resizes; main.js animates the card.
#[tauri::command]
fn set_size(app: AppHandle, size: String) -> Result<(), String> {
    if !SIZES.iter().any(|s| s.0 == size) {
        return Err("unknown size".into());
    }
    save_size(&app, &size).map_err(|e| e.to_string())?;
    sync_size_checks(&app, &size);
    Ok(())
}

// main.js reports the card's size (during an animation, the union of old and new) for the click area.
#[tauri::command]
fn set_hit_rect(hit: tauri::State<HitSize>, w: f64, h: f64) {
    *hit.0.lock().unwrap() = (w.clamp(0.0, WIN_W), h.clamp(0.0, WIN_H));
}

// Click-through: a transparent window still swallows clicks on its empty area, so check the cursor ~25×/second.
// Outside the card → set_ignore_cursor_events(true) (clicks reach the desktop); over the card → normal.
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
        let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else { continue };
        let s = MAP; // the hit box arrives in CSS px (main.js already applies the card's scale)
        let (w, h) = *win.state::<HitSize>().0.lock().unwrap();
        let right = pos.x + size.width as i32;
        let inside = p.x >= right - (w * s).round() as i32 && p.x < right && p.y >= pos.y && p.y < pos.y + (h * s).round() as i32;
        if ignoring != Some(!inside) && win.set_ignore_cursor_events(!inside).is_ok() {
            // Once clicks pass through, the page may never get its mouseleave, so tell it the cursor left the card.
            if ignoring == Some(false) {
                let _ = win.emit("cursor-left", ());
            }
            ignoring = Some(!inside);
        }
    }
}

// The wallpaper currently shown on the widget's monitor, plus its fit mode
// (0 center, 1 tile, 2 stretch, 3 fit, 4 fill, 5 span). Uses the official IDesktopWallpaper API,
// because TranscodedWallpaper doesn't always match the slideshow image on screen.
#[cfg(windows)]
fn current_wallpaper(win: &WebviewWindow) -> Option<(PathBuf, i32)> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{DesktopWallpaper, IDesktopWallpaper};
    let pos = win.outer_position().ok()?;
    unsafe {
        // Sync commands run on the main thread where COM is already up; the "already initialized" result is ignored.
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

// Key (path + modified time) so the UI only reloads the image when the slideshow changes.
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

// Window position relative to its monitor (logical CSS px), used to line the wallpaper up behind the card.
#[tauri::command]
fn geometry(window: WebviewWindow) -> Result<Value, String> {
    let m = window.current_monitor().map_err(|e| e.to_string())?.ok_or("monitor not found")?;
    let s = MAP; // CSS px of the zoomed page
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
    let nick = MenuItem::with_id(app, "nickname", "Nickname…", true, None::<&str>)?;
    let cap = read_scale_cap(app.handle());
    let scale_items = SCALE_CAPS
        .iter()
        .map(|(id, label, c)| CheckMenuItem::with_id(app, *id, *label, true, *c == cap, None::<&str>))
        .collect::<tauri::Result<Vec<_>>>()?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let settings = Submenu::with_items(app, "Settings", true, &[&nick, &sep3, &scale_items[0], &scale_items[1], &scale_items[2]])?;
    app.manage(ScaleItems(scale_items.clone()));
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
    items.extend([&sep2 as &dyn IsMenuItem<Wry>, &settings, &quit]);
    let menu = Menu::with_items(app, &items)?;
    app.manage(SizeItems(size_items.clone()));

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("BINUSMaya Widget")
        .menu(&menu)
        .on_menu_event(move |app, e| {
            let Some(w) = app.get_webview_window("main") else { return };
            let id = e.id.as_ref();
            if let Some(&(_, _, c)) = SCALE_CAPS.iter().find(|x| x.0 == id) {
                // Windows already toggled the clicked check: put the saved one back; set_scale updates it.
                sync_scale_checks(app, read_scale_cap(app));
                let _ = w.show();
                let _ = app.emit("scale-requested", c);
                return;
            }
            if let Some(size) = id.strip_prefix("size-") {
                // Windows has already toggled the clicked item's check: reset to the saved size first.
                // The widget runs the animation and then calls set_size, which updates the checks;
                // requests arriving mid-animation get ignored, so the checks stay correct.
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
                "nickname" => {
                    let _ = w.show();
                    let _ = app.emit("nickname-requested", ());
                }
                "top" => {
                    // By default the widget sits on the desktop behind other windows; this toggle puts it on top.
                    let on = top.is_checked().unwrap_or(false);
                    app.state::<OnTop>().0.store(on, std::sync::atomic::Ordering::Relaxed);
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
        .invoke_handler(tauri::generate_handler![get_cache, clear_cache, get_size, set_size, set_hit_rect, wallpaper, wallpaper_info, geometry,
            get_settings, set_nickname, set_small_page, begin_typing, end_typing, set_scale, widget_scale])
        .on_window_event(|w, e| {
            // If Windows moves the widget (resolution/scale change, Win+arrow), put it back in the top-right.
            if matches!(e, tauri::WindowEvent::ScaleFactorChanged { .. }) {
                // Windows scale changed: recompute the size cap and zoom, then let the page re-lay itself out.
                if let Some(win) = w.app_handle().get_webview_window(w.label()) {
                    let _ = place(&win, WIN_W, WIN_H);
                    let _ = w.app_handle().emit("layout-changed", ());
                }
                return;
            }
            if matches!(e, tauri::WindowEvent::Moved(_)) {
                if let Some(win) = w.app_handle().get_webview_window(w.label()) {
                    if pin_top_right(&win).unwrap_or(false) {
                        let _ = w.app_handle().emit("layout-changed", ());
                    }
                }
            }
        })
        .setup(|app| {
            app.manage(OnTop(std::sync::atomic::AtomicBool::new(false)));
            app.manage(ScaleCap(std::sync::atomic::AtomicU64::new(read_scale_cap(app.handle()).to_bits())));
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
            // Autostart only in release builds, so debug exes don't get registered to start with Windows.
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
