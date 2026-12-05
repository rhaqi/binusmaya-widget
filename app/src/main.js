const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { openUrl } = window.__TAURI__.opener;
const { sendNotification, isPermissionGranted, requestPermission } = window.__TAURI__.notification;

// Thin line icons (paths from Tabler Icons, MIT), stored locally, no CDN.
const ICON = {
  refresh: '<path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4"/><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"/>',
  forum: '<path d="M3 20l1.3 -3.9c-2.324 -3.437 -1.426 -7.872 2.1 -10.374c3.526 -2.501 8.59 -2.296 11.845 .48c3.255 2.777 3.695 7.266 1.029 10.501c-2.666 3.235 -7.615 4.215 -11.574 2.293l-4.7 1"/>',
  project: '<path d="M14 3v4a1 1 0 0 0 1 1h4"/><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z"/>',
  check: '<path d="M5 12l5 5l10 -10"/>',
};
const icon = name => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.innerHTML = ICON[name];
  return s;
};

const $ = id => document.getElementById(id);
const HOUR = 36e5, DAY = 24 * HOUR;
// Max rows per widget size (S only shows the next class).
const ROWS = { s: { today: 0, tasks: 0 }, m: { today: 4, tasks: 6 }, l: { today: 9, tasks: 14 } };
let size = 'm';
const LOCALE = 'en-GB';
const hm = d => d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayLabel = d => d.toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const sameDay = (a, b) => a.toDateString() === b.toDateString();

// Compact time left: "45m", "6h", "5d".
function left(ms) {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / 6e4))}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}

function urgency(t, now) {
  if (t.done === true) return '#6be3a1';
  const ms = Date.parse(t.dueUtc) - now;
  if (ms < DAY) return '#ff6b6b';
  if (ms < 3 * DAY) return '#ffd166';
  return 'rgba(255,255,255,.5)';
}

function el(tag, cls, ...children) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...children);
  return e;
}

let data = null;
let canNotify = false;
// Stored locally in the webview: IDs of hidden tasks (right-click) and notifications already sent.
const loadSet = key => new Set(JSON.parse(localStorage.getItem(key) ?? '[]'));
const saveSet = (key, set) => localStorage.setItem(key, JSON.stringify([...set]));
const hidden = loadSet('hiddenTasks');
const notified = loadSet('notified');

// Notify once at <= 24 h left and once at <= 3 h (the 3 h one also marks the 24 h one as sent).
function notifyDeadlines(todo, now) {
  if (!canNotify) return;
  let changed = false;
  for (const t of todo) {
    const ms = Date.parse(t.dueUtc) - now;
    const level = ms <= 3 * HOUR ? '3h' : ms <= DAY ? '24h' : null;
    if (!level || notified.has(`${t.id}:${level}`)) continue;
    notified.add(`${t.id}:${level}`);
    if (level === '3h') notified.add(`${t.id}:24h`);
    changed = true;
    sendNotification({ title: `Due in ${left(ms)}: ${t.title}`, body: t.course });
  }
  if (changed) saveSet('notified', notified);
}

function showMenu(x, y, id) {
  const m = $('ctx');
  // Keep it inside the card: clicks outside the card fall through to the desktop, so a menu there couldn't be clicked.
  const r = card.getBoundingClientRect();
  m.style.left = `${Math.max(r.left, Math.min(x, r.right - 90))}px`;
  m.style.top = `${Math.min(y, r.bottom - 36)}px`;
  m.hidden = false;
  m.onclick = () => { hidden.add(id); saveSet('hiddenTasks', hidden); m.hidden = true; render(); };
}

