// Security rules (SPEC section 8): headers and the token live only in chrome.storage.session
// and only ever go to the BINUSMaya API. Never console.log headers, the token or the request body.

const SCHED = 'https://func-bm7-schedule-prod.azurewebsites.net/api/Schedule/Month-v1/';
const FORUM = 'https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Forum/';
// Thread list per class session (POST, but read-only: the forum page itself sends it to list threads).
// The server answers an empty 200 unless Origin is lms.binus.ac.id; rules.json sets that header for these URLs only.
const THREADS = 'https://apim-bm7-prod-web.azure-api.net/func-bm7-forum-prod/Thread/Class/';
const ASSESS = 'https://apim-bm7-assessment-prod.azure-api.net/func-bm7-assessment-prod/Assessment/ClassId/';
const MAX_DETAIL = 10;
const MAX_LISTS = 12; // thread-list calls per refresh, counted separately from MAX_DETAIL
const LIST_DAYS = 14; // sessions that started in the last 14 days get their forum threads listed
const RECHECK_DAYS = 2; // fully replied sessions are skipped, except ones this recent (new threads may appear)
const KEEP = ['authorization', 'academiccareer', 'institution', 'roid', 'roleid', 'rolename', 'content-type', 'accept'];
const APP_URL = 'http://127.0.0.1:47821/ingest';
const MIN_GAP_MS = 5 * 60 * 1000;

// Record only the page's own requests (not this extension's replays, not OPTIONS preflights).
// Chrome sets d.initiator (origin only); Firefox sets d.originUrl (full URL).
const fromPage = d => (d.initiator === 'https://lms.binus.ac.id' || d.originUrl?.startsWith('https://lms.binus.ac.id/')) && d.method === 'POST';

chrome.webRequest.onBeforeRequest.addListener(d => {
  if (!fromPage(d)) return;
  const raw = d.requestBody?.raw?.[0]?.bytes;
  if (raw) chrome.storage.session.set({ body: new TextDecoder().decode(raw) });
}, { urls: [SCHED + '*'] }, ['requestBody']);

const onSendHeaders = d => {
  if (!fromPage(d)) return;
  const headers = {};
  for (const h of d.requestHeaders) if (KEEP.includes(h.name.toLowerCase())) headers[h.name] = h.value;
  if (!Object.keys(headers).some(k => k.toLowerCase() === 'authorization')) return;
  chrome.storage.session.set({ headers }).then(async () => {
    const { lastOkAt = 0 } = await chrome.storage.local.get('lastOkAt');
    // New recording → refresh, unless one just succeeded (the page can fire several requests at once).
    if (Date.now() - lastOkAt > MIN_GAP_MS) setTimeout(refresh, 2000);
  });
};
try {
  chrome.webRequest.onBeforeSendHeaders.addListener(onSendHeaders, { urls: [SCHED + '*'] }, ['requestHeaders', 'extraHeaders']);
} catch {
  // Firefox throws on 'extraHeaders' in extraInfoSpec.
  chrome.webRequest.onBeforeSendHeaders.addListener(onSendHeaders, { urls: [SCHED + '*'] }, ['requestHeaders']);
}

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create('refresh', { periodInMinutes: 30 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create('refresh', { periodInMinutes: 30 }));
chrome.alarms.onAlarm.addListener(a => a.name === 'refresh' && refresh());

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'refresh') { refresh().then(() => reply(true)); return true; }
});

let running = null;
function refresh() { return running ??= doRefresh().then(pushToApp).finally(() => { running = null; }); }

// Send the latest data plus current status to the widget app. If the app isn't running, the data stays
// in storage and goes out on the next cycle. The payload never contains the token, headers or request body.
async function pushToApp() {
  const { payload, status } = await chrome.storage.local.get(['payload', 'status']);
  if (!status) return;
  try {
    const res = await fetch(APP_URL, {
      method: 'POST',
      // Omit Content-Type: application/json so Firefox doesn't send a CORS OPTIONS preflight to tiny_http.
      body: JSON.stringify(payload ? { ...payload, status } : { status }),
    });
    await chrome.storage.local.set({ appSync: res.ok ? { okAt: Date.now() } : { error: `HTTP ${res.status}` } });
  } catch (e) {
    await chrome.storage.local.set({ appSync: { error: e?.message ? `widget app unreachable: ${e.message}` : 'widget app is not running' } });
  }
}

