const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { openUrl } = window.__TAURI__.opener;
const { sendNotification, isPermissionGranted, requestPermission } = window.__TAURI__.notification;

// Ikon garis tipis (path dari Tabler Icons, MIT), disimpan lokal — tanpa CDN.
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
// Jumlah baris maksimum per ukuran widget (S hanya menampilkan kelas berikutnya).
const ROWS = { s: { today: 0, tasks: 0 }, m: { today: 4, tasks: 6 }, l: { today: 9, tasks: 14 } };
let size = 'm';
const LOCALE = 'en-GB';
const hm = d => d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayLabel = d => d.toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const sameDay = (a, b) => a.toDateString() === b.toDateString();

// Sisa waktu ringkas: "45m", "6h", "5d".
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
// Disimpan lokal di webview: ID tugas yang disembunyikan (klik kanan) dan notifikasi yang sudah terkirim.
const loadSet = key => new Set(JSON.parse(localStorage.getItem(key) ?? '[]'));
const saveSet = (key, set) => localStorage.setItem(key, JSON.stringify([...set]));
const hidden = loadSet('hiddenTasks');
const notified = loadSet('notified');

// Notifikasi sekali saat sisa <= 24 jam dan sekali saat <= 3 jam (yang 3 jam juga menandai 24 jam).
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
  // Tetap di dalam kartu: di luar kartu klik diteruskan ke desktop, jadi menu di sana tak bisa diklik.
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

  // Kapsul Berikutnya / Sekarang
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

  // Hari ini
  $('todayList').replaceChildren(...(today.length
    ? today.slice(0, ROWS[size].today).map(c => {
        const past = c.e <= now;
        return el('div', `row${past || c.cancelled ? ' dim' : ''}`,
          el('span', 't', hm(c.s)), el('span', 'name', c.course),
          el('span', 'due', c.cancelled ? 'cancelled' : past ? icon('check') : ''));
      })
    : [el('div', 'empty', 'No classes today')]));

  // Tugas dan forum: yang belum lewat deadline; yang sudah dibalas di bawah dan dibuang dulu bila list penuh.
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
  // Di ukuran S catatan disembunyikan (tak muat); jam & ikon refresh jadi kuning + tooltip sebagai gantinya.
  const meta = document.querySelector('.meta');
  meta.classList.toggle('warn', !!$('note').textContent);
  meta.title = $('note').textContent;
}

// Kaca buram: wallpaper desktop di-blur dan diposisikan seolah widget tembus pandang.
// Blur dihitung SEKALI di canvas (per wallpaper/monitor), lalu dipakai sebagai gambar biasa. Dulu pakai CSS
// filter: blur() pada elemen seukuran monitor → dihitung ulang tiap frame animasi ganti ukuran → stutter.
let wallKey = null, wallImg = null, wallFit = 4, geo = null;
let wallBuilt = null, wallBlobUrl = null, fitted = null; // fitted: wallpaper ukuran monitor ×K, belum di-blur
const K = 0.25; // resolusi kerja canvas (gambar yang sudah buram tidak perlu resolusi penuh)

// Wallpaper digambar ke canvas seukuran monitor ×K dengan mode tampil Windows
// (0 center, 1 tile, 2 stretch, 3 fit, 4 fill, 5 span). shortcut: center/tile/span diperlakukan seperti fill.
function drawFitted() {
  const W = Math.max(1, Math.round(geo.monW * K)), H = Math.max(1, Math.round(geo.monH * K));
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H });
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000'; // mode "fit" menyisakan pinggiran → hitam, bukan tembus
  ctx.fillRect(0, 0, W, H);
  const iw = wallImg.naturalWidth, ih = wallImg.naturalHeight;
  if (wallFit === 2) ctx.drawImage(wallImg, 0, 0, W, H);
  else {
    const s = wallFit === 3 ? Math.min(W / iw, H / ih) : Math.max(W / iw, H / ih);
    ctx.drawImage(wallImg, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
  }
  return c;
}

