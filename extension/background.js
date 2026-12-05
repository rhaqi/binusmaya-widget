// Aturan keamanan (SPEC bagian 8): header/token hanya disimpan di chrome.storage.session
// dan hanya dikirim ke API BINUSMaya. Jangan pernah console.log header, token, atau body.

const SCHED = 'https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/';
const FORUM = 'https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/';
const ASSESS = 'https://apim-bm7-assessment-prod.azure-api.net/func-bm7-assessment-prod/Assessment/ClassId/';
const MAX_DETAIL = 10;
const KEEP = ['authorization', 'academiccareer', 'institution', 'roid', 'roleid', 'rolename', 'content-type', 'accept'];
const APP_URL = 'http://127.0.0.1:47821/ingest';
const MIN_GAP_MS = 5 * 60 * 1000;

// Hanya rekam request asli dari halaman BINUSMaya (bukan request ulang milik extension ini, bukan preflight OPTIONS).
const fromPage = d => d.initiator === 'https://lms.binus.ac.id' && d.method === 'POST';

chrome.webRequest.onBeforeRequest.addListener(d => {
  if (!fromPage(d)) return;
  const raw = d.requestBody?.raw?.[0]?.bytes;
  if (raw) chrome.storage.session.set({ body: new TextDecoder().decode(raw) });
}, { urls: [SCHED + '*'] }, ['requestBody']);

chrome.webRequest.onBeforeSendHeaders.addListener(d => {
  if (!fromPage(d)) return;
  const headers = {};
  for (const h of d.requestHeaders) if (KEEP.includes(h.name.toLowerCase())) headers[h.name] = h.value;
  if (!Object.keys(headers).some(k => k.toLowerCase() === 'authorization')) return;
  chrome.storage.session.set({ headers }).then(async () => {
    const { lastOkAt = 0 } = await chrome.storage.local.get('lastOkAt');
    // Rekaman baru → refresh, kecuali baru saja sukses (halaman BINUSMaya bisa kirim beberapa request sekaligus).
    if (Date.now() - lastOkAt > MIN_GAP_MS) setTimeout(refresh, 2000);
  });
}, { urls: [SCHED + '*'] }, ['requestHeaders', 'extraHeaders']);

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create('refresh', { periodInMinutes: 30 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create('refresh', { periodInMinutes: 30 }));
chrome.alarms.onAlarm.addListener(a => a.name === 'refresh' && refresh());

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'refresh') { refresh().then(() => reply(true)); return true; }
});

let running = null;
function refresh() { return running ??= doRefresh().then(pushToApp).finally(() => { running = null; }); }

// Kirim data terakhir + status terkini ke app widget. Kalau app tidak menyala, data tetap di storage
// dan otomatis terkirim di siklus berikutnya. Payload tidak pernah berisi token/header/body request.
async function pushToApp() {
  const { payload, status } = await chrome.storage.local.get(['payload', 'status']);
  if (!status) return;
  try {
    const res = await fetch(APP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ? { ...payload, status } : { status }),
    });
    await chrome.storage.local.set({ appSync: res.ok ? { okAt: Date.now() } : { error: `HTTP ${res.status}` } });
  } catch {
    await chrome.storage.local.set({ appSync: { error: 'app widget tidak menyala' } });
  }
}

