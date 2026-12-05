const $ = id => document.getElementById(id);
const fmt = iso => (iso ? new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-');
const time = ms => new Date(ms).toLocaleTimeString('en-GB');

function rows(table, list) {
  table.replaceChildren(...list.map(cells => {
    const tr = document.createElement('tr');
    for (const c of cells) { const td = document.createElement('td'); td.append(c ?? '-'); tr.append(td); }
    return tr;
  }));
}

function link(url) {
  if (!url) return '';
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.textContent = 'open';
  return a;
}

// Text with a hover tooltip (the task summary), so the table stays narrow.
function withTip(text, tip) {
  const s = document.createElement('span');
  s.textContent = text;
  s.title = tip;
  return s;
}

async function render() {
  const { status, message, payload, debug, lastOkAt, appSync } = await chrome.storage.local.get(null);
  $('appSync').textContent = !appSync ? 'Widget: nothing sent yet'
    : appSync.okAt ? `Widget: sent at ${time(appSync.okAt)}`
    : `Widget: couldn't send (${appSync.error}), will retry next cycle`;
  const last = lastOkAt ? `last success ${time(lastOkAt)}` : 'never succeeded yet';
  $('status').textContent =
    status === 'needsLogin' ? `Open BINUSMaya (lms.binus.ac.id) to refresh · ${last}` :
    status === 'error' ? `Error: ${message} · ${last}` :
    status === 'ok' ? `OK · ${last}` : 'No data yet. Open BINUSMaya first.';

  const c = payload?.classes ?? [], t = payload?.tasks ?? [];
  $('nc').textContent = c.length;
  $('nt').textContent = t.length;
  rows($('classes'), c.map(k => [fmt(k.start), k.code, k.course, k.mode, k.location, k.cancelled ? 'CANCELLED' : '']));
  const checks = debug?.checks ?? {};
  rows($('tasks'), t.map(k => [k.dueUtc ? fmt(k.dueUtc) : 'no deadline', k.kind, withTip(k.title, k.summary ?? 'no summary yet'), k.course, k.done == null ? '?' : k.done ? 'done' : 'not yet',
    checks[k.id] ?? 'not checked', link(k.url)]));
  $('forumError').textContent = [debug?.detailError, debug?.listError, debug?.assessKeys && `Task response fields: ${debug.assessKeys.join(', ')}`,
    debug?.attachKeys && `Attachment fields: ${debug.attachKeys.join(', ')}`]
    .filter(Boolean).join(' · ');
  $('lists').textContent = debug?.listCalls != null ? `Forum thread lists fetched this refresh: ${debug.listCalls} (max 12)` : '';
  rows($('types'), Object.entries(debug?.types ?? {}).map(([type, samples]) => [type, samples.join(' | ')]));
  $('json').textContent = payload ? JSON.stringify(payload, null, 2) : '';
}

$('refresh').onclick = async () => {
  $('status').textContent = 'Fetching…';
  await chrome.runtime.sendMessage({ type: 'refresh' });
  render();
};
chrome.storage.onChanged.addListener(render);
render();