// Blur + saturasi sekali jadi. Tepi dulu "dijulurkan" (edge clamp) supaya blur di tepi monitor tidak memudar gelap —
// widget menempel di tepi kanan atas, jadi tepi itu kelihatan.
function buildWall() {
  if (!wallImg?.naturalWidth || !geo) return;
  const key = `${wallKey}|${geo.monW}x${geo.monH}`;
  if (key === wallBuilt) return;
  fitted = drawFitted();
  const W = fitted.width, H = fitted.height, blur = 12 * K, m = Math.ceil(blur * 3);
  const pad = Object.assign(document.createElement('canvas'), { width: W + 2 * m, height: H + 2 * m });
  const p = pad.getContext('2d');
  p.drawImage(fitted, m, m);
  p.drawImage(fitted, 0, 0, W, 1, m, 0, W, m);              // atas
  p.drawImage(fitted, 0, H - 1, W, 1, m, H + m, W, m);      // bawah
  p.drawImage(pad, m, 0, 1, H + 2 * m, 0, 0, m, H + 2 * m); // kiri (termasuk sudut)
  p.drawImage(pad, W + m - 1, 0, 1, H + 2 * m, W + m, 0, m, H + 2 * m); // kanan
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

// Wallpaper terang → kaca digelapkan sedikit (--dim) supaya teks putih tetap terbaca.
// Area wallpaper tepat di bawah widget diukur dari canvas yang sama.
function updateTone() {
  if (!fitted || !geo) return;
  const ctx = fitted.getContext('2d', { willReadFrequently: true });
  // Hanya area kartu (jendela lebih besar dari kartu; kartu menempel di pojok kanan atasnya).
  const [cw, ch] = DIM[size];
  const px = ctx.getImageData(Math.round((geo.x + geo.w - cw) * K), Math.round(geo.y * K),
    Math.max(1, Math.round(cw * K)), Math.max(1, Math.round(ch * K))).data;
  // Persentil 80, bukan rata-rata: sebagian kecil area terang saja sudah bikin teks di situ tak terbaca.
  const ls = [];
  for (let i = 0; i < px.length; i += 4) ls.push((0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255);
  ls.sort((a, b) => a - b);
  const lum = ls[Math.floor(ls.length * 0.8)];
  // Gelap (<0.35) tidak diubah; makin terang makin gelap kacanya, maksimal 0.22 (sisanya dibantu bayangan teks).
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
    URL.revokeObjectURL(url); // piksel sudah ada di img; yang ditampilkan nanti hasil canvas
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

// Ukuran kartu per mode: [lebar, tinggi, radius sudut]. Lebar/tinggi HARUS sama dengan SIZES di lib.rs.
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
  // Ditambat ke tepi KANAN jendela, yang tidak pernah bergeser saat ganti ukuran → kaca tetap selaras selama animasi.
  Object.assign($('wall').style, {
    left: 'auto', right: `${-(geo.monW - geo.x - geo.w)}px`, top: `${-geo.y}px`,
    width: `${geo.monW}px`, height: `${geo.monH}px`,
  });
  buildWall(); // hanya bekerja bila wallpaper/ukuran monitor berubah
  updateTone();
}

async function applyLayout() {
  if (animating) return; // changeSize memanggil placeWall sendiri di akhir animasi
  size = await invoke('get_size');
  setCard(...DIM[size]);
  setContent(size);
  setHit(...DIM[size]);
  await placeWall();
  render();
}

// Area klik = kotak kartu (pojok kanan atas jendela). Di luarnya, Rust meneruskan klik ke desktop.
const setHit = (w, h) => invoke('set_hit_rect', { w, h }).catch(() => {});

// Tunggu transisi tinggi kartu selesai (semua pasangan S/M/L beda tinggi), dengan batas waktu cadangan.
const cardSettled = () => new Promise(resolve => {
  const done = () => { clearTimeout(t); card.removeEventListener('transitionend', onEnd); resolve(); };
  const onEnd = e => { if (e.target === card && e.propertyName === 'height') done(); };
  const t = setTimeout(done, 800);
  card.addEventListener('transitionend', onEnd);
});

// Ganti ukuran ala macOS. Jendela Windows TIDAK pernah diubah ukurannya (selalu WIN_W×WIN_H di lib.rs):
// setiap resize jendela memunculkan 1 frame kosong/bergeser. Yang beranimasi hanya kartu kaca di dalamnya.
async function changeSize(to) {
  if (animating || to === size || !DIM[to]) return; // klik saat animasi berjalan diabaikan
  animating = true;
  const [ow, oh, or] = DIM[size], [tw, th, tr] = DIM[to];
  try {
    await invoke('set_size', { size: to });
    // Selama animasi area klik = gabungan ukuran lama & baru (+ ruang overshoot), dipersempit di akhir.
    setHit(Math.max(ow, tw * 1.05), Math.max(oh, th * 1.05));
    if (reduceMotion.matches) {
      size = to;
      setCard(tw, th, tr);
      setContent(to);
      render();
      return;
    }
    // 1. Squish 2% ke pojok kanan atas (ukuran, bukan transform, supaya kaca tidak ikut bergeser) + isi lama memudar.
    card.classList.add('press', 'fading');
    setCard(ow * 0.98, oh * 0.98, or);
    await sleep(150);
    // 2. Isi baru disusun (masih tak terlihat), lalu kartu memegas ke ukuran tujuan.
    size = to;
    setContent(to);
    render();
    card.classList.remove('press');
    // Paksa browser "mencatat" keadaan squish dulu (reflow) supaya transisi pegas mulai dari situ.
    // Bukan requestAnimationFrame: itu berhenti saat widget disembunyikan (Show/Hide) → animasi macet.
    void card.offsetHeight;
    const settled = cardSettled();
    setCard(tw, th, tr);
    // 3. Isi baru muncul (fade + scale 0.96→1) saat kartu hampir sampai.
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
// Cek tiap menit apakah slideshow berganti gambar (murah: gambar hanya dimuat bila berubah).
setInterval(loadWall, 60e3);
listen('unhide-all', () => { hidden.clear(); saveSet('hiddenTasks', hidden); render(); });

// "Clear data" (ukuran L): klik sekali → minta konfirmasi 3 detik; klik lagi → hapus cache jadwal/tugas,
// daftar tugas tersembunyi & catatan notifikasi. Ukuran widget tetap. Data baru datang dari extension berikutnya.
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