async function doRefresh() {
  const save = (status, extra = {}) => chrome.storage.local.set({ status, message: null, ...extra });
  const { headers, body } = await chrome.storage.session.get(['headers', 'body']);
  if (!headers) return save('needsLogin');
  if (!body) return save('error', { message: 'Schedule request body was not recorded (needs the content-script fallback).' });

  try {
    const now = new Date();
    const months = [0, 1].map(i => new Date(now.getFullYear(), now.getMonth() + i, 1));
    const days = [];
    for (const m of months) {
      const res = await fetch(`${SCHED}${m.getFullYear()}-${m.getMonth() + 1}-1`, { method: 'POST', headers, body });
      if (res.status === 401 || res.status === 403) {
        // Token expired: drop the recording and wait for the user to open BINUSMaya again.
        await chrome.storage.session.remove('headers');
        return save('needsLogin');
      }
      if (!res.ok) return save('error', { message: `Couldn't fetch the schedule (HTTP ${res.status})` });
      const text = await res.text();
      // 204 / empty body = no schedule for that month yet (e.g. next month isn't published), not an error.
      if (text) days.push(...JSON.parse(text));
    }
    if (!days.length) return save('error', { message: 'Both this month and next month came back empty (HTTP 204).' });
    const { payload, debug, refs, sessions } = normalize(days);
    await checkForumLists(payload.tasks, refs, sessions, headers, debug);
    await checkDetails(payload.tasks, refs, headers, debug);
    await save('ok', { payload, debug, lastOkAt: Date.now() });
  } catch (e) {
    await save('error', { message: String(e?.message ?? e) });
  }
}

// Forum: a firstResponseDate in the year 0001 means the user hasn't replied.
const forumDone = th => (typeof th?.firstResponseDate === 'string' ? !th.firstResponseDate.startsWith('0001') : null);
const DAY_MS = 864e5;

// Forums with no deadline (isAssessment false, dateEnd in year 0001) never appear in the schedule, so they're
// found by listing the threads of each recent class session. The list already carries firstResponseDate, so
// no detail call is needed for status. Stored in storage.local.forumSessions (IDs, titles, status; no token),
// so sessions dropped from the schedule (e.g. last month's) and skipped sessions keep their threads.
async function checkForumLists(tasks, refs, sessions, headers, debug) {
  const { forumSessions = {}, doneThreads = [] } = await chrome.storage.local.get(['forumSessions', 'doneThreads']);
  const doneT = new Set(doneThreads);
  const now = Date.now();
  const checks = (debug.checks ??= {});
  const known = new Set([...refs.values()].map(r => r.threadId).filter(Boolean)); // forums that have a deadline
  for (const [id, s] of sessions) forumSessions[id] = { ...forumSessions[id], ...s };
  for (const [id, s] of Object.entries(forumSessions)) if (now - Date.parse(s.start) > LIST_DAYS * DAY_MS) delete forumSessions[id];

  const started = Object.entries(forumSessions)
    .filter(([, s]) => Date.parse(s.start) <= now)
    .sort(([, a], [, b]) => Date.parse(b.start) - Date.parse(a.start)); // newest first
  let calls = 0;
  const errors = [];
  for (const [id, s] of started) {
    const skip = s.cleared && now - Date.parse(s.start) > RECHECK_DAYS * DAY_MS;
    let label = skip ? 'remembered (done)' : 'not checked';
    if (!skip && calls < MAX_LISTS) {
      try {
        const datas = [];
        for (let page = 1; calls < MAX_LISTS; page++) {
          if (calls) await new Promise(r => setTimeout(r, 300));
          calls++;
          const res = await fetch(`${THREADS}${s.classId}/Session/${id}/Paging/${page}`,
            { method: 'POST', headers, body: JSON.stringify({ TotalDataPerPage: 10 }) });
          const text = await res.text();
          // Status + size only (never the body) so an unexpected reply can be compared with DevTools.
          if (!res.ok || !text) throw new Error(`HTTP ${res.status}${text ? '' : ', empty body'}`);
          const j = JSON.parse(text);
          datas.push(...(j?.datas ?? []));
          if (!(j?.datas?.length) || datas.length >= (j.totalData ?? 0)) break;
        }
        for (const th of datas) if (forumDone(th) && th.threadId) doneT.add(th.threadId); // deadline forums too
        s.threads = datas
          .filter(th => th.authorRole === 'Instructor' && th.isAssessment === false && String(th.dateEnd).startsWith('0001'))
          .map(th => {
            const done = forumDone(th);
            const old = s.threads?.find(o => o.id === th.threadId);
            return {
              id: th.threadId, title: th.threadTitle, course: s.course, courseCode: s.code ?? null,
              kind: 'forum', activity: null, dueUtc: null, session: s.session ?? null, done,
              // When the reply was first seen; the widget shows replied threads for 3 days after this.
              doneAt: done ? old?.doneAt ?? new Date().toISOString() : null,
              url: `https://lms.binus.ac.id/lms/course/${s.classId}/session/${id}/forum/thread/${th.threadId}`,
            };
          });
        s.cleared = s.threads.every(t => t.done === true);
        label = null;
      } catch (e) {
        label = `failed ${e?.message ?? e}`;
        errors.push(e?.message ?? String(e));
        // Failure → status unknown, except threads already confirmed replied.
        for (const t of s.threads ?? []) if (t.done !== true) t.done = null;
      }
    }
    for (const t of s.threads ?? []) {
      if (known.has(t.id) || tasks.some(x => x.id === t.id)) continue;
      checks[t.id] = label ?? `checked: ${t.done == null ? 'unreadable' : t.done ? 'done' : 'not yet'}`;
      refs.set(t.id, { classId: s.classId, threadId: t.id }); // for the summary detail call
      tasks.push(t);
    }
  }
  debug.listCalls = calls;
  if (errors.length) debug.listError = `Forum list failed: ${[...new Set(errors)].join(', ')}`;
  // Keep only thread IDs still on the schedule or in a stored session.
  const current = new Set([...known, ...Object.values(forumSessions).flatMap(s => (s.threads ?? []).map(t => t.id))]);
  await chrome.storage.local.set({ forumSessions, doneThreads: [...doneT].filter(id => current.has(id)) });
}
// Non-forum task: "totalAttemp" (the server's typo) and "lastAttempt". "status"/"assessmentStatus" are deliberately
// NOT used: they read "Incomplete" whether or not the work was submitted. Unknown shapes give null, never "not yet".
const assessDone = a => {
  const n = a?.totalAttemp;
  if (n > 0 || (a?.lastAttempt !== undefined && a.lastAttempt !== null)) return true;
  if (n === 0 && a?.lastAttempt === null) return false;
  return null;
};

