# Development notes: BINUSMaya Widget

Technical notes for anyone (people or AI assistants) changing this project. [SPEC.md](SPEC.md) holds the original design; this file records how things actually ended up after building and testing, including every place where reality didn't match the spec.

Current version: **0.4.1** (December 2026). History: 0.1.0 first release · 0.3.0 submission status for non-forum tasks · 0.4.0 macOS-style size buttons and resize animation · 0.4.1 "Clear data" button.

---

## 1. How it fits together

```
lms.binus.ac.id (browser tab)
   │  the page sends its schedule request → the extension RECORDS its headers + body
   ▼
Extension (Chrome/Edge MV3, service worker)
   │  every 30 min, or when BINUSMaya opens: fetch schedule, check task status, normalize
   │  POST http://127.0.0.1:47821/ingest   (results only, NO token)
   ▼
Tauri v2 app (Windows)
   │  saves cache.json → emits an event to the WebView
   ▼
Widget (HTML/CSS/JS) in the top-right corner of the desktop
```

Why route it through an extension? The BINUSMaya login token only exists inside the browser. Piggybacking on the page's own request means nobody logs in twice and the token never leaves the browser.

---

## 2. File map

| File | What it does |
|---|---|
| `extension/manifest.json` | Permissions: `webRequest`, `storage`, `alarms`, plus the BINUSMaya hosts and 127.0.0.1 |
| `extension/background.js` | Records the request, fetches the schedule, checks forum/assignment status, normalizes, pushes to the app |
| `extension/popup.html/.js` | Diagnostic popup (still in Indonesian): status, Refresh button, class/task tables, raw JSON |
| `app/src-tauri/src/lib.rs` | Local server, cache, fixed window size and position, click-through, S/M/L setting, wallpaper, tray |
| `app/src-tauri/tauri.conf.json` | Window (frameless, transparent, behind other apps, no taskbar entry), version, NSIS bundle |
| `app/src-tauri/capabilities/default.json` | JS → Tauri permissions (core, opener, notification) |
| `app/src/index.html` | Widget markup |
| `app/src/main.js` | Rendering, deadline notifications, hidden tasks, wallpaper glass, bright-wallpaper detection, resize animation |
| `app/src/styles.css` | Liquid-glass look and the S/M/L layouts |
| `scripts/release.ps1` | Bumps the version, builds the installer, zips the extension into `dist/<version>/` |
| `README.md` | Install and usage guide for end users |

---

## 3. BINUSMaya APIs in use (read-only)

| Purpose | Request |
|---|---|
| Schedule and tasks for one month | `POST https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/{Y}-{M}-1`, with body and headers **copied from the page's own request** |
| Forum reply status | `GET https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/{classId}/Thread/{threadId}?originMultiClassId=null`, same headers **minus** Content-Type |
| Non-forum task status (since 0.3.0) | `GET https://apim-bm7-assessment-prod.azure-api.net/func-bm7-assessment-prod/Assessment/ClassId/{classId}/ClassSessionContent/{classSessionContentId}/Opening/Platform/Web`, same headers minus Content-Type; `classId` and `classSessionContentId` come from `customParam` |

Headers kept (everything else gets dropped): `authorization, academiccareer, institution, roid, roleid, rolename, content-type, accept`.

### Where the API differs from SPEC.md

1. **A month with no data returns HTTP 204 and an empty body.** That isn't an error, so the extension skips it and only reports an error when *both* months come back empty.
2. **`dueDateUtc` sometimes arrives without a trailing `Z`** (e.g. `2026-12-15T16:30:00`). The `utc()` helper appends it; without that fix, deadlines shift by 7 hours.
3. **`scheduleType` values seen so far:** `Assignment, Event, Online, Onsite, Project`. `Event` items (campus announcements) are dropped from the class list.
4. **Forum page URL:** `https://lms.binus.ac.id/lms/course/{classId}/session/{classSessionId}/forum/thread/{threadId}`. It needs `classSessionId` from `customParam`, which the spec didn't mention.
5. **`firstResponseDate` with the year `0001`** means you haven't replied to the thread yet.
6. ~~No status endpoint for non-forum tasks~~: **solved in 0.3.0** with the Assessment endpoint above, which the maintainer found through DevTools.
   - The BINUSMaya site sometimes appends `/s.<hash>` to that URL. Requests **without** the suffix worked when verified in December 2026; if it ever starts failing (say, a 404), check DevTools again instead of guessing the hash.
   - Status comes from `totalAttemp` (yes, **the server misspells it**) and `lastAttempt`: `totalAttemp > 0` or a non-null `lastAttempt` means submitted, `totalAttemp == 0` with `lastAttempt == null` means not yet, and any other shape gives `null`.
   - **Don't** use `status` (it says `"Incomplete"` for submitted and unsubmitted work alike) or `assessmentStatus`.
   - A failed request leaves `done` as `null`, never as "not submitted".
   - Tasks confirmed as submitted get remembered in `chrome.storage.local.doneAssessments` (**assessment IDs only**, no token, trimmed to IDs still on the schedule), so they aren't checked again.

