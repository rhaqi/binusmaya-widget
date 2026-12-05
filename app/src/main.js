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
  x: '<path d="M18 6l-12 12"/><path d="M6 6l12 12"/>',
  trash: '<path d="M4 7l16 0"/><path d="M10 11l0 6"/><path d="M14 11l0 6"/><path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12"/><path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3"/>',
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
// L shows 4 Today rows (was 9) to make room for the month calendar.
const ROWS = { s: { today: 0, tasks: 0 }, m: { today: 4, tasks: 6 }, l: { today: 4, tasks: 14 } };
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

// Task type colours (dots): no-deadline forum = aqua, deadline forum = lavender, assignment/project = peach.
// Urgency colours stay on the time-left text, so the two never mix.
const typeColor = t => (t.kind === 'forum' ? (t.dueUtc == null ? '#6FE3D6' : '#B9A6FF') : '#FFB38A');
const GREY = 'rgba(255,255,255,.5)';

function urgency(t, now) {
  if (t.done === true) return '#7be3a0';
  if (t.dueUtc == null) return '#ffd166'; // forum with no deadline, not replied yet
  const ms = Date.parse(t.dueUtc) - now;
  if (ms < DAY) return '#ff6b6b';
  if (ms < 3 * DAY) return '#ffd166';
  return GREY;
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

// No-deadline forums: one notification the first time a thread shows up (bundled when several arrive at once,
// e.g. on first install). Replied threads never notify.
function notifyNewForums(list) {
  if (!canNotify) return;
  const fresh = list.filter(t => t.done !== true && !notified.has(`${t.id}:new`));
  if (!fresh.length) return;
  fresh.forEach(t => notified.add(`${t.id}:new`));
  saveSet('notified', notified);
  if (fresh.length > 2) sendNotification({ title: `${fresh.length} new forums`, body: fresh.map(t => t.title).join(' · ') });
  else fresh.forEach(t => sendNotification({ title: `New forum: ${t.title}`, body: t.course }));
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

// Task details open in place under the title after hovering a row for 600 ms (one at a time) and close when the
// cursor leaves. Server text goes in with textContent only.
let openTimer = null, openId = null, grownH = 0;
// instant: no card-shrink animation (used when the size is about to change anyway).
function closeItem(instant = false) {
  clearTimeout(openTimer);
  openId = null;
  document.querySelectorAll('.it.open').forEach(e => e.classList.remove('open'));
  if (instant) grownH = 0;
  else if (grownH) growM(0); // shrinks together with the detail collapsing (same curve and timing)
}
// Medium only: the card grows downward so an open detail near the bottom isn't cut off, and returns to 340 after.
// Capped at the Large height, which the fixed window is sized for.
function growM(extra) {
  if (size !== 'm' || animating) return;
  const [w, h0, r] = DIM.m, h = Math.min(h0 + Math.max(0, Math.ceil(extra)), DIM.l[1]);
  if (h === (grownH || h0)) return;
  setHit(w, Math.max(h, grownH || h0) * 1.03); // the union while it moves; tightened when it settles
  // .flow: card and content use the accordion's own curve and duration (styles.css), so they move as one.
  card.classList.add('flow');
  card.classList.toggle('shrink', h < (grownH || h0));
  grownH = h > h0 ? h : 0;
  setCard(w, h, r);
  content.style.height = `${h}px`;
  setTimeout(() => { if (!animating && size === 'm') setHit(w, grownH || h0); }, 500);
}
function hoverItem(item, id) {
  clearTimeout(openTimer);
  openTimer = setTimeout(() => {
    if (animating || !$('ctx').hidden) return;
    closeItem();
    openId = id;
    item.classList.add('open');
    if (size === 'm') {
      // Grow only by what the open detail can't fit into the empty space left under the list.
      const cap = document.querySelector('.tasks'), detail = item.querySelector('.dt > div').scrollHeight;
      const free = cap.getBoundingClientRect().bottom - parseFloat(getComputedStyle(cap).paddingBottom)
        - $('taskList').getBoundingClientRect().bottom;
      growM(detail - free + 4);
    }
  }, 600);
}
// "UXRD · due Wed 23:59 · not replied"
function detailLine(t, now) {
  const d = t.dueUtc != null ? new Date(t.dueUtc) : null;
  const due = !d ? 'no deadline'
    : `due ${d - now < 6 * DAY ? d.toLocaleDateString(LOCALE, { weekday: 'short' }) : d.toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' })} ${hm(d)}`;
  const status = t.done == null ? 'status unknown'
    : t.kind === 'forum' ? (t.done ? 'replied' : 'not replied')
    : (t.done ? 'submitted' : 'not submitted');
  return [t.course, due, status].filter(Boolean).join(' · ');
}

// Month calendar (L only): this month and next, the months the extension fetches.
let calOffset = 0, calPinned = null;
const dayKey = d => d.toDateString();
function hideCalPop() {
  calPinned = null;
  $('calPop').classList.remove('show');
  document.querySelectorAll('.cd.sel').forEach(e => e.classList.remove('sel'));
}
function showCalPop(cell, date, info) {
  const pop = $('calPop');
  const line = (a, b) => el('div', '', el('span', '', a), el('span', '', b));
  pop.replaceChildren(el('b', '', date.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'short' })),
    ...(info.classes.length ? [el('p', 'k', 'Classes'), ...info.classes.map(c => line(hm(c.s), c.course))] : []),
    ...(info.tasks.length ? [el('p', 'k', 'Deadlines'), ...info.tasks.map(t => line(hm(new Date(t.dueUtc)), `${t.done === true ? '✓ ' : ''}${t.title}`))] : []));
  pop.querySelectorAll('p').forEach(p => { p.style.margin = '4px 0 1px'; });
  // Screen rects include the card's scale (widget scale), the popover's position doesn't: convert with /k.
  const c = card.getBoundingClientRect(), r = cell.getBoundingClientRect(), pad = 10;
  const cw = c.width / k, ch = c.height / k;
  const rl = (r.left - c.left) / k, rt = (r.top - c.top) / k, rw = r.width / k, rh = r.height / k;
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let top = rt + rh + 4;
  if (top + h > ch - pad) top = rt - h - 4;
  pop.style.top = `${Math.max(pad, top)}px`;
  pop.style.transformOrigin = top < rt ? 'bottom center' : 'top center'; // grows out of the date
  pop.style.left = `${Math.max(pad, Math.min(rl + rw / 2 - w / 2, cw - w - pad))}px`;
  pop.classList.add('show');
}