// Task text → short plain-text summary. Runs in the service worker (no DOMParser), so tags are stripped with
// regexes; the result is only ever shown with textContent. The original HTML is never stored or sent.
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const htmlToText = html => String(html ?? '')
  .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/data:[^\s"')]+/gi, ' ')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === '#'
    ? String.fromCodePoint(parseInt(e[1].toLowerCase() === 'x' ? e.slice(2) : e.slice(1), e[1].toLowerCase() === 'x' ? 16 : 10) || 32)
    : ENT[e.toLowerCase()] ?? m)
  .replace(/\s+/g, ' ')
  .trim();
const clip = (t, n = 180) => {
  if (t.length <= n) return t;
  const cut = t.slice(0, n), i = cut.lastIndexOf(' ');
  return (i > n * 0.6 ? cut.slice(0, i) : cut).replace(/[\s,.;:]+$/, '') + '…';
};
// Forum: threadContentText. Assignment: instructions.instructionDescription, or the attachment name when that's empty.
function summarize(kind, data, debug) {
  if (kind === 'forum') return clip(htmlToText(data?.threadContentText)) || null;
  const ins = data?.instructions;
  const text = clip(htmlToText(ins?.instructionDescription));
  if (text) return text;
  const att = [ins?.attachment].flat().filter(Boolean);
  if (!att.length) return null;
  // shortcut: the attachment's name field isn't confirmed yet; field names go to the popup to check.
  const name = att[0].fileName ?? att[0].name ?? att[0].title ?? att[0].originalFileName;
  if (!name && typeof att[0] === 'object') debug.attachKeys = Object.keys(att[0]).slice(0, 20);
  return `See attachment${name ? `: ${clip(String(name), 120)}` : ''}`;
}