Per refresh, the extension makes 2 schedule calls plus at most **10 detail calls** shared between forums and assignments: nearest deadline first, future deadlines only, 300 ms apart (`MAX_DETAIL` in `checkDetails`). The popup shows where each status came from (`dicek: …`, `diingat (sudah)`, `gagal HTTP …`, `tidak dicek`), and when a response can't be parsed it lists the **field names only** to help with debugging. Refreshes run on a 30-minute alarm (the maintainer's choice) and whenever BINUSMaya loads, provided the last success was more than 5 minutes ago.

---

## 4. Extension → app payload

`POST /ingest` (JSON, max 1 MB):

```json
{
  "status": "ok",              // ok | needsLogin | error
  "fetchedAt": "ISO-8601",
  "classes": [{ "id", "course", "start", "end", "mode", "location", "cancelled" }],
  "tasks":   [{ "id", "title", "course", "kind", "dueUtc", "done", "url" }]
}
```

- `start`/`end` carry a `+07:00` offset; `dueUtc` ends in `Z`.
- `kind` is `forum` or `project` (every non-forum task counts as `project`), `mode` is `F2F` or `Online`, and `done` is `true`, `false` or `null`.
- Sending just `{ "status": "needsLogin" }` makes the app **merge** that status into the existing cache, so the old data stays on screen with an "Open BINUSMaya to refresh" note.
- The app rejects any Origin other than `chrome-extension://` (403), bodies over 1 MB (413), and broken JSON, a missing `status` or an `ok` without arrays (400).

---

## 5. Tauri app details