async function doRefresh() {
  const save = (status, extra = {}) => chrome.storage.local.set({ status, message: null, ...extra });
  const { headers, body } = await chrome.storage.session.get(['headers', 'body']);
  if (!headers) return save('needsLogin');
  if (!body) return save('error', { message: 'Body request jadwal tidak terekam (perlu fallback content script).' });

  try {
    const now = new Date();
    const months = [0, 1].map(i => new Date(now.getFullYear(), now.getMonth() + i, 1));
    const days = [];
    for (const m of months) {
      const res = await fetch(`${SCHED}${m.getFullYear()}-${m.getMonth() + 1}-1`, { method: 'POST', headers, body });
      if (res.status === 401 || res.status === 403) {
        // Token kedaluwarsa: buang rekaman, tunggu user buka BINUSMaya lagi.
        await chrome.storage.session.remove('headers');
        return save('needsLogin');
      }
      if (!res.ok) return save('error', { message: `Jadwal gagal diambil (HTTP ${res.status})` });
      const text = await res.text();
      // 204 / body kosong = bulan itu belum ada jadwal (mis. bulan depan belum diisi kampus), bukan error.
      if (text) days.push(...JSON.parse(text));
    }
    if (!days.length) return save('error', { message: 'Jadwal bulan ini dan bulan depan kosong (HTTP 204).' });
    const { payload, debug, refs } = normalize(days);
    await checkDetails(payload.tasks, refs, headers, debug);
    await save('ok', { payload, debug, lastOkAt: Date.now() });
  } catch (e) {
    await save('error', { message: String(e?.message ?? e) });
  }
}

// Forum: firstResponseDate tahun 0001 = belum membalas.
const forumDone = th => (typeof th?.firstResponseDate === 'string' ? !th.firstResponseDate.startsWith('0001') : null);
// Tugas non-forum: "totalAttemp" (typo dari server) & "lastAttempt". Field "status"/"assessmentStatus" sengaja
// TIDAK dipakai (nilainya "Incomplete" baik sudah maupun belum kumpul). Bentuk tak dikenal → null, bukan "belum".
const assessDone = a => {
  const n = a?.totalAttemp;
  if (n > 0 || (a?.lastAttempt !== undefined && a.lastAttempt !== null)) return true;
  if (n === 0 && a?.lastAttempt === null) return false;
  return null;
};

// Status detail tugas: hanya GET (baca), gabungan forum + non-forum maks MAX_DETAIL per siklus, deadline terdekat dulu.
// Tugas non-forum yang sudah pernah terbukti done=true diingat (ID saja) di storage.local → tidak dicek ulang.
// Gagal di sini tidak menandai needsLogin: jadwal barusan sukses dengan token yang sama. Gagal → done tetap null.
async function checkDetails(tasks, refs, headers, debug) {
  const getHeaders = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'content-type'));
  const { doneAssessments = [] } = await chrome.storage.local.get('doneAssessments');
  const doneIds = new Set(doneAssessments);
  const now = Date.now();
  const checks = (debug.checks = {});
  const errors = [];

  for (const t of tasks) if (t.kind !== 'forum' && doneIds.has(t.id)) { t.done = true; checks[t.id] = 'diingat (sudah)'; }

  const pending = tasks
    .filter(t => Date.parse(t.dueUtc) > now && t.done !== true)
    .filter(t => {
      const r = refs.get(t.id) ?? {};
      return t.kind === 'forum' ? r.threadId : r.classId && r.classSessionContentId;
    })
    .sort((a, b) => Date.parse(a.dueUtc) - Date.parse(b.dueUtc))
    .slice(0, MAX_DETAIL);

  for (const [i, t] of pending.entries()) {
    if (i) await new Promise(r => setTimeout(r, 300));
    const r = refs.get(t.id);
    const url = t.kind === 'forum'
      ? `${FORUM}${r.classId}/Thread/${r.threadId}?originMultiClassId=null`
      : `${ASSESS}${r.classId}/ClassSessionContent/${r.classSessionContentId}/Opening/Platform/Web`;
    try {
      const res = await fetch(url, { headers: getHeaders });
      if (!res.ok) { checks[t.id] = `gagal HTTP ${res.status}`; errors.push(`${t.kind} HTTP ${res.status}`); continue; }
      const data = await res.json();
      t.done = t.kind === 'forum' ? forumDone(data) : assessDone(data);
      if (t.done === null && t.kind !== 'forum') {
        // Nama field saja (tanpa nilai) untuk diagnosa bila bentuk respons berbeda dari dugaan.
        debug.assessKeys = Object.keys(data ?? {}).slice(0, 40);
      }
      checks[t.id] = `dicek: ${t.done == null ? 'tidak terbaca' : t.done ? 'sudah' : 'belum'}`;
      if (t.done === true && t.kind !== 'forum') doneIds.add(t.id);
    } catch (e) {
      checks[t.id] = `gagal (${e?.message ?? e})`;
      errors.push(`${t.kind} ${e?.message ?? e}`);
    }
  }
  if (errors.length) debug.detailError = `Detail tugas gagal: ${[...new Set(errors)].join(', ')}`;
  // Simpan hanya ID yang masih ada di jadwal supaya daftar tidak membengkak.
  const current = new Set(tasks.map(t => t.id));
  await chrome.storage.local.set({ doneAssessments: [...doneIds].filter(id => current.has(id)) });
}