// Task detail status: GET only (read), forums and non-forum tasks share MAX_DETAIL calls per cycle, nearest deadline first.
// Non-forum tasks once confirmed done=true are remembered (IDs only) in storage.local and never rechecked.
// A failure here doesn't set needsLogin, since the schedule just succeeded with the same token. Failure → done stays null.
async function checkDetails(tasks, refs, headers, debug) {
  const getHeaders = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'content-type'));
  const { doneAssessments = [], doneThreads = [], summaries = {} } =
    await chrome.storage.local.get(['doneAssessments', 'doneThreads', 'summaries']);
  const doneIds = new Set(doneAssessments), doneT = new Set(doneThreads);
  const now = Date.now();
  const checks = (debug.checks ??= {});
  const errors = [];

  for (const t of tasks) {
    t.summary = summaries[t.id] || null;
    if (t.dueUtc == null) continue; // no-deadline forums: status already came from the thread list
    const remembered = t.kind === 'forum' ? doneT.has(refs.get(t.id)?.threadId) : doneIds.has(t.id);
    if (remembered) { t.done = true; checks[t.id] = 'remembered (done)'; }
  }

  const canFetch = t => {
    const r = refs.get(t.id) ?? {};
    return t.kind === 'forum' ? r.classId && r.threadId : r.classId && r.classSessionContentId;
  };
  const byDue = (a, b) => (Date.parse(a.dueUtc) || Infinity) - (Date.parse(b.dueUtc) || Infinity);
  const status = tasks
    .filter(t => t.dueUtc != null && Date.parse(t.dueUtc) > now && t.done !== true && canFetch(t))
    .sort(byDue);
  const statusSet = new Set(status);
  // Leftover budget: tasks still on screen with no stored summary (an empty one counts as stored, so it isn't refetched).
  const summaryOnly = tasks
    .filter(t => !statusSet.has(t) && !(t.id in summaries) && (t.dueUtc == null || Date.parse(t.dueUtc) > now) && canFetch(t))
    .sort(byDue);
  const pending = [...status, ...summaryOnly].slice(0, MAX_DETAIL);

  for (const [i, t] of pending.entries()) {
    if (i) await new Promise(r => setTimeout(r, 300));
    const r = refs.get(t.id);
    const url = t.kind === 'forum'
      ? `${FORUM}${r.classId}/Thread/${r.threadId}?originMultiClassId=null`
      : `${ASSESS}${r.classId}/ClassSessionContent/${r.classSessionContentId}/Opening/Platform/Web`;
    try {
      const res = await fetch(url, { headers: getHeaders });
      if (!res.ok) {
        if (statusSet.has(t)) checks[t.id] = `failed HTTP ${res.status}`;
        errors.push(`${t.kind} HTTP ${res.status}`);
        continue;
      }
      const data = await res.json();
      const sum = summarize(t.kind, data, debug);
      summaries[t.id] = sum ?? '';
      t.summary = sum;
      if (!statusSet.has(t)) continue; // summary-only call: status came from elsewhere
      t.done = t.kind === 'forum' ? forumDone(data) : assessDone(data);
      if (t.done === null && t.kind !== 'forum') {
        // Field names only (no values), to debug a response shape we didn't expect.
        debug.assessKeys = Object.keys(data ?? {}).slice(0, 40);
      }
      checks[t.id] = `checked: ${t.done == null ? 'unreadable' : t.done ? 'done' : 'not yet'}`;
      if (t.done === true) t.kind === 'forum' ? doneT.add(r.threadId) : doneIds.add(t.id);
    } catch (e) {
      if (statusSet.has(t)) checks[t.id] = `failed (${e?.message ?? e})`;
      errors.push(`${t.kind} ${e?.message ?? e}`);
    }
  }
  if (errors.length) debug.detailError = `Task detail failed: ${[...new Set(errors)].join(', ')}`;
  // Keep only IDs still on the schedule so the list doesn't grow forever.
  const current = new Set(tasks.map(t => t.id));
  await chrome.storage.local.set({
    doneAssessments: [...doneIds].filter(id => current.has(id)),
    doneThreads: [...doneT],
    summaries: Object.fromEntries(Object.entries(summaries).filter(([id]) => current.has(id))),
  });
}

const withTz = (s, tz) => (s && !/(Z|[+-]\d\d:\d\d)$/i.test(s) ? s + tz : s ?? null);
// API dates are local WIB time with no offset → append +07:00 so the ISO string is unambiguous.
const wib = s => withTz(s, '+07:00');
// dueDateUtc sometimes arrives without its "Z" (e.g. "2026-12-15T16:30:00") even though the value is UTC.
const utc = s => withTz(s, 'Z');

function normalize(days) {
  const classes = new Map(), tasks = new Map(), types = {}, refs = new Map(), sessions = new Map();
  for (const day of days) {
    for (const it of day.Schedule ?? []) {
      const cp = it.customParam ?? {};
      const seen = (types[it.scheduleType ?? '(empty)'] ??= []);
      const label = `${it.title} — ${it.content}`;
      if (seen.length < 3 && !seen.includes(label)) seen.push(label);

      if (it.assessmentActivity != null) {
        // A task repeats on every day of its range → dedup by assessmentId.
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
          // Format taken from navigating the BINUSMaya site. The page URL for non-forum tasks is still unknown (SPEC 11).
          url: isForum && cp.classId && cp.classSessionId && cp.threadId
            ? `https://lms.binus.ac.id/lms/course/${cp.classId}/session/${cp.classSessionId}/forum/thread/${cp.threadId}`
            : null,
        });
      } else if (it.scheduleType !== 'Event') {
        if (cp.classId && cp.classSessionId && !sessions.has(cp.classSessionId)) {
          sessions.set(cp.classSessionId, {
            classId: cp.classId, start: wib(it.dateStart), course: it.content, code: it.title,
            session: cp.sessionNumber != null ? Number(cp.sessionNumber) : null,
          });
        }
        // shortcut: campus events (scheduleType "Event") are dropped; send them separately once the app has a showEvents setting.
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
    sessions,
  };
}
