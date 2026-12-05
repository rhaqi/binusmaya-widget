# Development notes: BINUSMaya Widget

Technical notes for anyone (people or AI assistants) changing this project. [SPEC.md](SPEC.md) holds the original design; this file records how things actually ended up after building and testing, including every place where reality didn't match the spec.

Current version: **0.8.0** (December 2026). History: 0.1.0 first release · 0.3.0 submission status for non-forum tasks · 0.4.0 macOS-style size buttons and resize animation · 0.4.1 "Clear data" button · 0.4.2 English extension popup, code comments and docs · 0.5.0 forums with no deadline · 0.6.0 task summaries · 0.7.0 month calendar · 0.8.0 redesign (type colours, nickname, Small carousel, wide Large, pop animations, widget scale, live wallpaper). 0.5.0 to 0.7.0 were built and tested but only shipped as part of 0.8.0.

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
| `extension/manifest.json` | Permissions: `webRequest`, `storage`, `alarms`, `declarativeNetRequestWithHostAccess`, plus the BINUSMaya hosts and 127.0.0.1 |
| `extension/rules.json` | One header rule: sets `Origin: https://lms.binus.ac.id` on the forum thread-list request (see section 3) |
| `extension/background.js` | Records the request, fetches the schedule, lists forum threads, checks forum/assignment status and summaries, normalizes, pushes to the app |
| `extension/popup.html/.js` | Diagnostic popup: status, Refresh button, class/task tables, raw JSON |
| `app/src-tauri/src/lib.rs` | Local server, cache, fixed window and page zoom, click-through, settings (size, nickname, Small page, scale), typing focus, wallpaper, tray |
| `app/src-tauri/tauri.conf.json` | Window (frameless, transparent, behind other apps, no taskbar entry), version, NSIS bundle |
| `app/src-tauri/capabilities/default.json` | JS → Tauri permissions (core, opener, notification) |
| `app/src/index.html` | Widget markup |
| `app/src/main.js` | Rendering (S carousel, M accordion, L two columns), calendar, weekly chart, notifications, hidden tasks, nickname, wallpaper glass, bright-wallpaper detection, size/scale animations |
| `app/src/styles.css` | Liquid-glass look, the S/M/L layouts and the animations |
| `scripts/release.ps1` | Bumps the version, builds the installer, zips the extension into `dist/<version>/` |
| `README.md` | Install and usage guide for end users |

---

## 3. BINUSMaya APIs in use (read-only)

| Purpose | Request |
|---|---|
| Schedule and tasks for one month | `POST https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/{Y}-{M}-1`, with body and headers **copied from the page's own request** |
| Forum reply status | `GET https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/{classId}/Thread/{threadId}?originMultiClassId=null`, same headers **minus** Content-Type |
| Non-forum task status (since 0.3.0) | `GET https://apim-bm7-assessment-prod.azure-api.net/func-bm7-assessment-prod/Assessment/ClassId/{classId}/ClassSessionContent/{classSessionContentId}/Opening/Platform/Web`, same headers minus Content-Type; `classId` and `classSessionContentId` come from `customParam` |

| Forum threads of one class session (since 0.5.0) | `POST https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Thread/Class/{classId}/Session/{classSessionId}/Paging/{page}`, body `{"TotalDataPerPage": 10}`, same headers as the schedule; read-only even though it's a POST (the forum page sends it to list threads) |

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

7. **Forums with no deadline never show up in the schedule** (found in 0.5.0). They have `isAssessment: false` and a `dateEnd` in the year `0001`, so `Schedule/Month-v1` skips them. They're found through the thread-list endpoint above:
   - `classId` and `classSessionId` come from `customParam` on the schedule's **class** items (Onsite/Online, `assessmentActivity: null`).
   - Response: `{ totalData, index, datas: [...] }`. Each thread has `threadId, threadTitle, authorRole, isAssessment, dateEnd, firstResponseDate`. The list already carries `firstResponseDate`, so reply status needs no detail call.
   - Kept: `authorRole == "Instructor"`, `isAssessment == false`, `dateEnd` in year 0001. Deadline forums come from the schedule as before (deduplicated by `threadId`).
   - **The server answers `200` with an empty body unless `Origin` is `https://lms.binus.ac.id`.** A POST from the extension carries `chrome-extension://…`, and scripts can't change that header, so `rules.json` (declarativeNetRequest) rewrites it for this one URL pattern only. GET requests send no Origin, which is why the other forum and assessment calls never hit this.
   - Don't confuse it with `Comment/PagingV20221122/{page}`, which the thread page uses for the comments inside one thread.