function renderCal(now, classes, tasks) {
  hideCalPop();
  const m = new Date(now.getFullYear(), now.getMonth() + calOffset, 1);
  $('calTitle').textContent = m.toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });
  $('calPrev').disabled = calOffset === 0;
  $('calNext').disabled = calOffset === 1;
  const days = new Map();
  const at = d => days.get(dayKey(d)) ?? days.set(dayKey(d), { classes: [], tasks: [] }).get(dayKey(d));
  for (const c of classes) if (!c.cancelled) at(c.s).classes.push(c);
  for (const t of tasks) if (t.dueUtc != null && !hidden.has(t.id)) at(new Date(t.dueUtc)).tasks.push(t);
  const offset = (m.getDay() + 6) % 7; // Monday first
  const inMonth = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  const cells = [...'MTWTFSS'].map(d => el('div', 'wd', d));
  for (let i = 0; i < Math.ceil((offset + inMonth) / 7) * 7; i++) {
    const d = new Date(m.getFullYear(), m.getMonth(), 1 - offset + i);
    const info = days.get(dayKey(d));
    // Grey = a class; type colour = an unfinished deadline of that type (finished ones get no dot).
    const colors = [];
    if (info?.classes.length) colors.push('rgba(255,255,255,.55)');
    for (const t of info?.tasks ?? []) if (t.done !== true && !colors.includes(typeColor(t))) colors.push(typeColor(t));
    const dots = el('span', 'dots', ...colors.slice(0, 3).map(col => { const i = el('i'); i.style.background = col; return i; }));
    const has = !!(info && (info.classes.length || info.tasks.length));
    const cell = el('div', `cd${d.getMonth() !== m.getMonth() ? ' out' : ''}${sameDay(d, now) ? ' today' : ''}${has ? ' has' : ''}`,
      String(d.getDate()), dots);
    if (has) {
      info.classes.sort((a, b) => a.s - b.s);
      info.tasks.sort((a, b) => Date.parse(a.dueUtc) - Date.parse(b.dueUtc));
      cell.onmouseenter = () => { if (!calPinned) showCalPop(cell, d, info); };
      cell.onmouseleave = () => { if (!calPinned) $('calPop').classList.remove('show'); };
      cell.onclick = e => {
        e.stopPropagation();
        const again = calPinned === cell;
        hideCalPop();
        if (!again) { calPinned = cell; cell.classList.add('sel'); showCalPop(cell, d, info); }
      };
    }
    cells.push(cell);
  }
  $('calGrid').replaceChildren(...cells);
}

