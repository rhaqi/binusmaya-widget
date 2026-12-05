const $ = id => document.getElementById(id);
const fmt = iso => (iso ? new Date(iso).toLocaleString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-');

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
  a.textContent = 'buka';
  return a;
}

async function render() {
  const { status, message, payload, debug, lastOkAt, appSync } = await chrome.storage.local.get(null);
  $('appSync').textContent = !appSync ? 'Widget: belum pernah dikirim'
    : appSync.okAt ? `Widget: terkirim ${new Date(appSync.okAt).toLocaleTimeString('id-ID')}`
    : `Widget: gagal kirim (${appSync.error}), dicoba lagi di siklus berikutnya`;
  const last = lastOkAt ? `terakhir sukses ${new Date(lastOkAt).toLocaleTimeString('id-ID')}` : 'belum pernah sukses';
  $('status').textContent =
    status === 'needsLogin' ? `Buka BINUSMaya (lms.binus.ac.id) untuk memperbarui · ${last}` :
    status === 'error' ? `Error: ${message} · ${last}` :
    status === 'ok' ? `OK · ${last}` : 'Belum ada data. Buka BINUSMaya dulu.';

  const c = payload?.classes ?? [], t = payload?.tasks ?? [];
  $('nc').textContent = c.length;
  $('nt').textContent = t.length;
  rows($('classes'), c.map(k => [fmt(k.start), k.code, k.course, k.mode, k.location, k.cancelled ? 'BATAL' : '']));
  const checks = debug?.checks ?? {};
  rows($('tasks'), t.map(k => [fmt(k.dueUtc), k.kind, k.title, k.course, k.done == null ? '?' : k.done ? 'sudah' : 'belum',
    checks[k.id] ?? 'tidak dicek', link(k.url)]));
  $('forumError').textContent = [debug?.detailError, debug?.assessKeys && `Field respons tugas: ${debug.assessKeys.join(', ')}`]
    .filter(Boolean).join(' · ');
  rows($('types'), Object.entries(debug?.types ?? {}).map(([type, samples]) => [type, samples.join(' | ')]));
  $('json').textContent = payload ? JSON.stringify(payload, null, 2) : '';
}

$('refresh').onclick = async () => {
  $('status').textContent = 'Mengambil data…';
  await chrome.runtime.sendMessage({ type: 'refresh' });
  render();
};
chrome.storage.onChanged.addListener(render);
render();