8. **Task text for summaries** (0.6.0) comes from the same detail calls: `instructions.instructionDescription` for assignments (HTML, can be ~74 kB with inline styles and base64 images; `instructions.attachment` lists files) and `threadContentText` for forum threads. The extension strips it to plain text with regexes (the service worker has no `DOMParser`), keeps ~180 characters cut at a word, and stores only that in `chrome.storage.local.summaries` per task ID; the HTML is never stored or sent. An empty summary is stored as `""` so it isn't fetched again. The attachment's file-name field isn't confirmed: the popup lists its field names if none of `fileName/name/title/originalFileName` is there.

Per refresh, the extension makes 2 schedule calls plus at most **10 detail calls** shared between forums and assignments: nearest deadline first, future deadlines only, 300 ms apart (`MAX_DETAIL` in `checkDetails`). The popup shows where each status came from (`checked: …`, `remembered (done)`, `failed HTTP …`, `not checked`), and when a response can't be parsed it lists the **field names only** to help with debugging. On top of that come at most **12 thread-list calls** (`MAX_LISTS`, counted separately): sessions that started in the last 14 days, newest first, 300 ms apart. Sessions where every instructor thread is replied are skipped unless they started in the last 2 days, since lecturers can add threads. Sessions and their threads are stored in `chrome.storage.local.forumSessions` (IDs, titles, status; no token), so last month's sessions keep working after the schedule drops them. Replied forum thread IDs, deadline forums included, go into `doneThreads` and aren't rechecked. Detail calls left over after the status checks fetch summaries for tasks that don't have one yet. Refreshes run on a 30-minute alarm (the maintainer's choice) and whenever BINUSMaya loads, provided the last success was more than 5 minutes ago.

---

## 4. Extension → app payload

`POST /ingest` (JSON, max 1 MB):

```json
{
  "status": "ok",              // ok | needsLogin | error
  "fetchedAt": "ISO-8601",
  "classes": [{ "id", "course", "start", "end", "mode", "location", "cancelled" }],
  "tasks":   [{ "id", "title", "course", "kind", "dueUtc", "done", "url", "summary" }]
}
```

- `start`/`end` carry a `+07:00` offset; `dueUtc` ends in `Z`, or is `null` for a forum with no deadline (since 0.5.0).
- No-deadline forums also carry `doneAt`: when the reply was first seen (ISO), or `null`.
- `summary` is plain text (≤ ~180 characters) or `null`. The widget only ever renders it with `textContent`.
- `kind` is `forum` or `project` (every non-forum task counts as `project`), `mode` is `F2F` or `Online`, and `done` is `true`, `false` or `null`.
- Sending just `{ "status": "needsLogin" }` makes the app **merge** that status into the existing cache, so the old data stays on screen with an "Open BINUSMaya to refresh" note.
- The app rejects any Origin other than `chrome-extension://` (403), bodies over 1 MB (413), and broken JSON, a missing `status` or an `ok` without arrays (400).

---

## 5. Tauri app details

- **Port:** `127.0.0.1:47821`, defined as `ADDR` in `lib.rs` and `APP_URL` in `background.js`. Change both together.
- **Storage** (`%APPDATA%\id.binusmaya.widget\`): `cache.json` holds the latest data and gets written atomically; `settings.json` holds `size`, `nickname` (≤ 24 characters, never sent anywhere), `nicknameSkipped`, `smallPage` and `scaleCap`. Every write merges keys (`update_settings`), so no setting wipes another.
- **WebView localStorage:** `hiddenTasks`, and `notified` so notifications don't repeat.
- **Position:** locked to the top-right, 16 px from the edge of the work area, and snapped back if the window moves or the display scale changes.
- **Card sizes** live in `SIZES` (`lib.rs`) and `DIM` (`main.js`), and **the two must stay in sync**: S 230×230 (radius 24), M 460×340 (28), L 680×600 (30). Rows per size: `ROWS` in `main.js`. On a small screen `place()` shrinks the window to the work area and `fitLarge()` shrinks L to match.
- **The window never changes size.** Since 0.4.0 it's a fixed, transparent `WIN_W×WIN_H` (700×640 since 0.8.0) with the glass card pinned to its top-right corner, and switching between S/M/L only animates the card in CSS. A screen recording showed why: every native window resize produced **one blank frame or a card jumping sideways** while WebView2 repainted. `WIN_W/WIN_H` has to fit the Large card plus the spring overshoot (about 3%).
- **Widget scale** (tray → Settings → Scale; 0.8.0): *Auto* follows the Windows scale up to 125% and stays at 125% above it; *100%* and *125%* are fixed. The page is always zoomed (`set_zoom`) so 1 CSS px = `MAP` (1.25) physical px whatever Windows uses, and the chosen scale is a CSS `transform: scale(k)` on the card around its top-right corner, with `k = widget_scale()` (e.g. 0.8 for 100%). `#wall` gets `scale(1/k)` around the same point so the glass stays lined up, and `set_hit_rect` receives the box already multiplied by `k`. The first version resized the window instead, and glitched exactly like the old S/M/L resize.
- **Click-through** (`watch_cursor` in `lib.rs`): the transparent part of the window would otherwise swallow clicks, so a thread checks the cursor every 40 ms with `GetCursorPos` and calls `set_ignore_cursor_events(true)` whenever it's outside the card, letting the click fall through to the desktop. JS reports the card's box with the `set_hit_rect` command (during an animation, the union of the old and new sizes). The right-click "Hide" menu stays clamped inside the card. When the cursor leaves the card the thread also emits `cursor-left`, because once clicks pass through the page may never get its `mouseleave` (that left Medium's hover detail stuck open).
- **Traffic-light buttons** (left of the date): red S, yellow M, green L. The active one is fully coloured and the rest are dimmed; no letters or tooltips (the maintainer's choice), only `aria-label`s. On S they shrink, float in the corner and only appear on hover. A click calls `changeSize()`, which calls `set_size` to save `settings.json` and update the tray checkmarks. The tray's Size menu emits `size-requested` and triggers the same animation.
- **Resize animation** (`changeSize` in `main.js`): the old boxes **pop out** (`.popout`), the card does a 2% squish through width/height (a transform would drag the glass along), then springs to its new size over 450 ms with `cubic-bezier(.3,1.3,.5,1)` while the new boxes **pop in** one after another from the left (`.popin`): header, Next, Today/calendar, chart, the Tasks capsule, then each task row 80 ms apart. The order is the CSS variable `--d`; a plain `animation-delay` gets overridden by the `:is()` shorthand rule (that bug made everything pop at once). Clicks during the animation get ignored. With `prefers-reduced-motion` (Windows "Animation effects" off) everything is instant. Don't wait on `requestAnimationFrame`: it stops firing while the widget is hidden, and the animation would hang.
- **Animation performance:** during a switch the content is one GPU layer (`.g.anim .content { will-change }`), `.content` has `contain: layout paint`, and the glass rim (masked gradient) and the 18 px inner glow are swapped for a 1 px edge. Each of these removed part of the stutter the long Large task list caused.
- **Clear data** (trash icon in the Large header since 0.8.0): the first click turns it red with "Click again to clear" for 3 seconds, and the second calls `clear_cache` (deletes `cache.json`) and empties the `hiddenTasks` and `notified` localStorage keys. Settings survive. It doesn't touch the **extension's** data, so the widget refills on the next extension refresh.
- **Small** (0.8.0) is a three-page carousel (`renderSmall`): greeting with the nickname (or a slang greeting picked per day from `SLANG`) and the next class; unfinished tasks per type as bars plus the two closest deadlines; this month with dots. ‹ ›, horizontal touchpad scroll or a 40 px mouse drag switch pages; the page is saved as `smallPage`. In S the header is `position: absolute`, otherwise the pop animation's transform makes it the dots' containing block and they jump.
- **Medium:** hovering a task for 600 ms opens its details in place (accordion: summary plus "course · due · status"), with iOS-style easing (`--ios`). If the open detail doesn't fit the free space under the list, the card grows by exactly the shortfall (`growM`, capped at the Large height) and shrinks back with the same curve and timing when it closes.
- **Large** (0.8.0): two columns, Next + month calendar + weekly class-hours chart (SVG, hidden when the column runs out of height) on the left, every task with its details on the right, scrollable (scroll position survives the 30 s re-render). Rows that come into view for the first time pop in (`IntersectionObserver`).
- **Calendar dots** (S page 3 and L): grey = a class (cancelled ones left out), type colour = an unfinished deadline. Hover or click a day in L for its classes and deadlines.
- **Type colours:** aqua `#6FE3D6` no-deadline forum, lavender `#B9A6FF` deadline forum, peach `#FFB38A` assignment. Urgency colours (red < 1 day, yellow < 3 days) stay on the time-left text.
- **Nickname** (0.8.0): asked on first run (or tray → Settings → Nickname…). The widget sits behind other windows and lets clicks through, so while the field is in use `begin_typing` brings it to the front with keyboard focus and `end_typing` sends it back (✓, Esc, Skip, clicking elsewhere, or 30 s idle).
- **Stale data:** in S the "Open BINUSMaya…" note doesn't fit, so the date turns yellow and carries it as a tooltip.
- **Layering:** `alwaysOnBottom`, behind other apps. The tray's "Always on top" flips it. Win+D still hides the widget, and the maintainer decided to accept that.
- **Glass effect:** Windows acrylic was dropped because it left a grey square behind the rounded corners. The app reads the real wallpaper through the `IDesktopWallpaper` COM interface (per monitor, follows slideshows; path + modified time checked every 2 seconds, the image only reloads when it changed, and the old glass cross-fades out over 0.8 s in `#wallOld`), **blurs it once on a canvas** (`buildWall`, at 0.25× resolution with clamped edges so the blur doesn't darken at the monitor border), and sets the result as a plain image on `#wall`, anchored to the **right edge** of the window so it stays aligned during animations. An earlier version used CSS `filter: blur()` on a monitor-sized element, which recalculated every frame and caused stutter.
- **Bright wallpapers:** `updateTone()` takes the 80th-percentile brightness of the wallpaper **under the card** and sets the CSS variable `--dim` (max 0.22) and the `.bright` class, which strengthens text shadows and turns grey text white.
- **Autostart** only applies to release builds (the installer), not to `cargo run` or debug builds.
- **Notifications** fire once at 24 hours and once at 3 hours before each deadline. A no-deadline forum gets one "New forum: …" notification the first time it appears (bundled into one when more than two arrive together, e.g. on first install).
- **No-deadline forums** (since 0.5.0) sit below the deadline tasks after a thin divider: ✗ in soft yellow = not replied, dimmed ✓ = replied (hidden automatically 3 days after `doneAt`), `?` = status unknown. Unreplied ones count toward "active tasks". When rows run short, unfinished items get them first, so finished deadline tasks can't push out unreplied forums.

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
   powershell -ExecutionPolicy Bypass -File .\scripts\release.ps1 -Version 0.5.0
   ```
   The script bumps the version in `tauri.conf.json`, `package.json`, `Cargo.toml` and `manifest.json`, builds the installer, and fills `dist\0.5.0\` with the installer, `extension.zip` and `README.md`.
3. Commit and push, then attach the installer and `extension.zip` to a GitHub release (`gh release create`).
4. Users quit from the tray and run the new installer (no uninstall, data stays). For the extension they replace the folder, hit ↻ and press F5 on BINUSMaya.

Versioning: small fixes bump the last number (0.4.**2**), new features bump the middle one (0.**5**.0).

---

## 9. Problems we've hit, and the fixes

| Symptom | Cause | Fix |
|---|---|---|
| Rust/installer build fails with *"An Application Control policy has blocked this file"* | Smart App Control is on | Turn SAC off (permanently) in Windows Security |
| PowerShell doesn't know `cargo` | PATH lacks `%USERPROFILE%\.cargo\bin` | Open a new terminal, or add it to the session's PATH |
| Popup error about an empty response (HTTP 204) | Next month has no schedule yet | Handled now (see item 1 in section 3) |
| Task times 7 hours off | `dueDateUtc` missing its `Z` | `utc()` helper |
| Data stops updating after reloading the extension | The session-storage token got cleared | Open BINUSMaya and press F5 |
| Popup shows "widget app is not running" | App not running, or another process holds the port (the app's server gives up silently if port 47821 is taken) | Start the app and make sure only one copy runs. To check: open `http://127.0.0.1:47821/ingest` in the browser (a "not found" page means the app's server is up; "can't be reached" means it isn't), or run `Test-NetConnection 127.0.0.1 -Port 47821`. The extension only sends after a refresh, so press **Refresh now** in the popup once the app is up |
| "Windows protected your PC" when running the installer | The installer isn't code-signed | **More info → Run anyway**. With Smart App Control on, Windows blocks it outright |
| Tray icon missing | Hidden in the `^` overflow | Settings → Personalization → Taskbar → Other system tray icons |
| Grey square / classic title bar | Experiments with acrylic and `SetWindowRgn` | Dropped in favour of wallpaper-based glass |
| Resize animation stutters | CSS `filter: blur()` recalculated every frame | Blur once on a canvas (`buildWall`) |
| One blank frame, or the card jumping left, when resizing | Native window resize (WebView2 repaint) | Fixed-size window plus click-through (0.4.0) |
| Popup: "Forum list failed: HTTP 200, empty body" | The thread-list server ignores requests whose Origin isn't lms.binus.ac.id | `rules.json` header rule (0.5.0); if it shows again, check that the extension loaded `rules.json` |
| Extension won't load: "rules.json: invalid escape" | A lone `\` in the JSON regex | Write regex dots as `[.]` |
| Widget drawn twice / looks odd | Two app processes (autostart plus a manual launch) | Quit from the tray and run a single copy |

---

## 10. Where the project stands (December 2026)

- **Public on GitHub** as `raihanirsyad2008-droid/binusmaya-widget` (MIT). Releases 0.4.1, 0.4.2 and 0.8.0 are published as **Early Access** prereleases with the installer and `extension.zip` attached.
- **Everything in SPEC.md is built**, plus the extras listed in the version history at the top: assignment status, S/M/L buttons with animation, the fixed window with click-through, wallpaper glass with bright-wallpaper handling, and "Clear data".
- **0.5.0–0.8.0** were developed in one stretch with a debug build per step (no separate releases): no-deadline forums, summaries, calendar, then the redesign. The maintainer tested each step on their own laptop at 125% scale.
- **Not checked yet:** a bright wallpaper with the new elements, Windows scale 150%, "Animation effects" off, and GPU memory before vs after the wider Large card.
- **First test on someone else's laptop** (a friend on Chrome, 0.4.2): install worked after getting past SmartScreen. At first the popup said "widget app is not running"; after troubleshooting it worked. Section 9 has the checks to run if that happens again.
- **Tested on only a handful of Windows 11 laptops** so far, which is why it's still labelled Early Access. Leaving that label off needs more people using it without trouble, and ideally a signed installer.

---

## 11. Ideas and open work

- A few small bugs the maintainer noticed in 0.8.0 and left for later (not written down yet).
- A redesigned extension popup (planned next).
- The extension sends to the widget only once per refresh (every 30 minutes). If the widget starts after the extension, the data shows up only on the next cycle unless you press Refresh. A short retry while the widget is unreachable would fix that.

- ~~Submission status for non-forum tasks~~: done in 0.3.0.
- The WebView2 GPU process swings between roughly 120 and 800 MB depending on what else the system is doing. It isn't a leak (investigated December 2026), and a stress test that toggled click-through twice a second for a minute ruled that out as the cause. Not yet tried: shrinking `#wall` from monitor size to window size with `background-position`. Measure while the laptop sits idle.
- A clear-data button in the extension popup, for when the bad data comes from the extension itself.
- ~~Replied forums rechecked every refresh~~: remembered in `doneThreads` since 0.5.0.
- No-deadline forums from sessions older than 14 days drop off, even if never replied.
- A session with no instructor thread yet counts as "all replied"; a thread added more than 2 days after the session starts won't be noticed.
- The "open" link for non-forum tasks is still `null`; the page URL format isn't known yet (find it in DevTools, don't guess).
- A toggle to show `Event` items (see the `shortcut:` comment in `normalize`).
- Auto-update via the Tauri updater plugin needs hosted releases and a signing key; worth it once more people use the widget.
- Code-signing the installer would get rid of the SmartScreen warning.
- The executable is still called `app.exe` (template default); the maintainer chose to keep it.