// ---- Small size: three-page carousel ----
// Greeting when no nickname is set: picked per day (not per render) from this list.
const SLANG = ['Yo gang!', 'Yo mate!', 'Wassup!', 'Hey bestie!', 'Sup fam!', 'Yo bro!', 'Hai bestie!', 'Gas terus!'];
let settings = {}, smallPage = 0;
const dayNumber = d => Math.floor((d - new Date(d.getFullYear(), 0, 0)) / DAY) + d.getFullYear() * 366;

function fitName() {
  const n = $('sName');
  // Long names shrink to fit one line (38px down to 24px); anything longer gets an ellipsis.
  for (let px = 38; px >= 24; px -= 2) {
    n.style.fontSize = `${px}px`;
    if (n.scrollWidth <= n.clientWidth) break;
  }
}

function setSmallPage(p, save = true) {
  smallPage = Math.max(0, Math.min(2, p));
  $('strack').style.transform = `translateX(${-smallPage * 100 / 3}%)`;
  document.querySelectorAll('.sp').forEach((e, i) => e.classList.toggle('on', i === smallPage));
  $('sDots').replaceChildren(...[0, 1, 2].map(i => el('i', i === smallPage ? 'on' : '')));
  $('sPrev').disabled = smallPage === 0;
  $('sNext').disabled = smallPage === 2;
  if (save) invoke('set_small_page', { page: smallPage }).catch(() => {});
}

function renderSmall(now, next, todo, openTodo, classes, tasks, note) {
  // Page 1
  $('sDate').textContent = now.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'short' });
  $('sDate').classList.toggle('warn', !!note);
  $('sDate').title = note ?? '';
  $('sName').textContent = settings.nickname || SLANG[dayNumber(now) % SLANG.length];
  fitName();
  $('sNextLabel').textContent = next ? `next class · ${sameDay(next.s, now) ? 'today' : next.s.toLocaleDateString(LOCALE, { weekday: 'short' })} ${hm(next.s)}` : '';
  $('sNextCourse').textContent = next ? next.course : 'No upcoming classes';
  // Page 2: unfinished tasks per type, bar height relative to the largest group
  const counts = [openTodo.length, todo.filter(t => t.kind === 'forum').length, todo.filter(t => t.kind !== 'forum').length];
  const max = Math.max(1, ...counts);
  ['N', 'F', 'P'].forEach((k, i) => {
    $(`bar${k}`).textContent = counts[i];
    $(`bar${k}f`).style.height = `${Math.max(4, (counts[i] / max) * 100)}%`;
    $(`bar${k}`).parentElement.classList.toggle('zero', !counts[i]);
  });
  const closest = todo.slice(0, 2);
  $('sClosest').replaceChildren(...(closest.length
    ? closest.map(t => {
        const due = el('span', 'due', left(Date.parse(t.dueUtc) - now));
        const col = urgency(t, now);
        if (col !== GREY) due.style.color = col;
        const row = el('div', 'row', el('span', 'd'), el('span', 'name', t.title), due);
        row.firstChild.style.background = typeColor(t);
        return row;
      })
    : [el('div', 'empty', 'All clear 🎉')]));
  // Page 3: this month. Grey dot = class, type-coloured dot = unfinished deadline of that type.
  const m = new Date(now.getFullYear(), now.getMonth(), 1);
  $('sCalTitle').textContent = m.toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });
  const marks = new Map();
  const at = d => marks.get(dayKey(d)) ?? marks.set(dayKey(d), new Set()).get(dayKey(d));
  for (const c of classes) if (!c.cancelled) at(c.s).add('rgba(255,255,255,.55)');
  for (const t of tasks) if (t.dueUtc != null && t.done !== true && !hidden.has(t.id)) at(new Date(t.dueUtc)).add(typeColor(t));
  const offset = (m.getDay() + 6) % 7;
  const inMonth = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  const cells = [...'MTWTFSS'].map(d => el('div', 'wd', d));
  for (let i = 0; i < Math.ceil((offset + inMonth) / 7) * 7; i++) {
    const d = new Date(m.getFullYear(), m.getMonth(), 1 - offset + i);
    const dots = el('span', 'dots', ...[...(marks.get(dayKey(d)) ?? [])].slice(0, 3).map(col => { const x = el('i'); x.style.background = col; return x; }));
    cells.push(el('div', `cd${d.getMonth() !== m.getMonth() ? ' out' : ''}${sameDay(d, now) ? ' today' : ''}`, String(d.getDate()), dots));
  }
  $('sCal').replaceChildren(...cells);
}