function render() {
  const now = new Date();
  $('date').textContent = now.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'short' });

  if (!data) {
    $('sub').textContent = 'No data yet';
    $('updated').textContent = '';
    $('note').textContent = 'Open BINUSMaya in your browser';
    $('nextLabel').textContent = 'Next';
    $('nextTime').textContent = '--:--';
    $('nextCourse').textContent = 'No data yet';
    $('nextSub').textContent = '';
    $('todayList').replaceChildren(el('div', 'empty', 'No data yet'));
    $('taskList').replaceChildren(el('div', 'empty', 'No data yet'));
    $('taskCount').textContent = '';
    return;
  }

  const classes = data.classes.map(c => ({ ...c, s: new Date(c.start), e: new Date(c.end) }));
  const today = classes.filter(c => sameDay(c.s, now));
  const current = classes.find(c => !c.cancelled && c.s <= now && now < c.e);
  const next = current ?? classes.find(c => !c.cancelled && c.s > now);

  // Next / Now capsule
  $('next').classList.toggle('now', !!current);
  $('nextLabel').textContent = current ? 'Now' : 'Next';
  if (next) {
    const ms = next.s - now;
    const when = current ? `until ${hm(next.e)}`
      : ms < HOUR ? `in ${Math.max(1, Math.round(ms / 6e4))} min`
      : sameDay(next.s, now) ? `in ${Math.floor(ms / HOUR)} h`
      : dayLabel(next.s);
    $('nextTime').textContent = hm(next.s);
    $('nextCourse').textContent = next.course;
    $('nextSub').textContent = `${next.mode === 'F2F' ? next.location ?? 'F2F' : 'Online'} · ${when}`;
  } else {
    $('nextTime').textContent = '--:--';
    $('nextCourse').textContent = 'No upcoming classes';
    $('nextSub').textContent = '';
  }

  // Today
  $('todayList').replaceChildren(...(today.length
    ? today.slice(0, ROWS[size].today).map(c => {
        const past = c.e <= now;
        return el('div', `row${past || c.cancelled ? ' dim' : ''}`,
          el('span', 't', hm(c.s)), el('span', 'name', c.course),
          el('span', 'due', c.cancelled ? 'cancelled' : past ? icon('check') : ''));
      })
    : [el('div', 'empty', 'No classes today')]));

  // Tasks & forums: only future deadlines; finished ones go last and drop off first when the list is full.
  const active = data.tasks.filter(t => Date.parse(t.dueUtc) > now && !hidden.has(t.id));
  const todo = active.filter(t => t.done !== true);
  const done = active.filter(t => t.done === true);
  const shown = [...todo, ...done].slice(0, ROWS[size].tasks);
  $('taskCount').textContent = todo.length;
  $('taskList').replaceChildren(...(shown.length
    ? shown.map(t => {
        const row = el('div', `row${t.done === true ? ' dim' : ''}${t.url ? ' link' : ''}`,
          el('span', 'd'), icon(t.kind === 'forum' ? 'forum' : 'project'), el('span', 'name', t.title),
          el('span', 'due', t.done === true ? icon('check') : left(Date.parse(t.dueUtc) - now)));
        row.firstChild.style.background = urgency(t, now);
        row.title = `${t.title}\n${t.course}`;
        if (t.url) row.onclick = () => openUrl(t.url);
        row.oncontextmenu = e => { e.preventDefault(); showMenu(e.clientX, e.clientY, t.id); };
        return row;
      })
    : [el('div', 'empty', 'No active tasks')]));
  notifyDeadlines(todo, now);

  // Header
  $('sub').textContent = `${plural(today.filter(c => !c.cancelled).length, 'class', 'classes')} · ${plural(todo.length, 'active task', 'active tasks')}`;
  const fetched = data.fetchedAt ? new Date(data.fetchedAt) : null;
  $('updated').textContent = fetched ? hm(fetched) : '';
  const age = fetched ? now - fetched : Infinity;
  $('note').textContent = data.status === 'needsLogin' ? 'Open BINUSMaya to refresh'
    : age > 2 * HOUR ? `last update: ${fetched ? Math.floor(age / HOUR) + ' h ago' : 'unknown'}`
    : '';
  // On S the note doesn't fit, so it's hidden; the clock and refresh icon turn yellow and carry it as a tooltip.
  const meta = document.querySelector('.meta');
  meta.classList.toggle('warn', !!$('note').textContent);
  meta.title = $('note').textContent;
}

// Frosted glass: the desktop wallpaper, blurred and positioned so the widget looks see-through.
// The blur runs ONCE on a canvas (per wallpaper/monitor) and the result is used as a plain image. The old CSS
// filter: blur() on a monitor-sized element recalculated every frame of the resize animation → stutter.
let wallKey = null, wallImg = null, wallFit = 4, geo = null;
let wallBuilt = null, wallBlobUrl = null, fitted = null; // fitted: wallpaper at monitor size ×K, not blurred yet
const K = 0.25; // canvas working resolution (a blurred image doesn't need full resolution)

