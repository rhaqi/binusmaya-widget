# SPEC: BINUSMaya Desktop Widget (Windows 11)

The original handoff document written for Claude Code before any code existed. Read all of it, then work through **Build order** at the end. For what actually got built (and where it differs from this plan), see [DEVELOPMENT.md](DEVELOPMENT.md).

## 1. Goal

A small (460×340 px) desktop widget in an **iOS liquid glass** style that always sits on the Windows 11 desktop and shows:
- today's **classes** and the next one
- **tasks and forums** you haven't done yet, sorted by nearest deadline
- **Windows notifications** as deadlines approach

Data source: BINUSMaya's internal API (`lms.binus.ac.id`), fetched with the user's own login session through a browser extension.

## 2. Architecture

```
Chrome/Edge (user logged in to lms.binus.ac.id)
  └─ Extension (Manifest V3)
       1. Records the headers + body of the real schedule request sent by the BINUSMaya site
       2. Every 30 minutes: replays the schedule request (this month + next month)
       3. For unfinished Forum-sourced tasks: fetches the thread detail
       4. Normalizes → POSTs JSON to http://127.0.0.1:47821/ingest
                                   │
Tauri v2 app (Windows)  ◀──────────┘
  ├─ Local HTTP server (127.0.0.1 only) receiving /ingest
  ├─ Cache saved as a JSON file in the app data dir
  ├─ Widget UI (vanilla HTML/CSS/JS, no framework)
  ├─ Tray icon, notifications, autostart
  └─ Transparent, borderless window with an Acrylic effect
```

Folder layout:
```
binusmaya-widget/
├── SPEC.md
├── extension/
│   ├── manifest.json
│   ├── background.js
│   └── popup.html / popup.js   (Refresh button + last status)
└── app/                        (Tauri v2 project)
    ├── src/                    (index.html, style.css, main.js)
    └── src-tauri/
```

## 3. BINUSMaya API (from DevTools investigation)

Everything gets called from the `https://lms.binus.ac.id` origin, and CORS already allows it.

### 3.1 Schedule + tasks (one endpoint)

```
POST https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/{YYYY}-{M}-1
```
- Example: `.../Month-v1/2026-12-1` (month **without** a leading zero).
- Headers the site sends: `Authorization: Bearer <JWT>`, `Academiccareer`, `Institution`, `Roid`, `Roleid`, `Rolename`, `Content-Type: application/json`, `Accept`.
- Body: `{ "roleActivity": [ { ...student role data... } ] }`. There may be other fields, so don't rebuild it; **reuse the recorded original body**.

Response: one entry per day:
```json
[ { "dateStart": "2026-12-01T18:14:18", "Schedule": [ {item}, {item} ] }, ... ]
```

Fields that matter in each `item`:

| Field | Example | Meaning |
|---|---|---|
| `scheduleId` | uuid | unique item ID (used for dedup) |
| `title` | "XXX1 - LEC" | class code + component |
| `content` | "Example Course A" | course name |
| `dateStart` / `dateEnd` | "2026-12-01T09:20:00" | local time (WIB, no offset) |
| `scheduleType` | "Onsite", "Project", … | type |
| `assessmentActivity` | null / "THEORY: FINAL PROJECT" | **filled in = it's a task** |
| `deliveryModeDesc` | "Face To Face" / online | class mode |
| `location` | "Room - 101" / null | room |
| `isCancelled` | false | class cancelled |
| `customParam` | object | extra detail (below) |

`customParam` on a task item:

| Field | Example | Meaning |
|---|---|---|
| `assessmentId` | uuid | assessment ID |
| `assessmentSource` | "Forum" | where the task lives; "Forum" = a forum thread |
| `title` | "Example Forum Thread" | **task title to display** |
| `dueDate` | "2026-12-01T23:30:00" | deadline (local) |
| `dueDateUtc` | "2026-12-01T16:30:00Z" | deadline in UTC; **use this for time math** |
| `classId` | uuid | class ID (= `forumId` in the forum API) |
| `threadId` | uuid | forum thread ID (when the source is Forum) |
| `courseCode` / `courseTitleEn` | "COMP0000000" / "Example Course A" | course |
| `sessionNumber` | "18" | session number |
| `progress` | "0" | **don't use** (stays 0 even after replying) |

Other items can be campus events (e.g. "Binus Festival"). Show events only when a `showEvents` setting is on (off by default).

**Watch out:** the same task repeats on every day between its `dateStart` and `dateEnd`. Always dedup by `customParam.assessmentId` (falling back to `scheduleId`).

### 3.2 Forum thread detail (replied or not)

```
GET https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/{classId}/Thread/{threadId}?originMultiClassId=null
```
Headers: same as the schedule request (at least `Authorization` plus the role headers).