// Swipe: horizontal touchpad scroll (wheel deltaX) or a mouse drag of 40 px+ inside the card.
let wheelSum = 0, wheelLock = 0, drag = null;
$('spages').addEventListener('wheel', e => {
  if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || Date.now() < wheelLock) return;
  wheelSum += e.deltaX;
  if (Math.abs(wheelSum) < 40) return;
  setSmallPage(smallPage + Math.sign(wheelSum));
  wheelSum = 0;
  wheelLock = Date.now() + 450; // one page per gesture
}, { passive: true });
$('spages').addEventListener('pointerdown', e => {
  if (e.button !== 0 || e.target.closest('button, input, .nickbox')) return;
  drag = { x: e.clientX, moved: false };
  $('spages').setPointerCapture(e.pointerId);
});
$('spages').addEventListener('pointermove', e => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (Math.abs(dx) > 4) drag.moved = true;
  $('strack').classList.add('dragging');
  // Follow the finger a little (resistance at the ends).
  const edge = (smallPage === 0 && dx > 0) || (smallPage === 2 && dx < 0);
  $('strack').style.transform = `translateX(calc(${-smallPage * 100 / 3}% + ${edge ? dx / 4 : dx}px))`;
});
const endDrag = e => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  drag = null;
  $('strack').classList.remove('dragging');
  setSmallPage(Math.abs(dx) >= 40 ? smallPage - Math.sign(dx) : smallPage, Math.abs(dx) >= 40);
};
$('spages').addEventListener('pointerup', endDrag);
$('spages').addEventListener('pointercancel', endDrag);
$('sPrev').onclick = () => setSmallPage(smallPage - 1);
$('sNext').onclick = () => setSmallPage(smallPage + 1);

// ---- Nickname ----
// Shown on first run (until saved or skipped) and from tray → Settings → Nickname…. While typing, the widget comes
// to the front with keyboard focus; it goes back behind other windows on ✓ / Esc / Skip / click elsewhere / 30 s idle.
let typing = false, idleTimer = null;
function startTyping() {
  if (!typing) { typing = true; invoke('begin_typing').catch(() => {}); }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => closeNick(false), 30e3);
}
function stopTyping() {
  clearTimeout(idleTimer);
  if (typing) { typing = false; invoke('end_typing').catch(() => {}); }
}
function openNick(fromTray) {
  $('nickInput').value = settings.nickname ?? '';
  $('nickSkip').hidden = fromTray; // from the tray, clearing the field brings the slang greeting back
  $('nickbox').hidden = false;
  if (fromTray) { startTyping(); setTimeout(() => $('nickInput').focus(), 50); }
}
// keep: on first run, closing without saving leaves the onboarding box for next time.
function closeNick(keep) {
  stopTyping();
  if (!keep) $('nickbox').hidden = true;
}
async function saveNick(skipped) {
  try {
    settings.nickname = await invoke('set_nickname', { nickname: skipped ? '' : $('nickInput').value, skipped });
    settings.nicknameSkipped = skipped;
  } catch { /* keeps the old value */ }
  closeNick(false);
  render();
}
const needsOnboarding = () => !settings.nickname && !settings.nicknameSkipped;
$('nickInput').addEventListener('pointerdown', startTyping);
$('nickInput').addEventListener('input', startTyping);
$('nickInput').addEventListener('keydown', e => { if (e.key === 'Escape') closeNick(needsOnboarding()); });
$('nickbox').onsubmit = e => { e.preventDefault(); saveNick(false); };
$('nickSkip').onclick = () => saveNick(true);
window.addEventListener('blur', () => { if (typing) closeNick(needsOnboarding()); });
listen('nickname-requested', () => openNick(true));
// The cursor left the card (reported by lib.rs, since click-through can swallow mouseleave): close any open detail.
listen('cursor-left', () => closeItem());
document.documentElement.addEventListener('mouseleave', () => closeItem());

// ---- Large ----
// Short course name for the detail line: long titles become their initials ("User Experience Research and Design" → "UERD").
const shortCourse = c => (!c || c.length <= 18 ? c ?? '' : c.split(/\s+/).filter(w => /^[A-Z]/.test(w)).map(w => w[0]).join(''));

