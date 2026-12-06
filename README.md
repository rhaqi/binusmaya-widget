# BINUSMaya Widget

A small desktop widget for Windows 11 that sits in the top-right corner of your screen and shows today's classes, the next one coming up, and every task or forum thread from BINUSMaya that isn't past its deadline yet.

> **Unofficial.** BINUS doesn't make or endorse this project. It only reads your own account's data and never changes anything on BINUSMaya.

It comes in two parts. A Chrome/Edge/Firefox **extension** pulls your schedule from BINUSMaya using the session you're already logged into, and a Windows **app** draws it on the desktop.

## Install

### 1. Extension

**Chrome / Edge**
1. Unzip `extension.zip` into a folder you won't move or delete later (for example `Documents\binusmaya-extension`).
2. Open `chrome://extensions` (on Edge: `edge://extensions`).
3. Turn on **Developer mode**, click **Load unpacked** and pick that folder.

**Firefox**
1. Unzip `extension-firefox.zip` into a folder (or use `dist\<version>\extension-firefox` if building from source).
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `manifest.json` inside that folder (for permanent unsigned loading, use Firefox Developer Edition / Nightly with `xpinstall.signatures.required` set to `false` in `about:config`).

### 2. Widget app

1. If an older version is running, quit it first (right-click the tray icon → **Quit**).
2. Run `BINUSMaya-Widget_x.y.z_x64-setup.exe`.
3. Windows will probably say **"Windows protected your PC"** because the installer isn't code-signed yet. Click **More info → Run anyway**.
   - With **Smart App Control** turned on, Windows blocks the installer outright and gives you no way past it. Turning SAC off can't be undone without resetting Windows, so that call is yours.
4. The widget shows up right away and starts with Windows from then on.

## Using it

Open **https://lms.binus.ac.id**, log in as usual and visit the schedule page once; the widget fills in a few seconds later. While your browser stays open, the extension refreshes the data every 30 minutes. If the widget says **"Open BINUSMaya to refresh"**, your login session has expired, so open BINUSMaya again and press F5.

- The **red / yellow / green dots** in the top-left corner switch between Small, Medium and Large. On Small they only appear when you hover over the widget.
  - **Small** is three pages you can swipe (touchpad, mouse drag or ‹ ›): a greeting with your next class, your open tasks by type, and this month.
  - **Medium** shows today and your tasks. Rest the cursor on a task and its details open underneath.
  - **Large** is two columns: next class, a month calendar and your weekly class hours on the left, every task with its details on the right (scrollable).
- Dot colours tell the task type: aqua for forums without a deadline, lavender for forums with one, peach for assignments. The time left turns yellow, then red, as the deadline gets close.
- Forums your lecturer opened without a deadline show up under the other tasks with ✗ until you reply.
- Clicking a task opens its page on BINUSMaya, when a link is available.
- Right-click a task and choose **Hide** once you've finished it.
- The **trash icon** (top-right, Large size) wipes the widget's saved data in case it ever looks broken. Click it twice to confirm; everything comes back the next time BINUSMaya loads.
- You'll get a Windows notification 24 hours and again 3 hours before a deadline, and once when a new no-deadline forum appears.
- The glass follows your wallpaper, and switches within a few seconds when you change it.

The tray icon menu has *Show / Hide*, *Refresh*, *Unhide hidden tasks*, *Always on top*, the three sizes, *Settings* (your nickname, and the widget's scale: Auto, 100% or 125%) and *Quit*. Can't find the icon? Go to **Settings → Personalization → Taskbar → Other system tray icons** and switch it on.

## Limitations

The extension checks the submission status of forums and regular assignments alike, but only for the 10 tasks with the nearest deadlines on each refresh (finished ones are remembered and not checked again). Forums without a deadline are looked up in the class sessions of the last 14 days. When it can't read a status, the task stays on the list and you can hide it yourself.

**Win+D** hides the widget along with everything else; it comes back once you click the desktop or switch apps. Data also only updates while your browser is open and your BINUSMaya session is still valid.

## Privacy

Your login token never gets written to disk or to a log, and it's never sent anywhere except the BINUSMaya API. The extension passes the finished schedule to the widget over `127.0.0.1` on your own machine, so nothing goes out to the internet, and it only calls read-only endpoints.

## Updating

Quit the widget from the tray and run the new installer; there's no need to uninstall, and your settings stay. For the extension, replace the folder's contents, hit ↻ on its card in `chrome://extensions`, then open BINUSMaya and press F5.

## Uninstalling

Remove the widget from **Settings → Apps → Installed apps → BINUSMaya Widget → Uninstall**, and the extension with **Remove** in `chrome://extensions`.

## Building from source

You'll need Node.js, Rust and the Visual Studio Build Tools (C++ workload).

```powershell
cd app
npm install
npm run tauri build
```

The installer ends up in `app/src-tauri/target/release/bundle/nsis/`. Technical notes for contributors live in [DEVELOPMENT.md](DEVELOPMENT.md).

## License

MIT, see [LICENSE](LICENSE).