Fields that matter:

| Field | Meaning |
|---|---|
| `threadTitle` | thread title |
| `dateEnd` | deadline |
| `isAssessment` | true = graded forum |
| `threadStatus` | "Open" |
| `firstResponseDate` | **year `0001` = the user HASN'T replied**; a real date means they have |

Verified: an unanswered thread returns `"0001-01-01T00:00:00"`, an answered one something like `"2026-12-01T15:29:02..."`.

### 3.3 Other endpoints spotted (optional, not for v1)

- `POST .../func-bm7-forum-prod/Forum/ActivityCount` → per `classId`: `postActivityCount` (probably the number of new posts).
- `GET .../func-bm7-course-prod/Course/Period/{period}/Component/FYP/Student` → class list (`classId`, `classCode`).

## 4. Extension (Manifest V3)

**Minimum permissions:**
- `host_permissions`: `https://lms.binus.ac.id/*`, `https://func-bm7-schedule-prod.azurewebsites.net/*`, `https://apim-bm7-prod-web.azure-api.net/*`, `http://127.0.0.1:47821/*`
- `permissions`: `webRequest`, `storage`, `alarms`

**Flow:**
1. `chrome.webRequest.onBeforeSendHeaders` (with `extraHeaders`, `requestHeaders`) on `*/api/Schedule/Month-v1/*` → store the relevant headers (Authorization plus the role headers).
2. `chrome.webRequest.onBeforeRequest` (with `requestBody`) on the same URL → store the original body (decode the `raw` bytes into a JSON string).
3. Keep both in `chrome.storage.session` (**not** `local`) so the token disappears when the browser closes.
4. Once the first recording arrives, and then on a 30-minute `chrome.alarms` timer:
   - fetch this month and next month (`Month-v1/{Y}-{M}-1`) with the recorded headers and body
   - parse (section 5), then for each Forum task whose deadline hasn't passed → GET the thread detail (at most ~10 requests per cycle, with a short pause between them)
   - POST the result to `http://127.0.0.1:47821/ingest`
5. On **401/403** → mark `needsLogin` and stop fetching until a new recording comes in (the user opens BINUSMaya again). Send that status to the app so the widget can say "Open BINUSMaya to refresh".
6. If the app isn't running (the localhost POST fails) → keep the last payload and retry on the next cycle.
7. Popup: status (time of last success / login needed) plus a **Refresh now** button.

If `onBeforeRequest` can't read the body (for instance when it's sent as a stream), fall back to a content script on `lms.binus.ac.id` that fetches from the page context. Use whichever works and explain the choice in a comment.

## 5. Data normalization

Payload sent to `/ingest`:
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
      "url": "link to the BINUSMaya page if one can be built, else null" }
  ]
}
```

Rules:
- **Class** = an item with `assessmentActivity == null` that isn't an event.
- **Task** = an item with `assessmentActivity != null`, deduped per `assessmentId`.
- `kind = "forum"` when `customParam.assessmentSource == "Forum"`, otherwise `"project"`.
- `done`: forums take it from `firstResponseDate` (year 0001 → `false`, anything else → `true`); non-forum tasks get `null` because upload status isn't known yet.
- Never put the token, headers or request body in the payload.

## 6. Tauri v2 app

- **Local server:** listen on `127.0.0.1:47821` **only**, with a `POST /ingest` endpoint. Validate the JSON shape and reject payloads over 1 MB. Check that `Origin` is `chrome-extension://<id>` or empty (optional; do it if it's easy).
- **Cache:** save the last payload to `app_data_dir/cache.json` and load it at startup so the widget fills in immediately.
- **Window:** 460×340, `decorations: false`, `transparent: true`, `skipTaskbar: true`, `resizable: false`, draggable (header = `data-tauri-drag-region`), remembers its last position.
- **Glass effect:** use Tauri's `windowEffects` with `acrylic` (Windows 11). CSS `backdrop-filter` can't blur the desktop.
- **Tray:** Show/Hide, Refresh (UI re-reads the cache), Always on top (toggle), Quit.
- **Autostart:** `tauri-plugin-autostart`, on by default.
- **Notifications** (`tauri-plugin-notification`): for tasks with `done != true`, notify once at ≤ 24 hours left and once at ≤ 3 hours. Remember which IDs already got a notification so nothing repeats.
- **Clicking an item** opens its `url` in the default browser (`tauri-plugin-opener`), when there is one.
- **Right-clicking a task** → "Hide" (store hidden IDs locally). Handy for upload tasks whose status can't be detected.

## 7. UI design (liquid glass)

460×340, two columns. The mockup in section 9 is the visual reference.