// Rows with details always shown: "3d · not replied" on the right, "<course> · <summary>" underneath.
// Rows that come into view for the first time (scrolling down, or a new task arriving) pop in like the size switch.
// Rows already seen don't animate again, also not when the list is rebuilt every 30 s. Reset on entering Large.
let seenRows = new Set();
const rowObserver = new IntersectionObserver(entries => {
  let k = 0;
  for (const e of entries) {
    const id = e.target.dataset.id;
    if (!e.isIntersecting || seenRows.has(id)) continue;
    seenRows.add(id);
    // During the size-switch pop-in the rows already animate; just remember them.
    if (card.classList.contains('popin') || reduceMotion.matches) continue;
    e.target.style.setProperty('--pd', `${(k++) * 0.07}s`);
    e.target.classList.add('pop');
  }
}, { root: $('taskList'), threshold: 0.15 });

function renderLargeList(now, list) {
  const box = $('taskList');
  rowObserver.disconnect();
  const rows = list.map((t, i) => {
    const status = t.done == null ? 'status unknown' : t.kind === 'forum' ? (t.done ? 'replied' : 'not replied') : (t.done ? 'submitted' : 'not submitted');
    const right = t.done === true ? el('span', 'due', '✓ ', el('span', 'stat', status))
      : t.dueUtc == null ? el('span', 'due', el('span', 'todo', '✗'), ' ', el('span', 'stat', 'no deadline'))
      : el('span', 'due', el('b', '', left(Date.parse(t.dueUtc) - now)), el('span', 'stat', ` · ${status}`));
    if (t.done === true) right.style.color = '#7be3a0';
    else if (t.dueUtc != null) { const col = urgency(t, now); if (col !== GREY) right.firstChild.style.color = col; }
    const row = el('div', `row${t.url ? ' link' : ''}`, el('span', 'd'), icon(t.kind === 'forum' ? 'forum' : 'project'),
      el('span', 'name', t.title), right);
    row.firstChild.style.background = typeColor(t);
    if (t.url) row.onclick = () => openUrl(t.url);
    const item = el('div', `lit${t.done === true ? ' dim' : ''}`, row,
      el('div', 'lsub', [shortCourse(t.course), t.summary].filter(Boolean).join(' · ')));
    item.oncontextmenu = e => { e.preventDefault(); showMenu(e.clientX, e.clientY, t.id); };
    item.dataset.id = t.id;
    item.style.setProperty('--i', Math.min(i, 10)); // pop-in order; rows past the 10th (usually scrolled away) share the last slot
    return item;
  });
  // Every task, scrollable inside the capsule. The list is rebuilt every 30 s, so keep the scroll position.
  const top = box.scrollTop;
  box.replaceChildren(...(rows.length ? rows : [el('div', 'empty', 'No active tasks')]));
  box.scrollTop = top;
  for (const item of box.querySelectorAll('.lit')) rowObserver.observe(item);
}

// Class hours per week (Monday start, cancelled classes left out) over the two fetched months, as a small line.
function renderChart(now, classes) {
  const monday = d => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - (x.getDay() + 6) % 7); return x; };
  const weeks = new Map();
  for (const c of classes) if (!c.cancelled) {
    const k = monday(c.s).getTime();
    weeks.set(k, (weeks.get(k) ?? 0) + (c.e - c.s) / HOUR);
  }
  const svg = $('chart');
  if (!weeks.size) { svg.replaceChildren(); $('chartNow').textContent = '0h'; return; }
  const keys = [...weeks.keys()], first = Math.min(...keys), last = Math.max(...keys);
  const series = [];
  for (let k = first; k <= last; k = monday(new Date(k + 8 * DAY)).getTime()) series.push([k, weeks.get(k) ?? 0]);
  const max = Math.max(1, ...series.map(s => s[1]));
  const x = i => (series.length === 1 ? 105 : 5 + (i * 200) / (series.length - 1));
  const y = v => 40 - (v / max) * 34;
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs) => { const e = document.createElementNS(ns, tag); for (const [a, v] of Object.entries(attrs)) e.setAttribute(a, v); return e; };
  const thisWeek = monday(now).getTime();
  const ci = series.findIndex(s => s[0] === thisWeek);
  svg.replaceChildren(
    mk('polyline', { points: series.map((s, i) => `${x(i)},${y(s[1])}`).join(' '), fill: 'none', stroke: '#fff',
      'stroke-opacity': '.85', 'stroke-width': '2', 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }),
    ...series.map((s, i) => mk('circle', { cx: x(i), cy: y(s[1]), r: i === ci ? 3.5 : 1.6, fill: '#fff', 'fill-opacity': i === ci ? 1 : .5 })));
  const h = ci >= 0 ? series[ci][1] : 0;
  $('chartNow').textContent = `${Math.round(h * 10) / 10}h`;
}