// Draw the wallpaper onto a monitor-sized ×K canvas using the Windows fit mode
// (0 center, 1 tile, 2 stretch, 3 fit, 4 fill, 5 span). shortcut: center/tile/span are treated like fill.
function drawFitted() {
  const W = Math.max(1, Math.round(geo.monW * K)), H = Math.max(1, Math.round(geo.monH * K));
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000'; // "fit" mode leaves borders → black, not transparent
  ctx.fillRect(0, 0, W, H);
  const iw = wallImg.naturalWidth, ih = wallImg.naturalHeight;
  if (wallFit === 2) ctx.drawImage(wallImg, 0, 0, W, H);
  else {
    const s = wallFit === 3 ? Math.min(W / iw, H / ih) : Math.max(W / iw, H / ih);
    ctx.drawImage(wallImg, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
  }
  return c;
}

// Blur + saturation in one pass. The edges get stretched out first (edge clamp) so the blur doesn't darken at the
// monitor border; the widget sits against the top-right edge, where that would show.
function buildWall() {
  if (!wallImg?.naturalWidth || !geo) return;
  const key = `${wallKey}|${geo.monW}x${geo.monH}`;
  if (key === wallBuilt) return;
  fitted = drawFitted();
  const W = fitted.width, H = fitted.height, blur = 12 * K, m = Math.ceil(blur * 3);
  const pad = Object.assign(document.createElement('canvas'), { width: W + 2 * m, height: H + 2 * m });
  const p = pad.getContext('2d');
  p.drawImage(fitted, m, m);
  p.drawImage(fitted, 0, 0, W, 1, m, 0, W, m);              // top
  p.drawImage(fitted, 0, H - 1, W, 1, m, H + m, W, m);      // bottom
  p.drawImage(pad, m, 0, 1, H + 2 * m, 0, 0, m, H + 2 * m); // left (corners included)
  p.drawImage(pad, W + m - 1, 0, 1, H + 2 * m, W + m, 0, m, H + 2 * m); // right
  const out = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const o = out.getContext('2d');
  o.filter = `blur(${blur}px) saturate(1.5) brightness(1.05)`;
  o.drawImage(pad, -m, -m);
  out.toBlob(b => {
    if (!b) return;
    if (wallBlobUrl) URL.revokeObjectURL(wallBlobUrl);
    wallBlobUrl = URL.createObjectURL(b);
    $('wall').style.backgroundImage = `url("${wallBlobUrl}")`;
    card.classList.add('has-wall');
  });
  wallBuilt = key;
}

// Bright wallpaper → darken the glass a little (--dim) so white text stays readable.
// The wallpaper area right under the widget is measured from the same canvas.
function updateTone() {
  if (!fitted || !geo) return;
  const ctx = fitted.getContext('2d', { willReadFrequently: true });
  // Card area only (the window is bigger than the card, which sits in its top-right corner).
  const [cw, ch] = DIM[size];
  const px = ctx.getImageData(Math.round((geo.x + geo.w - cw) * K), Math.round(geo.y * K),
    Math.max(1, Math.round(cw * K)), Math.max(1, Math.round(ch * K))).data;
  // 80th percentile, not the mean: even a small bright patch makes the text on it unreadable.
  const ls = [];
  for (let i = 0; i < px.length; i += 4) ls.push((0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255);
  ls.sort((a, b) => a - b);
  const lum = ls[Math.floor(ls.length * 0.8)];
  // Dark (<0.35) stays as is; brighter means darker glass, capped at 0.22 (text shadows do the rest).
  const dim = Math.min(0.22, Math.max(0, (lum - 0.35) * 0.8));
  const g = document.querySelector('.g');
  g.style.setProperty('--dim', dim.toFixed(3));
  g.classList.toggle('bright', lum > 0.45);
}

async function loadWall() {
  try {
    const info = await invoke('wallpaper_info');
    if (info.key === wallKey) return;
    const buf = await invoke('wallpaper');
    const url = URL.createObjectURL(new Blob([buf]));
    const img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url); // the pixels live in img now; what's shown is the canvas output
    wallKey = info.key;
    wallFit = info.fit;
    wallImg = img;
    buildWall();
    updateTone();
  } catch {
    wallKey = null;
    document.querySelector('.g').classList.remove('has-wall');
  }
}

// Card size per mode: [width, height, corner radius]. Width/height MUST match SIZES in lib.rs.
const DIM = { s: [230, 230, 24], m: [460, 340, 28], l: [460, 580, 30] };
const card = document.querySelector('.g'), content = document.querySelector('.content');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let animating = false;

const setCard = (w, h, r) => Object.assign(card.style, { width: `${w}px`, height: `${h}px`, borderRadius: `${r}px` });
function setContent(s) {
  Object.assign(content.style, { width: `${DIM[s][0]}px`, height: `${DIM[s][1]}px` });
  document.body.className = `size-${s}`;
  document.querySelectorAll('.tl').forEach(b => b.setAttribute('aria-pressed', b.dataset.size === s));
}

async function placeWall() {
  geo = await invoke('geometry');
  // Anchored to the window's RIGHT edge, which never moves on resize → the glass stays aligned during animations.
  Object.assign($('wall').style, {
    left: 'auto', right: `${-(geo.monW - geo.x - geo.w)}px`, top: `${-geo.y}px`,
    width: `${geo.monW}px`, height: `${geo.monH}px`,
  });
  buildWall(); // only does work when the wallpaper or monitor size changed
  updateTone();
}

async function applyLayout() {
  if (animating) return; // changeSize handles layout itself at the end of its animation
  size = await invoke('get_size');
  setCard(...DIM[size]);
  setContent(size);
  setHit(...DIM[size]);
  await placeWall();
  render();
}

// Click area = the card's box (top-right of the window). Outside it, Rust lets clicks through to the desktop.
const setHit = (w, h) => invoke('set_hit_rect', { w, h }).catch(() => {});

// Wait for the card's height transition to end (every S/M/L pair differs in height), with a fallback timeout.
const cardSettled = () => new Promise(resolve => {
  const done = () => { clearTimeout(t); card.removeEventListener('transitionend', onEnd); resolve(); };
  const onEnd = e => { if (e.target === card && e.propertyName === 'height') done(); };
  const t = setTimeout(done, 800);
  card.addEventListener('transitionend', onEnd);
});

// macOS-style resize. The native window NEVER changes size (always WIN_W×WIN_H in lib.rs), because every
// window resize shows one blank/shifted frame. Only the glass card inside it animates.
async function changeSize(to) {
  if (animating || to === size || !DIM[to]) return; // clicks during an animation are ignored
  animating = true;
  const [ow, oh, or] = DIM[size], [tw, th, tr] = DIM[to];
  try {
    await invoke('set_size', { size: to });
    // While animating, the click area is the union of old and new sizes (+ overshoot room); it shrinks at the end.
    setHit(Math.max(ow, tw * 1.05), Math.max(oh, th * 1.05));
    if (reduceMotion.matches) {
      size = to;
      setCard(tw, th, tr);
      setContent(to);
      render();
      return;
    }
    // 1. 2% squish toward the top-right (via size, not transform, so the glass doesn't shift) while old content fades.
    card.classList.add('press', 'fading');
    setCard(ow * 0.98, oh * 0.98, or);
    await sleep(150);
    // 2. Lay out the new content (still invisible), then spring the card to its target size.
    size = to;
    setContent(to);
    render();
    card.classList.remove('press');
    // Force a reflow so the browser commits the squished state and the spring starts from there.
    // Not requestAnimationFrame: it stops while the widget is hidden (Show/Hide) and the animation would hang.
    void card.offsetHeight;
    const settled = cardSettled();
    setCard(tw, th, tr);
    // 3. New content appears (fade + scale 0.96→1) as the card nears its size.
    await sleep(180);
    card.classList.remove('fading');
    await settled;
  } finally {
    card.classList.remove('press', 'fading');
    animating = false;
    setHit(...DIM[size]);
    updateTone();
  }
}

document.querySelectorAll('.tl').forEach(b => { b.onclick = () => changeSize(b.dataset.size); });
listen('size-requested', e => changeSize(e.payload));

async function load() {
  data = await invoke('get_cache');
  render();
}

$('refresh').append(icon('refresh'));
$('refresh').onclick = load;
listen('cache-updated', e => { data = e.payload; render(); });
listen('reload-cache', () => { load(); wallKey = null; loadWall(); });
listen('layout-changed', applyLayout);
// Check every minute whether the slideshow changed (cheap: the image only reloads when it did).
setInterval(loadWall, 60e3);
listen('unhide-all', () => { hidden.clear(); saveSet('hiddenTasks', hidden); render(); });

// "Clear data" (L size): first click asks for confirmation for 3 s; a second click deletes the schedule/task cache,
// the hidden-task list and the notification log. The size setting stays. Fresh data comes from the extension next time.
let clearTimer = null;
$('clear').onclick = async () => {
  const b = $('clear');
  if (!b.classList.contains('confirm')) {
    b.classList.add('confirm');
    b.textContent = 'Click again to clear';
    clearTimer = setTimeout(() => { b.classList.remove('confirm'); b.textContent = 'Clear data'; }, 3000);
    return;
  }
  clearTimeout(clearTimer);
  b.classList.remove('confirm');
  try {
    await invoke('clear_cache');
    data = null;
    hidden.clear(); saveSet('hiddenTasks', hidden);
    notified.clear(); saveSet('notified', notified);
    b.textContent = 'Cleared';
  } catch {
    b.textContent = 'Failed to clear';
  }
  render();
  setTimeout(() => { b.textContent = 'Clear data'; }, 2000);
};
document.addEventListener('click', e => { if (e.target !== $('ctx')) $('ctx').hidden = true; });
window.addEventListener('blur', () => { $('ctx').hidden = true; });
setInterval(render, 30e3);
(async () => {
  canNotify = (await isPermissionGranted()) || (await requestPermission()) === 'granted';
  await applyLayout();
  loadWall();
  load();
})();