- **Port:** `127.0.0.1:47821`, defined as `ADDR` in `lib.rs` and `APP_URL` in `background.js`. Change both together.
- **Storage** (`%APPDATA%\id.binusmaya.widget\`): `cache.json` holds the latest data and gets written atomically; `settings.json` holds the S/M/L choice.
- **WebView localStorage:** `hiddenTasks`, and `notified` so notifications don't repeat.
- **Position:** locked to the top-right, 16 px from the edge of the work area, and snapped back if the window moves or the display scale changes.
- **Card sizes** live in `SIZES` (`lib.rs`) and `DIM` (`main.js`), and **the two must stay in sync**: S 230×230 (radius 24), M 460×340 (28), L 460×580 (30). Rows per size: `ROWS` in `main.js`.
- **The window never changes size.** Since 0.4.0 it's a fixed, transparent `WIN_W×WIN_H` = 480×600 with the glass card pinned to its top-right corner, and switching between S/M/L only animates the card in CSS. A screen recording showed why: every native window resize produced **one blank frame or a card jumping sideways** while WebView2 repainted. `WIN_W/WIN_H` has to fit the Large card plus the spring overshoot (about 3%).
- **Click-through** (`watch_cursor` in `lib.rs`): the transparent part of the window would otherwise swallow clicks, so a thread checks the cursor every 40 ms with `GetCursorPos` and calls `set_ignore_cursor_events(true)` whenever it's outside the card, letting the click fall through to the desktop. JS reports the card's box with the `set_hit_rect` command (during an animation, the union of the old and new sizes). The right-click "Hide" menu stays clamped inside the card.
- **Traffic-light buttons** (left of the date): red S, yellow M, green L. The active one is fully coloured and the rest are dimmed; hovering shows the letters. On S they shrink, float in the corner and only appear on hover. A click calls `changeSize()`, which calls `set_size` to save `settings.json` and update the tray checkmarks. The tray's Size menu emits `size-requested` and triggers the same animation.
- **Resize animation** (`changeSize` in `main.js`): a 2% squish done through width/height rather than a transform (a transform would drag the glass along), while the old content fades out over 150 ms; then the new content lays out and the card springs to its new size over 450 ms with `cubic-bezier(.3,1.3,.5,1)`, radius included, and the content fades in while scaling from 0.96 to 1. Clicks during the animation get ignored. With `prefers-reduced-motion` (Windows "Animation effects" off) the size changes instantly. Don't wait on `requestAnimationFrame`: it stops firing while the widget is hidden, and the animation would hang.
- **"Clear data" button** (Large only, bottom-left; since 0.4.1): the first click turns it red ("Click again to clear") for 3 seconds, and the second calls `clear_cache` (deletes `cache.json`) and empties the `hiddenTasks` and `notified` localStorage keys. The size setting survives. It doesn't touch the **extension's** data, so the widget refills on the next extension refresh.
- **Small mode:** the "Open BINUSMaya…" note doesn't fit, so it's hidden; the clock and refresh icon turn yellow and carry the note as a tooltip.
- **Layering:** `alwaysOnBottom`, behind other apps. The tray's "Always on top" flips it. Win+D still hides the widget, and the maintainer decided to accept that.
- **Glass effect:** Windows acrylic was dropped because it left a grey square behind the rounded corners. The app reads the real wallpaper through the `IDesktopWallpaper` COM interface (per monitor, follows slideshows, rechecked every 60 seconds), **blurs it once on a canvas** (`buildWall`, at 0.25× resolution with clamped edges so the blur doesn't darken at the monitor border), and sets the result as a plain image on `#wall`, anchored to the **right edge** of the window so it stays aligned during animations. An earlier version used CSS `filter: blur()` on a monitor-sized element, which recalculated every frame and caused stutter.
- **Bright wallpapers:** `updateTone()` takes the 80th-percentile brightness of the wallpaper **under the card** and sets the CSS variable `--dim` (max 0.22) and the `.bright` class, which strengthens text shadows and turns grey text white.
- **Autostart** only applies to release builds (the installer), not to `cargo run` or debug builds.
- **Notifications** fire once at 24 hours and once at 3 hours before each deadline.

---

## 6. Security rules (every change must follow these)

- The token **must never** reach disk, logs or the console, and must never go anywhere except the BINUSMaya API. Headers live only in `chrome.storage.session`, which clears when the browser closes or the extension reloads.
- The local server binds to `127.0.0.1` **only**.
- **Read-only endpoints.** Don't add calls that change data (submitting, posting to forums and so on).
- Only the user's own account data.
- The widget loads nothing from a CDN or the internet; every asset ships locally.

---

## 7. Testing a change

| Part | How |
|---|---|
| Extension | `chrome://extensions` → ↻ reload → open lms.binus.ac.id → **F5** (reloading the extension clears the token) → open the popup |
| Widget (quick, debug) | `cd app\src-tauri` → `cargo build` → run `target\debug\app.exe` (quit the installed copy first: tray → Quit) |
| Widget (release) | `scripts\release.ps1` → install from `dist\<version>\` |

Even changes limited to `app/src` (HTML/CSS/JS) need a fresh `cargo build`, because the web files get embedded in the exe.

---

## 8. Shipping a release

1. Make the change and test it (section 7).
2. From the project folder, run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version 0.4.2
   ```
   The script bumps the version in `tauri.conf.json`, `package.json`, `Cargo.toml` and `manifest.json`, builds the installer, and fills `dist\0.4.2\` with the installer, `extension.zip` and `README.md`.
3. Commit and push, then attach the installer and `extension.zip` to a GitHub release (`gh release create`).
4. Users quit from the tray and run the new installer (no uninstall, data stays). For the extension they replace the folder, hit ↻ and press F5 on BINUSMaya.

Versioning: small fixes bump the last number (0.4.**2**), new features bump the middle one (0.**5**.0).

---

## 9. Problems we've hit, and the fixes

| Symptom | Cause | Fix |
|---|---|---|
| Rust/installer build fails with *"An Application Control policy has blocked this file"* | Smart App Control is on | Turn SAC off (permanently) in Windows Security |
| PowerShell doesn't know `cargo` | PATH lacks `%USERPROFILE%\.cargo\bin` | Open a new terminal, or add it to the session's PATH |
| Popup says "Respon kosong (HTTP 204)" | Next month has no schedule yet | Handled now (see item 1 in section 3) |
| Task times 7 hours off | `dueDateUtc` missing its `Z` | `utc()` helper |
| Data stops updating after reloading the extension | The session-storage token got cleared | Open BINUSMaya and press F5 |
| Popup shows "app widget tidak menyala" | App not running, or another process holds the port | Start the app and make sure only one copy runs |
| Tray icon missing | Hidden in the `^` overflow | Settings → Personalization → Taskbar → Other system tray icons |
| Grey square / classic title bar | Experiments with acrylic and `SetWindowRgn` | Dropped in favour of wallpaper-based glass |
| Resize animation stutters | CSS `filter: blur()` recalculated every frame | Blur once on a canvas (`buildWall`) |
| One blank frame, or the card jumping left, when resizing | Native window resize (WebView2 repaint) | Fixed-size window plus click-through (0.4.0) |
| Widget drawn twice / looks odd | Two app processes (autostart plus a manual launch) | Quit from the tray and run a single copy |

---

## 10. Ideas and open work

- ~~Submission status for non-forum tasks~~: done in 0.3.0.
- The WebView2 GPU process swings between roughly 120 and 800 MB depending on what else the system is doing. It isn't a leak (investigated December 2026), and a stress test that toggled click-through twice a second for a minute ruled that out as the cause. Not yet tried: shrinking `#wall` from monitor size to window size with `background-position`. Measure while the laptop sits idle.
- A clear-data button in the extension popup, for when the bad data comes from the extension itself.
- Forums you've already replied to aren't remembered the way assignments are, so they're rechecked every refresh and eat into the 10-request budget.
- The "open" link for non-forum tasks is still `null`; the page URL format isn't known yet (find it in DevTools, don't guess).
- A toggle to show `Event` items (see the `shortcut:` comment in `normalize`).
- The extension popup is still in Indonesian while the widget is in English.
- Auto-update via the Tauri updater plugin needs hosted releases and a signing key; worth it once more people use the widget.
- Code-signing the installer would get rid of the SmartScreen warning.
- The executable is still called `app.exe` (template default); the maintainer chose to keep it.