// The chart has lower priority than the calendar: hidden when the left column runs out of height.
function fitChart() {
  const box = $('chartBox'), col = document.querySelector('.col');
  box.classList.remove('nofit');
  if (size === 'l' && col.scrollHeight > col.clientHeight + 1) box.classList.add('nofit');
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
    renderCal(now, [], []);
    renderChart(now, []);
    renderSmall(now, null, [], [], [], [], null);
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
  // Forums with no deadline come below, after a thin divider; replied ones stay (dimmed) for 3 days after detection.
  const active = data.tasks.filter(t => t.dueUtc != null && Date.parse(t.dueUtc) > now && !hidden.has(t.id));
  const todo = active.filter(t => t.done !== true);
  const done = active.filter(t => t.done === true);
  const open = data.tasks.filter(t => t.dueUtc == null && !hidden.has(t.id)
    && !(t.done === true && now - Date.parse(t.doneAt ?? 0) > 3 * DAY));
  const openTodo = open.filter(t => t.done !== true), openDone = open.filter(t => t.done === true);
  // Unfinished items get the rows first, so finished deadline tasks can't push out unreplied forums.
  const picked = new Set([...todo, ...openTodo, ...done, ...openDone].slice(0, ROWS[size].tasks));
  const withDue = [...todo, ...done].filter(t => picked.has(t)), noDue = [...openTodo, ...openDone].filter(t => picked.has(t));
  const activeCount = todo.length + openTodo.length;
  $('taskCount').textContent = activeCount;
  const shown = withDue.length && noDue.length ? [...withDue, 'sep', ...noDue] : [...withDue, ...noDue];
  $('taskList').replaceChildren(...(shown.length
    ? shown.map((t, i) => {
        if (t === 'sep') return el('div', 'sep');
        const mark = t.done === true ? icon('check')
          : t.dueUtc != null ? left(Date.parse(t.dueUtc) - now)
          : t.done === false ? el('span', 'todo', icon('x')) : '?';
        const row = el('div', `row${t.url ? ' link' : ''}`,
          el('span', 'd'), icon(t.kind === 'forum' ? 'forum' : 'project'), el('span', 'name', t.title),
          el('span', 'due', mark));
        row.firstChild.style.background = typeColor(t);
        const col = t.dueUtc != null || t.done === true ? urgency(t, now) : null;
        if (col && col !== GREY) row.lastChild.style.color = col;
        // Rebuilt every 30 s: a row that was open stays open (created open, so it doesn't re-animate).
        const item = el('div', `it${t.done === true ? ' dim' : ''}${t.id === openId ? ' open' : ''}`, row,
          el('div', 'dt', el('div', '', el('div', 'sum', t.summary ?? 'No summary yet'), el('div', 'mt', detailLine(t, now)))));
        item.style.setProperty('--i', i); // pop-in order
        item.onmouseenter = () => hoverItem(item, t.id);
        item.onmouseleave = () => closeItem();
        if (t.url) row.onclick = () => openUrl(t.url);
        item.oncontextmenu = e => { e.preventDefault(); closeItem(); showMenu(e.clientX, e.clientY, t.id); };
        return item;
      })
    : [el('div', 'empty', 'No active tasks')]));
  if (size === 'l') renderLargeList(now, [...todo, ...openTodo, ...done, ...openDone]);
  notifyDeadlines(todo, now);
  renderCal(now, classes, data.tasks);
  renderChart(now, classes);
  fitChart();
  notifyNewForums(open);

  // Header
  const toReply = [...todo, ...openTodo].filter(t => t.kind === 'forum' && t.done === false).length;
  $('sub').textContent = `${plural(today.filter(c => !c.cancelled).length, 'class', 'classes')} · ${plural(activeCount, 'active task', 'active tasks')}`
    + (size === 'l' ? ` · ${plural(toReply, 'forum', 'forums')} to reply` : '');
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
  renderSmall(now, next, todo, openTodo, classes, data.tasks, $('note').textContent || null);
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
    const old = wallBlobUrl;
    wallBlobUrl = URL.createObjectURL(b);
    // New wallpaper: the old glass stays on top in #wallOld and fades out over the new one.
    if (old && !reduceMotion.matches) {
      const o = $('wallOld');
      o.style.cssText = $('wall').style.cssText; // same position, size and scale
      Object.assign(o.style, { transition: 'none', opacity: '1' });
      void o.offsetWidth;
      Object.assign(o.style, { transition: 'opacity .8s ease', opacity: '0' });
      setTimeout(() => { URL.revokeObjectURL(old); o.style.backgroundImage = ''; }, 900);
    } else if (old) URL.revokeObjectURL(old);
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
  const [cw, ch] = DIM[size].map(v => v * k); // on-screen card size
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

let wallLoading = false;
async function loadWall() {
  if (wallLoading) return; // a big image may take longer than one check interval to decode
  wallLoading = true;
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
  } finally {
    wallLoading = false;
  }
}