const withTz = (s, tz) => (s && !/(Z|[+-]\d\d:\d\d)$/i.test(s) ? s + tz : s ?? null);
// Tanggal dari API = waktu lokal WIB tanpa offset → tambahkan +07:00 supaya ISO-nya jelas.
const wib = s => withTz(s, '+07:00');
// dueDateUtc kadang datang tanpa "Z" (mis. "2026-12-15T16:30:00"), padahal nilainya UTC.
const utc = s => withTz(s, 'Z');

function normalize(days) {
  const classes = new Map(), tasks = new Map(), types = {}, refs = new Map();
  for (const day of days) {
    for (const it of day.Schedule ?? []) {
      const cp = it.customParam ?? {};
      const seen = (types[it.scheduleType ?? '(kosong)'] ??= []);
      const label = `${it.title} — ${it.content}`;
      if (seen.length < 3 && !seen.includes(label)) seen.push(label);

      if (it.assessmentActivity != null) {
        // Tugas muncul berulang tiap hari selama rentangnya → dedup per assessmentId.
        const id = cp.assessmentId ?? it.scheduleId;
        if (tasks.has(id)) continue;
        refs.set(id, { classId: cp.classId, threadId: cp.threadId, classSessionContentId: cp.classSessionContentId });
        const isForum = cp.assessmentSource === 'Forum';
        tasks.set(id, {
          id,
          title: cp.title ?? it.title,
          course: cp.courseTitleEn ?? it.content,
          courseCode: cp.courseCode ?? null,
          kind: isForum ? 'forum' : 'project',
          activity: it.assessmentActivity,
          dueUtc: utc(cp.dueDateUtc),
          session: cp.sessionNumber != null ? Number(cp.sessionNumber) : null,
          done: null,
          // Format dicocokkan dari navigasi web BINUSMaya. URL halaman tugas non-forum belum diketahui (SPEC 11).
          url: isForum && cp.classId && cp.classSessionId && cp.threadId
            ? `https://lms.binus.ac.id/lms/course/${cp.classId}/session/${cp.classSessionId}/forum/thread/${cp.threadId}`
            : null,
        });
      } else if (it.scheduleType !== 'Event') {
        // shortcut: event kampus (scheduleType "Event") dibuang; kirim terpisah bila setting showEvents dibuat di app.
        classes.set(it.scheduleId, {
          id: it.scheduleId,
          course: it.content,
          code: it.title,
          start: wib(it.dateStart),
          end: wib(it.dateEnd),
          mode: /face/i.test(it.deliveryModeDesc ?? '') ? 'F2F' : 'Online',
          location: it.location ?? null,
          cancelled: !!it.isCancelled,
        });
      }
    }
  }
  const byTime = (a, b) => String(a).localeCompare(String(b));
  return {
    payload: {
      fetchedAt: new Date().toISOString(),
      status: 'ok',
      classes: [...classes.values()].sort((a, b) => byTime(a.start, b.start)),
      tasks: [...tasks.values()].sort((a, b) => byTime(a.dueUtc, b.dueUtc)),
    },
    debug: { types, dayCount: days.length },
    refs,
  };
}