- **Header** (full width): the date, e.g. "Friday, 4 Dec" (20px), with a subtitle like "2 classes · 3 active tasks"; refresh icon and last-update time in the top-right corner.
- **Left column:**
  - **Next / Now** capsule: big time (22px, tabular figures), course name, mode plus "in 40 min". While a class is running the label reads "Now" and the capsule pulses gently.
  - **Today:** today's classes; finished ones are dimmed and get a check mark.
- **Right column:** a **Tasks & forums** capsule with a count. Each row has an urgency dot, a type icon (forum/file), a truncated title and the time left ("6h", "5d"). Forums you've replied to appear dimmed with a check (or drop off when the list is full).
- **Urgency colours:** red under 24 hours, yellow under 3 days, grey for anything later, green for replied.
- **Style:** card radius 28px, capsules 18px; white background at ~14% opacity, 1px white border at ~35%, a thin bright inset line along the top; white text at a few opacity levels; `Segoe UI Variable`; `font-variant-numeric: tabular-nums` for numbers; thin line icons (e.g. Tabler Icons, bundled locally, no CDN).
- **Other states:** "Open BINUSMaya to refresh" (needsLogin), "No data yet" (empty cache), and a "last update: X h ago" label when the data is older than 2 hours.
- Light/dark: for v1 the dark, translucent look from the mockup is enough.

## 8. Security and ethics

- The token **never** gets written to disk or logs, and never goes to any host other than the BINUSMaya API. No `console.log` of headers or tokens.
- The local server binds to `127.0.0.1` only.
- Keep the request rate reasonable: every 30 minutes plus manual refreshes. Only read endpoints (GET, or POST used as a query); **never** call anything that changes data.
- Only the user's own account data.

## 9. Reference mockup (HTML)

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
    <div><div style="font-size:20px;font-weight:500">Friday, 4 Dec</div>
    <div style="font-size:12px;color:rgba(255,255,255,.7)">2 classes · 3 active tasks</div></div>
    <div style="font-size:11px;color:rgba(255,255,255,.65)">⟳ 23:10</div>
  </div>
  <div style="display:flex;flex-direction:column;gap:10px">
    <div class="cap" style="padding:12px 14px">
      <p class="lb">Next</p>
      <div style="font-size:22px;font-weight:500;font-variant-numeric:tabular-nums">13:20</div>
      <div style="font-size:13px">Course B</div>
      <div style="font-size:11px;color:rgba(255,255,255,.7)">Online · in 40 min</div>
    </div>
    <div style="padding:0 4px">
      <p class="lb">Today</p>
      <div class="row" style="opacity:.55"><span class="t">07:20</span>Course C<span class="due">✓</span></div>
      <div class="row" style="opacity:.55"><span class="t">09:20</span>Course C<span class="due">✓</span></div>
    </div>
  </div>
  <div class="cap" style="padding:12px 14px">
    <p class="lb" style="display:flex;justify-content:space-between">Tasks &amp; forums<span>3</span></p>
    <div class="row"><span class="d" style="background:#ff6b6b"></span>Final Project<span class="due" style="color:#ffb4b4">6h</span></div>
    <div class="row"><span class="d" style="background:#ffd166"></span>Forum S21 IA<span class="due">5d</span></div>
    <div class="row"><span class="d" style="background:rgba(255,255,255,.5)"></span>Course B FP<span class="due">7d</span></div>
    <div class="row" style="opacity:.55"><span class="d" style="background:#6be3a1"></span>Forum S18<span class="due">✓</span></div>
  </div>
</div>
```

## 10. Build order

1. **Check prerequisites** on the laptop: Node.js, Rust (`rustup`), Visual Studio Build Tools (C++), WebView2 (built into Windows 11). Help the user install whatever's missing.
2. **Extension first, no app yet:** record headers/body, fetch the schedule, parse, and show the normalized result in the popup/console (without the token). The user loads it via `chrome://extensions` → Developer mode → Load unpacked, then opens BINUSMaya. Check together with the user that the classes and tasks are right.
3. **Forum detail:** add the `firstResponseDate` check; verify with one forum that has a reply and one that doesn't.
4. **Tauri app:** scaffold, `/ingest` server, cache, static UI from cached data.
5. **Connect** the extension to the app and test the whole flow.
6. **Polish:** Acrylic, dragging plus saved position, tray, notifications, autostart, right-click hide.
7. **Build the installer** (`npm run tauri build`) and write a short `README.md` on installing and using it.

After each step, show the user the result before moving on.

## 11. Unknowns (write them down, don't guess)

- Submission status for **non-forum** tasks (file uploads) has no known endpoint yet → `done: null`, and the user can hide those tasks manually.
- The URL format of BINUSMaya task/forum pages for the "open" button → look for it while navigating the site in step 2; until it's found, `url: null`.
- Token lifetime hasn't been measured → handle it through 401/403 (section 4, item 5).