// Card size per mode: [width, height, corner radius]. Width/height MUST match SIZES in lib.rs.
const DIM = { s: [230, 230, 24], m: [460, 340, 28], l: [680, 600, 30] };
const DIM_L = [...DIM.l];
// Large must fit the window with ~3% spring overshoot; on a small screen lib.rs shrinks the window, so L follows.
function fitLarge() {
  if (!geo) return;
  DIM.l = [Math.min(DIM_L[0], Math.floor(geo.w / 1.03 / k)), Math.min(DIM_L[1], Math.floor(geo.h / 1.03 / k)), DIM_L[2]];
}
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
  fitLarge();
  // Anchored to the window's RIGHT edge, which never moves on resize → the glass stays aligned during animations.
  Object.assign($('wall').style, {
    left: 'auto', right: `${-(geo.monW - geo.x - geo.w)}px`, top: `${-geo.y}px`,
    width: `${geo.monW}px`, height: `${geo.monH}px`,
  });
  applyScale(); // keeps the wallpaper's inverse-scale pivot on the card's corner
  buildWall(); // only does work when the wallpaper or monitor size changed
  updateTone();
}

async function applyLayout() {
  if (animating) return; // changeSize handles layout itself at the end of its animation
  size = await invoke('get_size');
  k = await invoke('widget_scale').catch(() => 1);
  geo = await invoke('geometry');
  applyScale();
  fitLarge();
  grownH = 0;
  setCard(...DIM[size]);
  setContent(size);
  setHit(...DIM[size]);
  await placeWall();
  render();
}

// Click area = the card's box (top-right of the window). Outside it, Rust lets clicks through to the desktop.
const setHit = (w, h) => invoke('set_hit_rect', { w: w * k, h: h * k }).catch(() => {});

// Widget scale (tray → Settings → Scale) is a CSS transform on the card around its top-right corner; the window
// itself never resizes for it (that glitched). The wallpaper slice inside gets the inverse scale around the same
// point so the glass stays lined up. Both use the resize spring, so a scale change looks like an S/M/L change.
let k = 1;
function applyScale() {
  card.style.transform = k === 1 ? '' : `scale(${k})`;
  Object.assign($('wall').style, {
    transform: k === 1 ? '' : `scale(${1 / k})`,
    transformOrigin: geo ? `${geo.x + geo.w}px ${geo.y}px` : '',
  });
}

// Wait for the card's height transition to end (every S/M/L pair differs in height), with a fallback timeout.
const cardSettled = () => new Promise(resolve => {
  const done = () => { clearTimeout(t); card.removeEventListener('transitionend', onEnd); resolve(); };
  const onEnd = e => { if (e.target === card && e.propertyName === 'height') done(); };
  const t = setTimeout(done, 800);
  card.addEventListener('transitionend', onEnd);
});

// macOS-style resize. The native window NEVER changes size (always WIN_W×WIN_H in lib.rs), because every
// window resize shows one blank/shifted frame. Only the glass card inside it animates.
// Every size pops its boxes in one by one from the left (then the task rows, one after another) instead of fading
// the whole card at once; the old size pops its boxes out first. Only transform/opacity, so each box is drawn
// once and moved by the GPU.
let popinTimer = null;
async function changeSize(to) {
  if (animating || to === size || !DIM[to]) return; // clicks during an animation are ignored
  animating = true;
  clearTimeout(popinTimer);
  card.classList.remove('popin');
  closeItem(true);
  card.classList.remove('flow', 'shrink');
  card.classList.add('anim');
  hideCalPop();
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
    card.classList.add('popout');
    await sleep(380);
    // 1. 2% squish toward the top-right (via size, not transform, so the glass doesn't shift) while old content fades.
    card.classList.add('press', 'fading');
    setCard(ow * 0.98, oh * 0.98, or);
    await sleep(150);
    // 2. Lay out the new content (still invisible), then spring the card to its target size.
    size = to;
    if (to === 'l') seenRows = new Set();
    card.classList.remove('popout'); // safe now: the content is invisible (.fading)
    setContent(to);
    render();
    card.classList.remove('press');
    // Force a reflow so the browser commits the squished state and the spring starts from there.
    // Not requestAnimationFrame: it stops while the widget is hidden (Show/Hide) and the animation would hang.
    void card.offsetHeight;
    const settled = cardSettled();
    setCard(tw, th, tr);
    // 3. The new boxes pop in one after another while the card springs open.
    card.classList.add('popin');
    card.classList.remove('fading');
    popinTimer = setTimeout(() => card.classList.remove('popin'), 2000); // so 30 s re-renders don't replay it
    await settled;
  } finally {
    card.classList.remove('press', 'fading', 'anim', 'popout');
    animating = false;
    setHit(...DIM[size]);
    updateTone();
  }
}

document.querySelectorAll('.tl').forEach(b => { b.onclick = () => changeSize(b.dataset.size); });

// Widget scale change (tray → Settings → Scale): the boxes pop out, the card springs to its new size (transform,
// no window resize), then the boxes pop back in.
async function changeScale(cap) {
  if (animating) return;
  animating = true;
  closeItem(true);
  hideCalPop();
  clearTimeout(popinTimer);
  card.classList.remove('popin', 'flow', 'shrink');
  const motion = !reduceMotion.matches;
  try {
    if (motion) {
      card.classList.add('anim', 'popout');
      await sleep(380);
      card.classList.add('fading');
      card.classList.remove('popout');
    }
    k = await invoke('set_scale', { cap });
    fitLarge();
    setCard(...DIM[size]);
    setContent(size);
    const settled = motion ? cardSettledTransform() : null;
    applyScale();
    setHit(...DIM[size].map(v => v * 1.05)); // room for the overshoot; tightened below
    render();
    if (motion) {
      await sleep(200);
      card.classList.add('popin');
      card.classList.remove('fading');
      popinTimer = setTimeout(() => card.classList.remove('popin'), 2000);
      await settled;
    }
  } catch { /* keeps the old scale */ } finally {
    card.classList.remove('anim', 'fading', 'popout');
    animating = false;
    setHit(...DIM[size]);
    updateTone();
  }
}
// Wait for the card's transform transition (the scale change), with a fallback timeout.
const cardSettledTransform = () => new Promise(resolve => {
  const done = () => { clearTimeout(t); card.removeEventListener('transitionend', onEnd); resolve(); };
  const onEnd = e => { if (e.target === card && e.propertyName === 'transform') done(); };
  const t = setTimeout(done, 900);
  card.addEventListener('transitionend', onEnd);
});
listen('scale-requested', e => changeScale(e.payload));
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
// Wallpaper check every 2 s: only the path + modified time is compared (cheap); the image is read, blurred and
// cross-faded in only when it actually changed, so a new wallpaper shows within ~3 s.
setInterval(loadWall, 2000);
listen('unhide-all', () => { hidden.clear(); saveSet('hiddenTasks', hidden); render(); });

// Clear data (trash icon in the Large header): the first click asks for confirmation for 3 s; a second click deletes
// the schedule/task cache, the hidden-task list and the notification log. The size and nickname stay.
// Fresh data comes from the extension next time.
let clearTimer = null;
$('trash').append(icon('trash'));
function resetTrash() { $('trash').classList.remove('confirm'); $('trashNote').classList.remove('show'); $('trashNote').textContent = 'Click again to clear'; }
$('trash').onclick = async e => {
  e.stopPropagation();
  const b = $('trash'), n = $('trashNote');
  if (!b.classList.contains('confirm')) {
    b.classList.add('confirm');
    n.classList.add('show');
    clearTimer = setTimeout(resetTrash, 3000);
    return;
  }
  clearTimeout(clearTimer);
  try {
    await invoke('clear_cache');
    data = null;
    hidden.clear(); saveSet('hiddenTasks', hidden);
    notified.clear(); saveSet('notified', notified);
    n.textContent = 'Cleared';
  } catch {
    n.textContent = 'Failed to clear';
  }
  b.classList.remove('confirm');
  render();
  clearTimer = setTimeout(resetTrash, 2000);
};
document.addEventListener('click', e => { if (e.target !== $('ctx')) $('ctx').hidden = true; hideCalPop(); });
$('calPrev').onclick = e => { e.stopPropagation(); calOffset = 0; render(); };
$('calNext').onclick = e => { e.stopPropagation(); calOffset = 1; render(); };
window.addEventListener('blur', () => { $('ctx').hidden = true; hideCalPop(); });
setInterval(render, 30e3);
(async () => {
  settings = await invoke('get_settings').catch(() => ({}));
  setSmallPage(settings.smallPage ?? 0, false);
  if (needsOnboarding()) openNick(false);
  canNotify = (await isPermissionGranted()) || (await requestPermission()) === 'granted';
  await applyLayout();
  loadWall();
  load();
})();
