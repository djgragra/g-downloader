'use strict';

const state = {
  tasks: [],
  selectedId: null,
  editing: null, // working copy of the task currently shown in the editor
  mode: 'dashboard', // 'empty' | 'task' | 'settings' | 'dashboard'
  settings: null,
  logsByTask: {},
  queue: [], // upcoming schedule fires, time-sorted
  activeDownloads: {}, // taskId -> { name, pct, received, total }
  categoryFilter: null, // set from the dashboard "by category" card, filters the sidebar task list
  // search / filter / sort of the task lists; sort and filter are remembered between sessions
  view: { search: '', filter: 'all', sortSide: 'category', sortPage: 'next', toolbarOpen: true }
};

let lastFocusedTemplateInput = null;

const PLACEHOLDERS = [
  { label: '{date:yyyyMMdd}', desc: 'Data odierna, es. 20260921' },
  { label: '{date:yyyy-MM-dd}', desc: 'Data ISO' },
  { label: '{time:HHmmss}', desc: 'Ora corrente' },
  { label: '{date+1h:H}', desc: 'Ora successiva (es. 7 alle 6:57); anche -1d, +30m ...' },
  { label: '{tz:lower}', desc: 'Fuso orario del PC (gmt/bst, cet/cest); anche {tz:Europe/London:upper}' },
  { label: '{dst:bst|gmt}', desc: "Primo testo con l'ora legale, secondo senza; anche {dst@Europe/London:bst|gmt}" },
  { label: '{seq:4}', desc: 'Contatore progressivo (0001, 0002, ...)' },
  { label: '{rand:6}', desc: 'Stringa casuale' }
];

// ---------- utils ----------
function uid() {
  return 'id-' + Math.random().toString(36).slice(2, 10);
}

const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.wma'];

function toFileUrl(p) {
  let s = String(p).replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  return 'file://' + encodeURI(s).replace(/#/g, '%23');
}

// Formats a Date as the local (not UTC) "YYYY-MM-DDTHH:mm" string a
// datetime-local input expects.
function toDatetimeLocalValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Clones a schedule shifted 1 hour forward, for the "Duplica +1 ora" button —
// handy for recurring drops like an hourly news bulletin.
function shiftScheduleByHour(sched) {
  const clone = JSON.parse(JSON.stringify(sched));
  clone.id = uid();
  delete clone.lastFired;
  delete clone.fired;
  if (clone.type === 'once' && clone.datetime) {
    const d = new Date(clone.datetime);
    d.setHours(d.getHours() + 1);
    clone.datetime = toDatetimeLocalValue(d);
  } else if (clone.type === 'interval' && clone.startAt) {
    const d = new Date(clone.startAt);
    d.setHours(d.getHours() + 1);
    clone.startAt = toDatetimeLocalValue(d);
  }
  return clone;
}

// Stamps a schedule as "just (re)configured now": prevents the scheduler from treating
// an already-passed occurrence (computed from the new definition) as a missed run to
// fire immediately — only occurrences strictly after this moment can trigger it.
function rearmSchedule(sched) {
  sched.lastFired = new Date().toISOString();
  if (sched.type === 'once') sched.fired = false;
}

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (cur[k] == null) cur[k] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function cleanPathForDisplay(p) {
  let s = String(p ?? '').trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) s = s.slice(1, -1);
  }
  // Only unescape backslash+space (shell paste artifact), not every backslash —
  // a bare "\X" is a normal Windows path separator, not an escape sequence.
  s = s.replace(/\\ /g, ' ');
  return s.trim();
}

// ---------- generic modal ----------
function openModal(html) {
  const overlay = document.getElementById('app-modal-overlay');
  document.getElementById('app-modal-box').innerHTML = `<button type="button" class="modal-close" data-close-app-modal title="${escapeHtml(L("Chiudi"))}">✕</button>${html}`;
  overlay.classList.add('open');
}

function closeModal() {
  document.getElementById('app-modal-overlay').classList.remove('open');
  if (state.modalOnClose) {
    const fn = state.modalOnClose;
    state.modalOnClose = null;
    fn();
  }
}

// ---------- updates ----------
// One state, shown both in the bar at the top and in Settings -> Updates (apps/COMMON-FEATURES.md, section 4):
// 'available' -> 'downloading' -> 'ready' (installer downloaded and verified), or 'error'; 'updated' after the install.
const upd = { state: null, info: null, text: '', pct: 0, hidden: false, retry: null, lastCheck: null, startup: null };

function updateErrorText(code, extra) {
  const known = {
    'checksum-mismatch': L('il file scaricato non corrisponde al checksum della release ed è stato eliminato'),
    'no-installer': L('nella release non c\'è un installer per questo sistema'),
    'no-checksums': L('nella release manca il checksum SHA-256 dell\'installer'),
    'no-update': L('nessun aggiornamento disponibile'),
    stalled: L('il download si è fermato: nessun dato ricevuto per un minuto'),
    busy: L('{n} download in corso: riprova quando sono finiti (chiudere ora li interromperebbe)', { n: extra?.count || 1 })
  };
  return known[code] || code;
}

function setUpdateState(stateName, text, info) {
  upd.state = stateName;
  upd.text = text;
  if (info) upd.info = info;
  if (stateName !== 'downloading') upd.pct = 0;
  upd.hidden = false;
  paintUpdate();
}

function installLabel() {
  return window.api.platform === 'win32' ? L('Chiudi e installa') : L('Apri installer');
}

// The buttons of the current state (same in the bar and in Settings).
function updateButtons(s) {
  const b = (action, label, cls = '') => `<button class="btn btn-sm ${cls}" data-upd="${action}">${escapeHtml(label)}</button>`;
  if (s === 'available') return b('download', L('Scarica e installa')) + b('later', L('Ricordamelo dopo')) + b('skip', L('Salta questa versione')) + b('notes', L('Note di rilascio'));
  if (s === 'downloading') return b('cancel', L('Annulla'));
  if (s === 'ready') return b('install', installLabel(), 'btn-install');
  if (s === 'error') return b('retry', L('Riprova')) + b('page', L('Apri pagina di download'));
  if (s === 'updated') return upd.startup?.whatsNew ? b('whatsnew', L('Novità')) : '';
  return '';
}

// Draws the shared state into the bar and, when Settings is open, into its Updates card.
function paintUpdate() {
  const s = upd.state;
  let bar = document.getElementById('update-banner');
  if (!s || upd.hidden) {
    bar?.remove();
  } else {
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'update-banner';
      bar.className = 'update-banner';
      document.querySelector('.main').prepend(bar);
    }
    bar.classList.toggle('ready', s === 'ready' || s === 'updated');
    bar.classList.toggle('error', s === 'error');
    const notes = s === 'available' && upd.info?.notes ? `<div class="update-notes">${escapeHtml(upd.info.notes)}</div>` : '';
    bar.innerHTML = `
      <div class="update-banner-main">
        <span class="update-banner-text">${escapeHtml(upd.text)}</span>
        ${s === 'downloading' ? `<span class="upd-progress"><i style="width:${upd.pct}%"></i></span>` : ''}
        ${updateButtons(s)}
        ${s !== 'downloading' ? `<button class="btn btn-sm" data-upd="hide" title="${escapeHtml(L('Nascondi'))}">×</button>` : ''}
      </div>${notes}`;
  }

  const box = document.getElementById('update-box');
  if (!box) return;
  const color = { error: 'var(--err)', ready: 'var(--ok)', available: 'var(--warn)', updated: 'var(--ok)' }[s];
  box.innerHTML = s
    ? `<div class="btn-row">${updateButtons(s)}</div>
       ${s === 'downloading' ? `<span class="upd-progress upd-progress-settings"><i style="width:${upd.pct}%"></i></span>` : ''}
       <span class="hint" style="color:${color || 'inherit'}">${escapeHtml(upd.text)}</span>`
    : '';
  const check = document.getElementById('btn-check-updates');
  if (check) check.disabled = s === 'downloading';
}

function paintLastCheck() {
  const el = document.getElementById('update-last-check');
  if (!el) return;
  const c = upd.lastCheck;
  el.textContent = c ? `${L('Ultimo controllo:')} ${fmtDate(new Date(c.at).toISOString())} — ${c.ok ? L('riuscito') : L('non riuscito: {error}', { error: c.error || '' })}` : L('Ultimo controllo: mai');
  el.style.color = c && !c.ok ? 'var(--err)' : '';
}

// info comes from the main process: { ..., banner: 'show' | 'skipped' | 'snoozed' | 'none' }
function showUpdateBanner(info) {
  if (!info?.available || info.banner !== 'show') return;
  // never go back to "available" while downloading, or once this version is ready to install
  if (upd.state === 'downloading' || (upd.state === 'ready' && upd.info?.latest === info.latest)) return;
  setUpdateState('available', L('Nuova versione {latest} disponibile (installata: {current}).', { latest: info.latest, current: info.current }), info);
}

async function startUpdateDownload() {
  if (upd.state === 'downloading') return;
  const v = upd.info?.latest || '';
  upd.retry = 'download';
  setUpdateState('downloading', L('Download della versione {v}…', { v }));
  const res = await window.api.updates.download();
  if (res.ok) {
    const text =
      window.api.platform === 'win32'
        ? L('Versione {v} scaricata e verificata (SHA-256). "Chiudi e installa" chiude G-Downloader (i download pianificati si fermano) e avvia l\'installazione; al termine l\'app si riapre.', { v })
        : window.api.platform === 'darwin'
          ? L('Versione {v} scaricata e verificata (SHA-256). "Apri installer" apre il file .dmg: chiudi G-Downloader con "Esci" dall\'icona nella barra dei menu e trascina la nuova versione in Applicazioni.', { v })
          : L('Versione {v} scaricata e verificata (SHA-256). "Apri installer" mostra il file AppImage nella cartella: chiudi G-Downloader con "Esci" e avvia il nuovo file.', { v });
    setUpdateState('ready', text);
  } else if (res.error === 'cancelled') {
    if (upd.info?.available) setUpdateState('available', L('Nuova versione {latest} disponibile (installata: {current}).', { latest: upd.info.latest, current: upd.info.current }));
  } else {
    setUpdateState('error', L('Download dell\'aggiornamento non riuscito: {error}', { error: updateErrorText(res.error) }));
  }
}

async function installUpdate() {
  upd.retry = 'install';
  const res = await window.api.updates.install();
  if (!res.ok) setUpdateState('error', L('Installazione non avviata: {error}', { error: updateErrorText(res.error, res) }));
}

function showWhatsNew(n) {
  if (!n) return;
  const w = n.whatsNew;
  openModal(`
    <h3>${escapeHtml(L('Novità della versione {v}', { v: n.version }))}${w?.date ? ` <span class="hint">${escapeHtml(w.date)}</span>` : ''}</h3>
    ${w ? `<ul class="whatsnew-list">${w.bullets.map((x) => `<li>${renderInlineMarkdown(x)}</li>`).join('')}</ul>` : `<p class="hint">${escapeHtml(L('Nessuna nota per questa versione.'))}</p>`}
    <div class="btn-row"><button class="btn btn-primary" data-close-app-modal>${escapeHtml(L('Chiudi'))}</button></div>`);
  state.modalOnClose = () => window.api.updates.startupAck(); // seen: the banner "Updated to X" stays until it is closed
}

// bold and code of the changelog, nothing else (the text is escaped first)
function renderInlineMarkdown(text) {
  return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>').replace(/\*(.+?)\*/g, '<i>$1</i>');
}

async function handleUpdateAction(action) {
  if (action === 'download') startUpdateDownload();
  else if (action === 'install') installUpdate();
  else if (action === 'retry') (upd.retry === 'install' ? installUpdate() : startUpdateDownload());
  else if (action === 'cancel') window.api.updates.cancel();
  else if (action === 'page' || action === 'notes') window.api.updates.open(upd.info?.pageUrl || upd.info?.url);
  else if (action === 'later') {
    await window.api.updates.remindLater();
    upd.state = null;
    paintUpdate();
  } else if (action === 'skip') {
    await window.api.updates.skip(upd.info?.latest);
    upd.state = null;
    paintUpdate();
  } else if (action === 'whatsnew') showWhatsNew(upd.startup);
  else if (action === 'hide') {
    upd.hidden = true;
    if (upd.state === 'updated') window.api.updates.startupAck();
    paintUpdate();
  }
}

function onUpdateProgress({ received, total }) {
  if (upd.state !== 'downloading') return;
  const mb = (n) => (n / 1048576).toFixed(0);
  upd.pct = total ? Math.round((received * 100) / total) : 0;
  upd.text =
    L('Download della versione {v}…', { v: upd.info?.latest || '' }) +
    (total ? ` ${upd.pct}% (${mb(received)}/${mb(total)} MB)` : ` ${mb(received)} MB`);
  paintUpdate();
}

// At start: what the main process already knows (a check done, an installer ready, a first start after an update).
async function initUpdates() {
  const st = await window.api.updates.state();
  upd.lastCheck = st.state?.lastCheck || null;
  if (st.ready && st.last?.available) {
    upd.info = st.last;
    setUpdateState('ready', L('Versione {v} scaricata e verificata (SHA-256).', { v: st.ready.version }));
  } else if (st.last) showUpdateBanner(st.last);
  const startup = await window.api.updates.startup();
  if (startup) {
    upd.startup = startup;
    setUpdateState('updated', L('Aggiornato a G-Downloader {v}.', { v: startup.version }));
    showWhatsNew(startup);
  }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

// Two independent settings: dateFormatStyle controls the NUMERIC layout (day/month
// order, 24h vs AM/PM) — built manually here so it never depends on locale data.
// language controls the TEXTUAL weekday/month names (via nameLocale, Intl-driven).
const LANG_LOCALE = { it: 'it-IT', en: 'en-US', es: 'es-ES' };

function nameLocale() {
  return LANG_LOCALE[state.settings?.language] || 'it-IT';
}

function dateKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// ---------- category colors & task icons ----------
// Every category gets a color automatically (stable hash of its name over a palette);
// Settings -> "Categorie e colori" can override it per category.
const CATEGORY_PALETTE = ['#5b8cff', '#a478f0', '#38c6d9', '#35c98f', '#e6b450', '#ef6bab', '#ff8a4c', '#7bd88f', '#c084fc', '#4dd0e1', '#f2727f', '#8fb339'];

function autoCategoryColor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CATEGORY_PALETTE[h % CATEGORY_PALETTE.length];
}

function categoryColor(name) {
  const key = (name || '').trim();
  if (!key) return '#9aa1ae';
  const custom = state.settings?.categoryColors?.[key];
  return /^#[0-9a-f]{6}$/i.test(custom || '') ? custom : autoCategoryColor(key);
}

const FILE_TYPES = [
  { icon: '🎵', label: 'Audio', ext: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'wma', 'aif', 'aiff', 'opus'] },
  { icon: '🎬', label: 'Video', ext: ['mp4', 'mov', 'avi', 'mkv', 'wmv', 'webm', 'mpg', 'mpeg', 'm4v'] },
  { icon: '📦', label: 'Archivio', ext: ['zip', 'rar', '7z', 'gz', 'tar', 'tgz', 'bz2', 'xz'] },
  { icon: '📕', label: 'PDF', ext: ['pdf'] },
  { icon: '📄', label: 'Documento', ext: ['doc', 'docx', 'odt', 'rtf', 'txt', 'md'] },
  { icon: '🧮', label: 'Foglio di calcolo', ext: ['xls', 'xlsx', 'csv', 'ods'] },
  { icon: '🖼️', label: 'Immagine', ext: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff'] },
  { icon: '🧾', label: 'Dati', ext: ['json', 'xml', 'yaml', 'yml', 'sql', 'log'] },
  { icon: '⚙️', label: 'Programma', ext: ['exe', 'msi', 'dmg', 'appimage', 'deb', 'rpm'] }
];

// Icon by the kind of file the task downloads, guessed from the saved name (or the source
// when the name comes from it). Placeholders like {date:yyyyMMdd} are ignored.
function fileTypeOf(task) {
  const name =
    task.filenameMode === 'fixed'
      ? task.fixedFilename
      : task.filenameMode === 'template'
        ? task.filenameTemplate
        : task.sourceType === 'local'
          ? task.localPath
          : task.url;
  const clean = String(name || '').replace(/\{[^}]*\}/g, '').split(/[?#]/)[0];
  const ext = (clean.match(/\.([A-Za-z0-9]{1,8})$/) || [])[1]?.toLowerCase();
  const found = FILE_TYPES.find((t) => t.ext.includes(ext));
  return found || { icon: '📥', label: 'File' };
}

function taskIcon(task) {
  const ft = fileTypeOf(task);
  const src = task.sourceType === 'local' ? L('file locale/rete') : 'web';
  return `<span class="task-icon" title="${escapeHtml(L(ft.label))} · ${src}">${ft.icon}</span>`;
}

function categoryDot(name) {
  return `<i class="cat-dot" style="background:${categoryColor(name)}"></i>`;
}

function categoryPill(name, cls = 'task-card-cat') {
  const c = categoryColor(name);
  return `<span class="${cls}" style="color:${c};background:${c}22;border-color:${c}66">${escapeHtml(name)}</span>`;
}

// Date/time layout comes from the "formato data e ora" preset (Settings). Default 'auto':
// Italian/Spanish -> 24h + DD/MM/YYYY, English -> AM/PM + MM/DD/YYYY. The language only
// drives the TEXTUAL day/month names (nameLocale).
const FORMAT_PRESETS = {
  it: { label: '24 ore, GG/MM/AAAA (Italia, Spagna)', h12: false, order: 'dmy', sep: '/' },
  us: { label: 'AM/PM, MM/GG/AAAA (USA, Regno Unito anglosassone)', h12: true, order: 'mdy', sep: '/' },
  gb: { label: '24 ore, GG/MM/AAAA (Regno Unito)', h12: false, order: 'dmy', sep: '/' },
  iso: { label: '24 ore, AAAA-MM-GG (internazionale ISO)', h12: false, order: 'ymd', sep: '-' },
  au: { label: 'AM/PM, GG/MM/AAAA', h12: true, order: 'dmy', sep: '/' }
};

function activePreset() {
  const st = state.settings || {};
  if (FORMAT_PRESETS[st.formatPreset]) return FORMAT_PRESETS[st.formatPreset];
  const legacyUs = st.formatPreset === undefined && st.dateFormatStyle === 'en';
  return FORMAT_PRESETS[legacyUs || st.language === 'en' ? 'us' : 'it'];
}

function fmtTime(date, withSeconds) {
  const min = pad2(date.getMinutes());
  const sec = withSeconds ? `:${pad2(date.getSeconds())}` : '';
  if (activePreset().h12) {
    const h12 = date.getHours() % 12 || 12;
    return `${h12}:${min}${sec} ${date.getHours() < 12 ? 'AM' : 'PM'}`;
  }
  return `${pad2(date.getHours())}:${min}${sec}`;
}

// Short date (no year) + time, e.g. "25/09, 07:57" or "09/25, 7:57 AM".
function fmtDate(d) {
  if (!d) return '—';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '—';
  const { order, sep } = activePreset();
  const dd = pad2(date.getDate());
  const mm = pad2(date.getMonth() + 1);
  const datePart = order === 'mdy' ? `${mm}${sep}${dd}` : order === 'ymd' ? `${mm}${sep}${dd}` : `${dd}${sep}${mm}`;
  return `${datePart}, ${fmtTime(date, false)}`;
}

// ---------- data loading ----------
async function loadTasks() {
  state.tasks = await window.api.tasks.list();
}

async function refreshSidebar() {
  await loadTasks();
  renderSidebar();
  if (state.mode === 'dashboard') renderDashboard();
  if (state.mode === 'tasks') renderTasksPage();
}

// ---------- sidebar ----------
// The calendar exception that applies today, if any (src/exceptions.js).
function exceptionToday(task) {
  const d = new Date();
  const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const list = [...(task.exceptions || []), ...(task.autoExceptions || [])].filter((ex) => ex.from <= k && k <= ex.to);
  return list.find((ex) => ex.mode === 'skip') || list[0] || null;
}

function statusBadge(task) {
  let badge;
  if (!task.enabled) badge = `<span class="badge badge-off">${L("Disattivo")}</span>`;
  else if (task.lastStatus === 'success') badge = `<span class="badge badge-ok">OK</span>`;
  else if (task.lastStatus === 'error') badge = `<span class="badge badge-err">${L("Errore")}</span>`;
  else badge = `<span class="badge badge-idle">${L("In attesa")}</span>`;
  const ex = task.enabled ? exceptionToday(task) : null;
  if (ex) {
    const label = ex.mode === 'skip' ? L('Oggi saltato') : L('Oggi come {weekday}', { weekday: weekdayName(ex.treatAs) });
    badge += `<span class="badge badge-exc" title="${escapeHtml(exceptionText(ex))}">📅 ${escapeHtml(label)}</span>`;
  }
  return badge;
}

function statusClass(task) {
  if (!task.enabled) return 'status-off';
  if (task.lastStatus === 'success') return 'status-ok';
  if (task.lastStatus === 'error') return 'status-err';
  return 'status-idle';
}

// ---------- search, filter and sort of the task lists ----------
const VIEW_FILTERS = ['all', 'active', 'disabled', 'errors', 'waiting'];
const VIEW_SORTS = ['category', 'name', 'next', 'status'];

function viewLabel(kind, key) {
  const labels = {
    filter: { all: L('Tutti'), active: L('Attivi'), disabled: L('Disattivati'), errors: L('Con errori'), waiting: L('Azioni in attesa') },
    sort: { category: L('Per categoria'), name: L('A → Z'), next: L('Per orario'), status: L('Per stato') }
  };
  return labels[kind][key];
}

function taskMatchesView(t) {
  const { filter, search } = state.view;
  if (filter === 'active' && !t.enabled) return false;
  if (filter === 'disabled' && t.enabled) return false;
  if (filter === 'errors' && t.lastStatus !== 'error') return false;
  if (filter === 'waiting' && !t.pendingActions) return false;
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [t.name, t.category, t.url, t.localPath, t.destinationFolder, ...(t.schedules || []).map((s) => s.label)].join('\n').toLowerCase();
  return words.every((w) => hay.includes(w));
}

function sortTasks(list, how) {
  const byName = (a, b) => a.name.localeCompare(b.name);
  const nextOf = (t) => (t.enabled && t.nextRun ? new Date(t.nextRun).getTime() : Infinity);
  const rank = (t) => (t.lastStatus === 'error' ? 0 : t.pendingActions ? 1 : !t.enabled ? 3 : 2);
  const cmp = {
    name: byName,
    category: (a, b) => (a.category || '\uffff').localeCompare(b.category || '\uffff') || byName(a, b),
    next: (a, b) => (nextOf(a) === nextOf(b) ? byName(a, b) : nextOf(a) - nextOf(b)),
    status: (a, b) => rank(a) - rank(b) || byName(a, b)
  }[how] || byName;
  return [...list].sort(cmp);
}

const viewIsActive = () => state.view.search.trim() !== '' || state.view.filter !== 'all';

function persistView() {
  const { filter, sortSide, sortPage, toolbarOpen } = state.view;
  window.api.settings.update({ taskView: { filter, sortSide, sortPage, toolbarOpen } }).then((s) => (state.settings = s));
}

function loadView() {
  const v = state.settings?.taskView || {};
  if (VIEW_FILTERS.includes(v.filter)) state.view.filter = v.filter;
  if (VIEW_SORTS.includes(v.sortSide)) state.view.sortSide = v.sortSide;
  if (VIEW_SORTS.includes(v.sortPage)) state.view.sortPage = v.sortPage;
  if (typeof v.toolbarOpen === 'boolean') state.view.toolbarOpen = v.toolbarOpen;
}

function viewControls(sortKey, ids) {
  const opt = (kind, keys, cur) => keys.map((k) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${escapeHtml(viewLabel(kind, k))}</option>`).join('');
  return `
    <input type="search" id="${ids.search}" class="view-search" placeholder="${escapeHtml(L('Cerca task…'))}" value="${escapeHtml(state.view.search)}" />
    <select id="${ids.sort}" class="view-select" title="${escapeHtml(L('Ordinamento'))}">${opt('sort', VIEW_SORTS, state.view[sortKey])}</select>
    <select id="${ids.filter}" class="view-select" title="${escapeHtml(L('Filtro'))}">${opt('filter', VIEW_FILTERS, state.view.filter)}</select>
    <button type="button" class="btn btn-xs btn-ghost" id="${ids.reset}" style="${viewIsActive() ? '' : 'display:none'}" title="${escapeHtml(L('Mostra tutti i task'))}">✕</button>`;
}

// Wires the search / sort / filter controls; onChange(refocusSearch) redraws what depends on them.
function bindViewControls(sortKey, ids, onChange) {
  const search = document.getElementById(ids.search);
  search.addEventListener('input', () => {
    state.view.search = search.value;
    onChange(true);
  });
  document.getElementById(ids.sort).addEventListener('change', (e) => {
    state.view[sortKey] = e.target.value;
    persistView();
    onChange(false);
  });
  document.getElementById(ids.filter).addEventListener('change', (e) => {
    state.view.filter = e.target.value;
    persistView();
    onChange(false);
  });
  document.getElementById(ids.reset)?.addEventListener('click', () => {
    state.view.search = '';
    state.view.filter = 'all';
    persistView();
    onChange(false);
  });
}

// Built once per language (so typing is never interrupted), then only brought up to date.
function renderSidebarToolbar() {
  const box = document.getElementById('task-toolbar');
  if (!box) return;
  const ids = { search: 'task-search', sort: 'task-sort', filter: 'task-filter', reset: 'task-view-reset' };
  const lang = state.settings?.language || 'it';
  if (box.dataset.lang !== lang) {
    box.dataset.lang = lang;
    box.innerHTML = viewControls('sortSide', ids);
    bindViewControls('sortSide', ids, () => {
      renderSidebar();
      if (state.mode === 'tasks') renderTasksPage();
    });
  } else {
    const search = document.getElementById(ids.search);
    if (document.activeElement !== search) search.value = state.view.search;
    document.getElementById(ids.sort).value = state.view.sortSide;
    document.getElementById(ids.filter).value = state.view.filter;
    document.getElementById(ids.reset).style.display = viewIsActive() ? '' : 'none';
  }
  // not worth it for a handful of tasks; the 🔍 button next to the title folds the bar away
  const useful = state.tasks.length > 4 || viewIsActive();
  box.style.display = useful && state.view.toolbarOpen ? '' : 'none';
  const toggle = document.getElementById('task-toolbar-toggle');
  toggle.style.display = useful ? '' : 'none';
  toggle.textContent = `🔍 ${state.view.toolbarOpen ? '▾' : '▸'}`;
  toggle.title = L('Mostra o nascondi la ricerca e i filtri');
  toggle.classList.toggle('view-active', viewIsActive() && !state.view.toolbarOpen); // a view is hiding tasks
  if (!toggle.dataset.bound) {
    toggle.dataset.bound = '1';
    toggle.addEventListener('click', () => {
      state.view.toolbarOpen = !state.view.toolbarOpen;
      persistView();
      renderSidebarToolbar();
    });
  }
}

function groupTasksByCategory(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    const key = (task.category || '').trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  const named = [...groups.entries()]
    .filter(([key]) => key)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, items]) => ({ name, items }));
  const uncategorized = groups.get('');
  if (uncategorized?.length) named.push({ name: tr('uncategorized'), items: uncategorized });
  return named;
}

function renderTaskItem(t) {
  return `
    <div class="task-item ${statusClass(t)} ${t.id === state.selectedId && state.mode === 'task' ? 'active' : ''}" data-task-id="${t.id}">
      <div class="task-item-top">
        <span class="task-item-name">${categoryDot(t.category)}${taskIcon(t)} ${escapeHtml(t.name)}</span>
        ${statusBadge(t)}
      </div>
      <div class="task-item-meta">
        <span>${escapeHtml(tr('nextRunLabel'))}: ${fmtDate(t.nextRun)}</span>
      </div>
    </div>`;
}

function renderSidebar() {
  document.getElementById('btn-dashboard').classList.toggle('active', state.mode === 'dashboard');
  document.getElementById('btn-tasks').classList.toggle('active', state.mode === 'tasks');
  const header = document.getElementById('task-list-header');
  const list = document.getElementById('task-list');

  if (state.categoryFilter) {
    header.innerHTML = `${escapeHtml(tr('task'))} <span class="category-filter-chip">${escapeHtml(state.categoryFilter)} <span id="btn-clear-category-filter" title="×">✕</span></span>`;
    const clearBtn = document.getElementById('btn-clear-category-filter');
    if (clearBtn)
      clearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.categoryFilter = null;
        renderSidebar();
      });
  } else {
    header.textContent = tr('task');
  }

  renderSidebarToolbar();
  if (!state.tasks.length) {
    list.innerHTML = `<div class="hint" style="padding:10px">${escapeHtml(tr('noTasks'))}</div>`;
    return;
  }
  const inCategory = state.categoryFilter
    ? state.tasks.filter((x) => (x.category || tr('uncategorized')) === state.categoryFilter)
    : state.tasks;
  const visibleTasks = sortTasks(inCategory.filter(taskMatchesView), state.view.sortSide);
  if (viewIsActive() || state.categoryFilter) {
    const h = document.getElementById('task-list-header');
    h.firstChild.textContent = `${tr('task')} (${visibleTasks.length}/${state.tasks.length}) `;
  }
  if (!visibleTasks.length) {
    list.innerHTML = `<div class="hint" style="padding:10px">${escapeHtml(L('Nessun task corrisponde ai filtri.'))}</div>`;
    return;
  }
  const groups = groupTasksByCategory(visibleTasks);
  if (state.view.sortSide !== 'category' || (groups.length === 1 && groups[0].name === tr('uncategorized'))) {
    list.innerHTML = visibleTasks.map(renderTaskItem).join('');
  } else {
    list.innerHTML = groups
      .map(
        (g) => `
        <div class="category-group">
          <div class="category-group-title" style="color:${categoryColor(g.name === tr('uncategorized') ? '' : g.name)}">${escapeHtml(g.name)} <span class="category-count" style="background:${categoryColor(g.name === tr('uncategorized') ? '' : g.name)}22;color:inherit">${g.items.length}</span></div>
          ${g.items.map(renderTaskItem).join('')}
        </div>`
      )
      .join('');
  }

  list.querySelectorAll('[data-task-id]').forEach((el) => {
    el.addEventListener('click', () => selectTask(el.dataset.taskId));
  });
}

// ---------- task selection ----------
async function selectTask(id) {
  state.mode = 'task';
  state.selectedId = id;
  state.editing = await window.api.tasks.get(id);
  state.editing.holidays ||= { mode: 'off', treatAs: 0 };
  await loadHolidayList();
  renderSidebar();
  renderEditor();
}

async function newTask() {
  const t = await window.api.tasks.newTemplate();
  await window.api.tasks.save(t);
  await refreshSidebar();
  await selectTask(t.id);
}

// ---------- editor: task ----------
function scheduleSummary(s) {
  if (s.type === 'cron') return `Cron: ${s.expr || '* * * * *'}`;
  if (s.type === 'once') return `${L('Una volta:')} ${s.datetime ? fmtDate(s.datetime) : '—'}`;
  if (s.type === 'interval') return L('Ogni {n} min', { n: s.everyMinutes || 60 });
  return s.type;
}

// Short weekday names follow the interface language (Mon/Lun/...).
const DAY_DEFS = [1, 2, 3, 4, 5, 6, 0].map((v) => ({
  v,
  get l() {
    const name = new Date(2024, 0, 7 + v).toLocaleDateString(nameLocale(), { weekday: 'short' }).replace('.', '');
    return name.charAt(0).toUpperCase() + name.slice(1);
  }
}));

function renderScheduleRow(s, idx) {
  const type = s.type || 'cron';
  let fields = '';
  if (type === 'cron') {
    const cronMode = s.cronMode || 'friendly';
    const days = Array.isArray(s.days) ? s.days : [1, 2, 3, 4, 5];
    const times = Array.isArray(s.times) && s.times.length ? s.times : [s.time || '09:00'];
    fields = `
      <div class="field span-2">
        <label>${L("Modalità")}</label>
        <select data-bind="schedules.${idx}.cronMode" data-reflow="true">
          <option value="friendly" ${cronMode === 'friendly' ? 'selected' : ''}>${L("Giorni della settimana + orario")}</option>
          <option value="advanced" ${cronMode === 'advanced' ? 'selected' : ''}>${L("Espressione cron avanzata")}</option>
        </select>
      </div>
      ${
        cronMode === 'friendly'
          ? `<div class="field span-2">
              <label>${L("Giorni")}</label>
              <div class="day-presets">
                <button type="button" class="btn btn-xs" data-day-preset="weekdays:${idx}">${L("Lun-Ven")}</button>
                <button type="button" class="btn btn-xs" data-day-preset="weekend:${idx}">${L("Sab-Dom")}</button>
                <button type="button" class="btn btn-xs" data-day-preset="all:${idx}">${L("Tutti i giorni")}</button>
              </div>
              <div class="day-chips">
                ${DAY_DEFS.map((d) => `<span class="day-chip ${days.includes(d.v) ? 'on' : ''}" data-day-toggle="${idx}:${d.v}">${d.l}</span>`).join('')}
              </div>
              <div class="hint">${L("Per un giorno singolo seleziona una sola casella (es. solo \"Ven\").")}</div>
            </div>
            <div class="field span-2">
              <label>${L("Orari (uno o più, stessi giorni sopra — es. bollettino ogni ora)")}</label>
              <div class="times-list">
                ${times
                  .map(
                    (t, ti) => `
                  <div class="inline-fields" style="margin-bottom:6px">
                    <input type="time" style="flex:1" data-bind="schedules.${idx}.times.${ti}" value="${escapeHtml(t)}" />
                    ${times.length > 1 ? `<button type="button" class="btn btn-ghost btn-icon" data-remove-time="${idx}:${ti}" title="${escapeHtml(L("Rimuovi orario"))}">✕</button>` : ''}
                  </div>`
                  )
                  .join('')}
              </div>
              <button type="button" class="btn btn-sm" data-add-time="${idx}">${L("+ Aggiungi orario (+1h dall'ultimo)")}</button>
              <div class="hint">${L("Utile per orari fissi ma irregolari (es. ogni ora dalle 6 alle 20 escluse le 13 e le 17): aggiungi qui ogni orario di uscita.")}</div>
            </div>`
          : `<div class="field span-2">
              <label>${L("Espressione cron (min ora giorno mese giorno-settimana)")}</label>
              <div class="inline-fields">
                <input type="text" style="flex:1" data-bind="schedules.${idx}.expr" value="${escapeHtml(s.expr || '0 9 * * *')}" placeholder="0 9 * * 1-5" />
                <button type="button" class="btn btn-sm" data-open-cron-help title="${escapeHtml(L("Aiuto sintassi cron"))}">${L("? Aiuto")}</button>
              </div>
              <div class="hint">${L("Es. \"0 9 * * 1-5\" = ogni giorno feriale alle 9:00. \"*/30 * * * *\" = ogni 30 minuti.")}</div>
            </div>`
      }`;
  } else if (type === 'once') {
    fields = `
      <div class="field">
        <label>${L("Data e ora")}</label>
        <div class="inline-fields">
          <input type="datetime-local" style="flex:1" data-bind="schedules.${idx}.datetime" value="${escapeHtml(s.datetime || '')}" />
          <button type="button" class="btn btn-sm" data-copy-schedule="${idx}" title="${escapeHtml(L("Duplica questa pianificazione +1 ora"))}">+1h</button>
        </div>
      </div>`;
  } else if (type === 'interval') {
    const everyUnit = s.everyUnit || 'minutes';
    const everyValue = s.everyValue ?? s.everyMinutes ?? 60;
    const unitLabels = { seconds: L('Secondi'), minutes: L('Minuti'), hours: L('Ore'), days: L('Giorni') };
    fields = `
      <div class="field-grid">
        <div class="field">
          <label>${L("Ripeti ogni")}</label>
          <div class="inline-fields">
            <input type="number" min="1" style="width:90px" data-bind="schedules.${idx}.everyValue" value="${everyValue}" />
            <select data-bind="schedules.${idx}.everyUnit" style="flex:1">
              ${Object.entries(unitLabels).map(([v, l]) => `<option value="${v}" ${everyUnit === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field">
          <label>${L("A partire da (opzionale)")}</label>
          <div class="inline-fields">
            <input type="datetime-local" style="flex:1" data-bind="schedules.${idx}.startAt" value="${escapeHtml(s.startAt || '')}" />
            <button type="button" class="btn btn-sm" data-copy-schedule="${idx}" title="${escapeHtml(L("Duplica questa pianificazione +1 ora"))}">+1h</button>
          </div>
        </div>
        <div class="field">
          <label>${L("Ripeti fino a (opzionale)")}</label>
          <input type="datetime-local" data-bind="schedules.${idx}.untilAt" value="${escapeHtml(s.untilAt || '')}" />
        </div>
      </div>
      <div class="hint">${L("Se vuoto parte subito; se impostata, il primo tentativo avviene a quell'orario e poi si ripete ad ogni intervallo, fino al limite indicato (se presente).")}</div>`;
  }
  return `
    <div class="row" data-schedule-idx="${idx}">
      <div class="row-top">
        <select data-bind="schedules.${idx}.type" data-reflow="true">
          <option value="cron" ${type === 'cron' ? 'selected' : ''}>${L("Espressione cron")}</option>
          <option value="once" ${type === 'once' ? 'selected' : ''}>${L("Una tantum")}</option>
          <option value="interval" ${type === 'interval' ? 'selected' : ''}>${L("Ripeti ogni intervallo (sec/min/ore/giorni)")}</option>
        </select>
        <input type="text" style="flex:1" data-bind="schedules.${idx}.label" value="${escapeHtml(s.label || '')}" placeholder="${escapeHtml(L("Etichetta (opzionale)"))}" />
        <label class="toggle">
          <span class="switch ${s.enabled === false ? '' : 'on'}" data-toggle="schedules.${idx}.enabled"></span>
          ${L("Attiva")}
        </label>
        <button type="button" class="btn btn-sm" data-preview-schedule="${idx}" title="${escapeHtml(L("Mostra le prossime occorrenze"))}">${L("👁 Anteprima")}</button>
        <button class="btn btn-ghost btn-icon" data-remove-schedule="${idx}" title="${escapeHtml(L("Rimuovi"))}">✕</button>
      </div>
      ${fields}
      <div class="field span-2">
        <label>${L("URL solo per questa pianificazione (opzionale)")}</label>
        <input type="text" class="template-field" data-bind="schedules.${idx}.urlOverride" value="${escapeHtml(s.urlOverride || '')}" placeholder="${escapeHtml(L("Se vuoto usa l'URL del task — utile quando lo stesso prodotto ha un file diverso a seconda dell'orario o del giorno"))}" />
      </div>
      <div class="field span-2">
        <label>${L("Dopo il download")}</label>
        <select data-bind="schedules.${idx}.afterDownload">
          <option value="actions" ${(s.afterDownload || 'actions') === 'actions' ? 'selected' : ''}>${L("Esegui le azioni successive")}</option>
          <option value="none" ${s.afterDownload === 'none' ? 'selected' : ''}>${L("Solo download: non eseguire le azioni")}</option>
          <option value="wait" ${s.afterDownload === 'wait' ? 'selected' : ''}>${L("Aspetta la mia conferma e avvisami (email/Telegram)")}</option>
        </select>
      </div>
      <div class="schedule-preview" id="schedule-preview-${idx}" style="display:none"></div>
    </div>`;
}

function renderActionRow(a, idx) {
  const type = a.type || 'run';
  let fields = '';
  if (type === 'run') {
    const mode = a.mode === 'line' ? 'line' : 'program';
    const modeFields =
      mode === 'line'
        ? `<div class="field span-2">
            <label>${L("Righe di comando (una per riga, incollale così come sono)")}</label>
            <textarea data-bind="postActions.${idx}.commandLine" rows="4" spellcheck="false" placeholder='Start /min "" /D "C:\App" "C:\App\tool.exe" /config=config.json /id=1&#10;Start /min "" /D "C:\App" "C:\App\tool.exe" /config=config2.json /id=2'>${escapeHtml(a.commandLine || '')}</textarea>
            <div class="hint">${L("Ogni riga viene eseguita dalla shell del sistema (cmd.exe su Windows), una dopo l'altra: funzionano Start, pipe, redirect e le virgolette come dal prompt dei comandi. Le righe vuote e quelle che iniziano con :: o REM sono ignorate.")}</div>
          </div>
          <div class="field">
            <label>${L("Pausa tra una riga e la successiva (secondi)")}</label>
            <input type="number" min="0" data-bind="postActions.${idx}.gapSeconds" value="${a.gapSeconds ?? 0}" />
          </div>`
        : `<div class="inline-fields">
            <div class="field">
              <label>${L("Comando / eseguibile")}</label>
              <div class="inline-fields">
                <input type="text" style="flex:1;min-width:220px" data-bind="postActions.${idx}.command" value="${escapeHtml(a.command || '')}" placeholder="${escapeHtml(L("es. python o C:\\Script\\avvia.bat"))}" />
                <button class="btn btn-sm" data-pick-action-file="${idx}">${L("Sfoglia…")}</button>
              </div>
            </div>
            <div class="field">
              <label>${L("Argomenti (uno per riga)")}</label>
              <textarea data-bind-list="postActions.${idx}.args" rows="2" placeholder="{filepath}">${escapeHtml((a.args || []).join('\n'))}</textarea>
            </div>
          </div>`;
    fields = `
      <div class="field span-2">
        <label>${L("Come indicare il comando")}</label>
        <select data-bind="postActions.${idx}.mode" data-reflow="true">
          <option value="program" ${mode === 'program' ? 'selected' : ''}>${L("Programma + argomenti")}</option>
          <option value="line" ${mode === 'line' ? 'selected' : ''}>${L("Riga di comando completa")}</option>
        </select>
      </div>
      ${modeFields}
      <div class="inline-fields">
        <div class="field">
          <label>${L("Cartella di lavoro (opzionale)")}</label>
          <input type="text" data-bind="postActions.${idx}.cwd" value="${escapeHtml(a.cwd || '')}" placeholder="{folder}" />
        </div>
        <div class="field">
          <label>${L("Attesa iniziale dopo il download, prima della prima riga (secondi)")}</label>
          <input type="number" min="0" data-bind="postActions.${idx}.delaySeconds" value="${a.delaySeconds ?? 0}" />
        </div>
      </div>
      <div class="field span-2">
        <label class="toggle"><span class="switch ${a.stopOnError === false ? '' : 'on'}" data-toggle="postActions.${idx}.stopOnError"></span> ${L("Se il comando fallisce, segna il task come errore")}</label>
      </div>
      <div class="hint">${L("Placeholder: {filepath} {filename} {folder} {taskName} e date/ore come {date:yyyyMMdd}, {date+1h:H}. L'azione parte solo se il download è riuscito. Tempi: download ok → attesa iniziale (una volta sola) → prima riga → pausa → seconda riga → pausa → … La pausa vale solo tra le righe di questo campo, non tra azioni diverse (ognuna ha la sua attesa iniziale).")}</div>`;
  } else if (type === 'move') {
    fields = `
      <div class="field">
        <label>${L("Cartella di destinazione")}</label>
        <div class="inline-fields">
          <input type="text" style="flex:1;min-width:220px" data-bind="postActions.${idx}.targetFolder" value="${escapeHtml(a.targetFolder || '')}" placeholder="${escapeHtml(L("es. D:\\Archivio\\{date:yyyy}"))}" />
          <button class="btn btn-sm" data-pick-action-folder="${idx}">${L("Sfoglia…")}</button>
        </div>
      </div>`;
  } else if (type === 'open') {
    fields = `
      <div class="field">
        <label>${L("Cosa aprire")}</label>
        <select data-bind="postActions.${idx}.target">
          <option value="file" ${a.target !== 'folder' ? 'selected' : ''}>${L("Il file scaricato")}</option>
          <option value="folder" ${a.target === 'folder' ? 'selected' : ''}>${L("La cartella di destinazione")}</option>
        </select>
      </div>`;
  } else if (type === 'notify') {
    fields = `
      <div class="inline-fields">
        <div class="field">
          <label>${L("Titolo")}</label>
          <input type="text" data-bind="postActions.${idx}.title" value="${escapeHtml(a.title || '')}" placeholder="{taskName}" />
        </div>
        <div class="field">
          <label>${L("Messaggio")}</label>
          <input type="text" data-bind="postActions.${idx}.body" value="${escapeHtml(a.body || '')}" placeholder="${escapeHtml(L("Download completato: {filename}"))}" />
        </div>
      </div>`;
  }
  const typeLabels = { run: L('Esegui programma/script'), move: L('Sposta file'), open: L('Apri file/cartella'), notify: L('Notifica di sistema') };
  return `
    <div class="row" data-action-idx="${idx}">
      <div class="row-top">
        <select data-bind="postActions.${idx}.type" data-reflow="true">
          ${Object.entries(typeLabels).map(([v, l]) => `<option value="${v}" ${type === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <span class="spacer"></span>
        <label class="toggle">
          <span class="switch ${a.enabled === false ? '' : 'on'}" data-toggle="postActions.${idx}.enabled"></span>
          ${L("Attiva")}
        </label>
        <button class="btn btn-sm" data-preview-action="${idx}" title="${escapeHtml(L("Mostra i comandi con i segnaposto già sostituiti, senza eseguirli"))}">${L("👁 Anteprima")}</button>
        <button class="btn btn-sm" data-run-action="${idx}" title="${escapeHtml(L("Esegui solo questa azione sul file già presente (anche se è disattivata)"))}">${L("▶ Esegui")}</button>
        <button class="btn btn-ghost btn-icon" data-remove-action="${idx}" title="${escapeHtml(L("Rimuovi"))}">✕</button>
      </div>
      ${fields}
      <pre class="action-preview" id="action-preview-${idx}" style="display:none"></pre>
    </div>`;
}

async function renderDashboard() {
  const root = document.getElementById('editor-root');
  const dailyStats = await window.api.stats.daily();
  if (state.mode !== 'dashboard') return;
  const tasks = state.tasks;
  const allHistory = [];
  for (const t of tasks) {
    for (const h of t.history || []) allHistory.push({ ...h, taskName: t.name, taskId: t.id });
  }
  allHistory.sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt));

  const totalTasks = tasks.length;
  const activeTasks = tasks.filter((t) => t.enabled).length;
  const isToday = (iso) => iso && new Date(iso).toDateString() === new Date().toDateString();
  const todayStats = dailyStats[dateKey(new Date())] || {};
  const successToday = todayStats.s || 0;
  const errorToday = todayStats.e || 0;
  const next24hItems = state.queue.filter((q) => new Date(q.time) - new Date() <= 24 * 3600_000);
  const queuedNext24h = next24hItems.length;

  const totalBytes = Object.values(dailyStats).reduce((sum, d) => sum + (d.bytes || 0), 0);
  const durations = allHistory
    .filter((h) => h.status === 'success' && h.startedAt && h.finishedAt)
    .map((h) => new Date(h.finishedAt) - new Date(h.startedAt));
  const avgDuration = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
  let ok30 = 0;
  let ko30 = 0;
  for (let i = 0; i < 30; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const st = dailyStats[dateKey(d)];
    if (st) {
      ok30 += st.s || 0;
      ko30 += st.e || 0;
    }
  }
  const successRate = ok30 + ko30 ? Math.round((ok30 / (ok30 + ko30)) * 100) : null;

  const actClear = state.settings?.activityClearedAt || null;
  const errClear = state.settings?.errorsClearedAt || null;
  const recentList = actClear ? allHistory.filter((h) => new Date(h.finishedAt) > new Date(actClear)) : allHistory;
  const failuresByTask = {};
  for (const h of allHistory) {
    if (h.status === 'error' && (!errClear || new Date(h.finishedAt) > new Date(errClear))) {
      const key = h.taskId;
      if (!failuresByTask[key]) failuresByTask[key] = { name: h.taskName, count: 0 };
      failuresByTask[key].count++;
    }
  }
  const topFailing = Object.entries(failuresByTask)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5);

  const categoryStats = {};
  for (const task of tasks) {
    const cat = (task.category || '').trim() || tr('uncategorized');
    if (!categoryStats[cat]) categoryStats[cat] = { count: 0, active: 0 };
    categoryStats[cat].count++;
    if (task.enabled) categoryStats[cat].active++;
  }
  const categoryRows = Object.entries(categoryStats).sort((a, b) => b[1].count - a[1].count);

  // Success/error counts per day for the selected period (7/14/30 days), oldest to newest.
  // Read from the permanent daily counters, not from the capped per-task history.
  const range = [7, 14, 30].includes(state.chartRange) ? state.chartRange : 7;
  const dayList = [];
  for (let i = range - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    d.setHours(0, 0, 0, 0);
    dayList.push(d);
  }
  const dayCounts = dayList.map((d) => {
    const st = dailyStats[dateKey(d)] || {};
    return {
      date: d,
      label: range === 7 ? d.toLocaleDateString(nameLocale(), { weekday: 'short' }) : String(d.getDate()),
      success: st.s || 0,
      error: st.e || 0
    };
  });
  const rangeSuccess = dayCounts.reduce((a, d) => a + d.success, 0);
  const rangeError = dayCounts.reduce((a, d) => a + d.error, 0);
  const rangeBytes = dayList.reduce((a, d) => a + (dailyStats[dateKey(d)]?.bytes || 0), 0);
  const maxCount = Math.max(1, ...dayCounts.map((d) => d.success + d.error));
  const chartH = 110;
  const barW = range === 7 ? 34 : range === 14 ? 22 : 12;
  const gap = range === 7 ? 16 : range === 14 ? 10 : 5;
  const chartW = range * (barW + gap) - gap;
  const bars = dayCounts
    .map((d, i) => {
      const x = i * (barW + gap);
      const sH = Math.round((d.success / maxCount) * chartH);
      const eH = Math.round((d.error / maxCount) * chartH);
      const total = d.success + d.error;
      const showLabel = range < 30 || i % 3 === 0 || i === range - 1;
      const tip = `${d.date.toLocaleDateString(nameLocale(), { weekday: 'long', day: '2-digit', month: 'long' })}: ${d.success} ok, ${d.error} ${L('falliti')}`;
      return `
        <g>
          <title>${escapeHtml(tip)}</title>
          ${d.error ? `<rect x="${x}" y="${chartH - sH - eH}" width="${barW}" height="${eH}" rx="3" fill="var(--err)" />` : ''}
          ${d.success ? `<rect x="${x}" y="${chartH - sH}" width="${barW}" height="${sH}" rx="3" fill="var(--ok)" />` : ''}
          ${!total ? `<rect x="${x}" y="${chartH - 3}" width="${barW}" height="3" rx="1.5" fill="var(--border)" />` : ''}
          ${total && range <= 14 ? `<text x="${x + barW / 2}" y="${chartH - sH - eH - 4}" text-anchor="middle" fill="var(--text)" font-size="10" font-weight="700">${total}</text>` : ''}
          ${showLabel ? `<text x="${x + barW / 2}" y="${chartH + 16}" text-anchor="middle" fill="var(--text-dim)" font-size="${range === 30 ? 9 : 10}">${d.label}</text>` : ''}
        </g>`;
    })
    .join('');

  // Per-task totals over the same period (stacked ok/error bars), busiest first.
  const perTask = {};
  for (const d of dayList) {
    const dayTasks = dailyStats[dateKey(d)]?.tasks || {};
    for (const [id, [s, e]] of Object.entries(dayTasks)) {
      perTask[id] ||= { s: 0, e: 0 };
      perTask[id].s += s;
      perTask[id].e += e;
    }
  }
  const taskRows = Object.entries(perTask)
    .map(([id, v]) => ({ id, name: tasks.find((t) => t.id === id)?.name, ...v }))
    .filter((r) => r.name)
    .sort((a, b) => b.s + b.e - (a.s + a.e));
  const maxTaskTotal = Math.max(1, ...taskRows.map((r) => r.s + r.e));

  // Downloads by hour of the day over the same period.
  const hourTotals = new Array(24).fill(0);
  for (const d of dayList) (dailyStats[dateKey(d)]?.hours || []).forEach((n, h) => (hourTotals[h] += n));
  const maxHour = Math.max(1, ...hourTotals);
  const hourBars = hourTotals
    .map((n, h) => {
      const bh = Math.round((n / maxHour) * 70);
      return `<g><title>${pad2(h)}:00 – ${n} ${L('download')}</title>
        <rect x="${h * 14}" y="${74 - bh}" width="11" height="${Math.max(bh, n ? 2 : 1)}" rx="2" fill="${n ? 'var(--accent)' : 'var(--border)'}" />
        ${h % 3 === 0 ? `<text x="${h * 14 + 5.5}" y="90" text-anchor="middle" fill="var(--text-dim)" font-size="9">${pad2(h)}</text>` : ''}</g>`;
    })
    .join('');

  root.innerHTML = `
    <div class="editor-header">
      <div class="editor-title">
        <span class="editor-title-logo" style="display:inline-flex;align-items:center;justify-content:center;font-size:22px;line-height:1">📊</span>
        <h2 style="margin:0">${escapeHtml(tr('dashboard'))}</h2>
      </div>
    </div>

    <div class="stat-grid">
      <div class="stat-tile stat-blue"><div class="stat-value">${totalTasks}</div><div class="stat-label">${escapeHtml(tr('totalTasks'))}</div></div>
      <div class="stat-tile stat-purple"><div class="stat-value">${activeTasks}</div><div class="stat-label">${escapeHtml(tr('activeTasks'))}</div></div>
      <div class="stat-tile stat-teal"><div class="stat-value">${queuedNext24h}</div><div class="stat-label">${escapeHtml(tr('queuedNext24h'))}</div></div>
      <div class="stat-tile stat-ok"><div class="stat-value">${successToday}</div><div class="stat-label">${escapeHtml(tr('completedToday'))}</div></div>
      <div class="stat-tile stat-err"><div class="stat-value">${errorToday}</div><div class="stat-label">${escapeHtml(tr('failedToday'))}</div></div>
    </div>

    <div class="stat-grid">
      <div class="stat-tile stat-teal"><div class="stat-value">${successRate === null ? '—' : successRate + '%'}</div><div class="stat-label">${escapeHtml(tr('successRate30d'))}</div></div>
      <div class="stat-tile stat-blue"><div class="stat-value">${formatBytes(totalBytes)}</div><div class="stat-label">${escapeHtml(tr('totalDataDownloaded'))}</div></div>
      <div class="stat-tile stat-purple"><div class="stat-value">${formatDuration(avgDuration)}</div><div class="stat-label">${escapeHtml(tr('avgDownloadDuration'))}</div></div>
    </div>

    <div class="dashboard-columns">
      <div class="card">
        <div class="card-head">
          <h3>${L('Attività ultimi {n} giorni', { n: range })}</h3>
          <div class="seg-control seg-small">
            ${[7, 14, 30].map((n) => `<button class="seg-btn ${range === n ? 'on' : ''}" data-chart-range="${n}">${L('{n}g', { n })}</button>`).join('')}
          </div>
        </div>
        <div class="chart-summary">
          <span><b>${rangeSuccess + rangeError}</b> ${L("download")}</span>
          <span style="color:var(--ok)"><b>${rangeSuccess}</b> ok</span>
          <span style="color:${rangeError ? 'var(--err)' : 'var(--text-dim)'}"><b>${rangeError}</b> ${L("falliti")}</span>
          <span><b>${formatBytes(rangeBytes)}</b> ${L("scaricati")}</span>
          <span><b>${(( rangeSuccess + rangeError) / range).toFixed(1)}</b> ${L("al giorno")}</span>
        </div>
        <svg viewBox="0 -16 ${chartW} ${chartH + 40}" class="dashboard-chart">
          ${bars}
        </svg>
        <div class="chart-legend">
          <span><i class="legend-dot" style="background:var(--ok)"></i> ${escapeHtml(tr('completedLegend'))}</span>
          <span><i class="legend-dot" style="background:var(--err)"></i> ${escapeHtml(tr('failedLegend'))}</span>
        </div>
      </div>

      <div class="card">
        <h3>${escapeHtml(tr('next24h'))}</h3>
        ${
          next24hItems.length
            ? `<div class="activity-list">
                ${next24hItems
                  .map(
                    (q) => `
                  <div class="activity-row clickable" data-goto-task="${q.taskId}">
                    <span class="activity-dot idle"></span>
                    <span class="activity-name">${escapeHtml(q.taskName)}</span>
                    <span class="activity-detail"></span>
                    <span class="activity-time">${fmtDate(q.time)}</span>
                  </div>`
                  )
                  .join('')}
              </div>`
            : `<div class="hint">${escapeHtml(tr('noUpcoming24h'))}</div>`
        }
      </div>
    </div>

    <div class="dashboard-columns">
      <div class="card">
        <h3>${L("Download per task")} <span class="hint">— ${L('ultimi {n} giorni', { n: range })}</span></h3>
        ${
          taskRows.length
            ? `<div class="task-bars">${taskRows
                .map(
                  (r) => `
              <div class="task-bar-row clickable" data-goto-task="${r.id}" title="${escapeHtml(r.name)}: ${r.s} ok, ${r.e} ${L('falliti')}">
                <span class="task-bar-name">${escapeHtml(r.name)}</span>
                <span class="task-bar-track">
                  <i style="width:${((r.s / maxTaskTotal) * 100).toFixed(1)}%;background:var(--ok)"></i><i style="width:${((r.e / maxTaskTotal) * 100).toFixed(1)}%;background:var(--err)"></i>
                </span>
                <span class="task-bar-num">${r.s + r.e}</span>
              </div>`
                )
                .join('')}</div>`
            : `<div class="hint">${L("Nessun download nel periodo.")}</div>`
        }
      </div>
      <div class="card">
        <h3>${L("Download per ora del giorno")} <span class="hint">— ${L('ultimi {n} giorni', { n: range })}</span></h3>
        <svg viewBox="0 0 336 96" class="dashboard-chart">${hourBars}</svg>
      </div>
    </div>

    <div class="dashboard-columns">
      <div class="card">
        <div class="card-head">
          <h3>${escapeHtml(tr('recentActivity'))}</h3>
          <button class="btn btn-xs btn-ghost" data-clear-activity title="${escapeHtml(L("Nasconde l'attività registrata finora (lo storico dei task resta)"))}">${L("🧹 Pulisci")}</button>
        </div>
        ${actClear ? `<div class="hint">${L('Elenco pulito il {d}', { d: fmtDate(actClear) })} · <a href="#" data-restore-activity>${L("mostra tutto")}</a></div>` : ''}
        ${
          recentList.length
            ? `<div class="activity-list">
                ${recentList
                  .slice(0, 12)
                  .map(
                    (h) => `
                  <div class="activity-row clickable" data-goto-task="${h.taskId}">
                    <span class="activity-dot ${h.status === 'success' ? 'ok' : h.status === 'skipped' ? 'skip' : 'err'}"></span>
                    <span class="activity-name">${escapeHtml(h.taskName)}</span>
                    <span class="activity-detail">${h.status === 'success' ? escapeHtml(h.filepath ? h.filepath.split('/').pop() : tr('completedFallback')) : h.status === 'skipped' ? escapeHtml(L('saltato (eccezione)') + (h.note ? ' — ' + h.note : '')) : escapeHtml(h.error || tr('errorFallback'))}</span>
                    <span class="activity-time">${fmtDate(h.finishedAt)}</span>
                  </div>`
                  )
                  .join('')}
              </div>`
            : `<div class="hint">${escapeHtml(tr('noActivityYet'))}</div>`
        }
      </div>

      <div class="card">
        <div class="card-head">
          <h3>${escapeHtml(tr('topFailing'))}</h3>
          <button class="btn btn-xs btn-ghost" data-clear-errors title="${escapeHtml(L("Azzera il conteggio errori da adesso (lo storico dei task resta)"))}">${L("🧹 Pulisci")}</button>
        </div>
        ${errClear ? `<div class="hint">${L('Conteggio azzerato il {d}', { d: fmtDate(errClear) })} · <a href="#" data-restore-errors>${L("mostra tutto")}</a></div>` : ''}
        ${
          topFailing.length
            ? `<div class="activity-list">
                ${topFailing
                  .map(
                    ([taskId, info]) => `
                  <div class="activity-row clickable" data-goto-task="${taskId}">
                    <span class="activity-dot err"></span>
                    <span class="activity-name">${escapeHtml(info.name)}</span>
                    <span class="activity-detail">${info.count} ${info.count > 1 ? escapeHtml(tr('errorPlural')) : escapeHtml(tr('errorSingular'))}</span>
                  </div>`
                  )
                  .join('')}
              </div>`
            : `<div class="hint">${escapeHtml(tr('noErrors'))}</div>`
        }
      </div>
    </div>

    <div class="card">
      <h3>${escapeHtml(tr('byCategory'))}</h3>
      ${
        categoryRows.length
          ? `<div class="activity-list">
              ${categoryRows
                .map(
                  ([name, info]) => `
                <div class="activity-row clickable" data-filter-category="${escapeHtml(name)}">
                  <span class="activity-dot idle"></span>
                  <span class="activity-name">${escapeHtml(name)}</span>
                  <span class="activity-detail">${info.active}/${info.count} ${escapeHtml(tr('activeTasks').toLowerCase())}</span>
                </div>`
                )
                .join('')}
            </div>`
          : ''
      }
    </div>
  `;

  root.querySelectorAll('[data-goto-task]').forEach((el) => {
    el.addEventListener('click', () => selectTask(el.dataset.gotoTask));
  });
  root.querySelectorAll('[data-chart-range]').forEach((el) => {
    el.addEventListener('click', () => {
      state.chartRange = Number(el.dataset.chartRange);
      renderDashboard();
    });
  });
  const setSetting = async (patch) => {
    state.settings = await window.api.settings.update(patch);
    renderDashboard();
  };
  const bindClear = (sel, patch) => {
    const el = root.querySelector(sel);
    if (el)
      el.addEventListener('click', (e) => {
        e.preventDefault();
        setSetting(patch);
      });
  };
  bindClear('[data-clear-activity]', { activityClearedAt: new Date().toISOString() });
  bindClear('[data-clear-errors]', { errorsClearedAt: new Date().toISOString() });
  bindClear('[data-restore-activity]', { activityClearedAt: null });
  bindClear('[data-restore-errors]', { errorsClearedAt: null });
  root.querySelectorAll('[data-filter-category]').forEach((el) => {
    el.addEventListener('click', () => {
      state.categoryFilter = el.dataset.filterCategory;
      renderSidebar();
    });
  });
}

// ---------- waiting for a file that is published late ----------
function renderWaitWindow(t, sourceType) {
  const ww = { enabled: false, everyMinutes: 1, maxMinutes: 20, minSizeKB: 0, rejectWebPage: true, stableSeconds: 5, ...(t.waitWindow || {}) };
  return `
      <div class="field span-2 wait-window">
        <label class="toggle"><span class="switch ${ww.enabled ? 'on' : ''}" data-toggle="waitWindow.enabled"></span> ${L("Attesa del file: se non è ancora pubblicato, riprova ogni tot minuti per un po'")}</label>
      </div>
      ${
        ww.enabled
          ? `<div class="field-grid">
              <div class="field"><label>${L("Riprova ogni (minuti)")}</label><input type="number" min="0.5" step="0.5" data-bind="waitWindow.everyMinutes" value="${ww.everyMinutes}" /></div>
              <div class="field"><label>${L("Per al massimo (minuti dall'avvio del task)")}</label><input type="number" min="1" data-bind="waitWindow.maxMinutes" value="${ww.maxMinutes}" /></div>
              <div class="field"><label>${L("Dimensione minima del file (KB, 0 = quella delle Impostazioni)")}</label><input type="number" min="0" data-bind="waitWindow.minSizeKB" value="${ww.minSizeKB}" /></div>
              ${sourceType === 'local' ? `<div class="field"><label>${L("Aspetta che il file smetta di crescere (secondi, 0 = no)")}</label><input type="number" min="0" data-bind="waitWindow.stableSeconds" value="${ww.stableSeconds}" /></div>` : ''}
            </div>
            ${sourceType === 'web' ? `<div class="field span-2"><label class="toggle"><span class="switch ${ww.rejectWebPage !== false ? 'on' : ''}" data-toggle="waitWindow.rejectWebPage"></span> ${L("Tratta una pagina web (errore del server) come file non ancora arrivato")}</label></div>` : ''}
            <div class="hint">${L("Esempio: il task parte alle 19:55, riprova ogni minuto fino alle 20:15. Un file vuoto, troppo piccolo o una pagina d'errore contano come \"non ancora arrivato\"; una password sbagliata (401) ferma subito l'attesa. Mentre aspetta il task risulta in esecuzione, e con \"Download contemporanei\" limitati occupa un posto.")}</div>`
          : ''
      }`;
}


// ---------- red calendar ("date rosse") ----------
// What the task does on the public holidays of the calendar chosen in Settings → Alerts. Saved with the task; the exceptions
// written by hand for the same day always win.
const holidayCache = { list: null };
async function loadHolidayList() {
  holidayCache.list = await window.api.holidays.list();
  return holidayCache.list;
}

function holidayRuleText(rule, dateKey) {
  const r = rule || { mode: 'off', treatAs: 0 };
  if (r.mode === 'treat') return L('segue gli orari di {weekday}', { weekday: weekdayName(r.treatAs ?? 0) });
  if (r.mode === 'skip') return L('non scarica');
  return L('nessuna regola: orari del giorno');
}

function renderHolidaysCard(t) {
  const r = t.holidays || { mode: 'off', treatAs: 0 };
  const list = (holidayCache.list || []).slice(0, 6);
  const manualOn = (d) => (t.exceptions || []).some((ex) => ex.from <= d && d <= ex.to);
  return `
    <div class="card">
      <h3>${L("Date rosse")} <span class="hint">${L("— cosa fa questo task nelle festività del calendario (Impostazioni → Avvisi → Date rosse)")}</span></h3>
      <div class="field-grid">
        <div class="field"><label>${L("Nelle date rosse")}</label>
          <select id="hol-mode">
            <option value="off" ${r.mode === 'off' ? 'selected' : ''}>${L("Nessuna regola (orari del giorno)")}</option>
            <option value="treat" ${r.mode === 'treat' ? 'selected' : ''}>${L("Segui gli orari di un altro giorno (palinsesto festivo)")}</option>
            <option value="skip" ${r.mode === 'skip' ? 'selected' : ''}>${L("Salta: non scaricare")}</option>
          </select></div>
        <div class="field" id="hol-treat-wrap" style="${r.mode === 'treat' ? '' : 'display:none'}"><label>${L("Segui gli orari di")}</label>
          <select id="hol-treat">${WEEKDAY_ORDER.map((d) => `<option value="${d}" ${d === (r.treatAs ?? 0) ? 'selected' : ''}>${escapeHtml(weekdayName(d))}</option>`).join('')}</select></div>
      </div>
      ${
        list.length
          ? `<div id="hol-next">${list
              .map((h) => `<div class="exception-row"><span class="exception-text">${escapeHtml(dayLabel2(h.date))} — ${escapeHtml(h.name || L('giorno festivo'))} · ${escapeHtml(manualOn(h.date) ? L('eccezione manuale: vince su questa regola') : holidayRuleText(r, h.date))}</span></div>`)
              .join('')}</div>`
          : `<div class="hint">${L("Nessuna data rossa in calendario: scegli il paese in Impostazioni → Avvisi → Date rosse.")}</div>`
      }
      <div class="btn-row"><button class="btn btn-sm" id="btn-apply-holidays" title="${escapeHtml(L("Dà la stessa regola a più task, scelti a mano o per categoria"))}">${L("Applica a più task…")}</button></div>
      <div class="hint">${L("Con una regola, il task segue da solo il calendario ogni anno: niente da ricordare. Il caso tipico: un'agenzia che nelle feste manda il palinsesto della domenica. Un'eccezione scritta a mano per lo stesso giorno ha sempre la precedenza. Le esecuzioni manuali non cambiano. La regola vale dopo Salva.")}</div>
    </div>`;
}

function bindHolidaysCard() {
  const mode = document.getElementById('hol-mode');
  if (!mode) return;
  const treat = document.getElementById('hol-treat');
  const sync = () => {
    state.editing.holidays = { mode: mode.value, treatAs: Number(treat.value) };
    document.getElementById('hol-treat-wrap').style.display = mode.value === 'treat' ? '' : 'none';
    const rows = document.getElementById('hol-next');
    if (rows) renderEditor();
  };
  mode.addEventListener('change', sync);
  treat.addEventListener('change', sync);
  document.getElementById('btn-apply-holidays')?.addEventListener('click', openApplyHolidays);
}

// the same red-calendar rule for several tasks, picked one by one or by category
function openApplyHolidays() {
  const byCat = new Map();
  for (const t of state.tasks) {
    const c = (t.category || '').trim();
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(t);
  }
  const cats = [...byCat.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  const cur = state.editing?.holidays || { mode: 'treat', treatAs: 0 };
  openModal(`
    <h3>${escapeHtml(L('Date rosse per più task'))}</h3>
    <div class="field-grid">
      <div class="field"><label>${L("Nelle date rosse")}</label>
        <select id="bh-mode">
          <option value="treat" ${cur.mode !== 'skip' && cur.mode !== 'off' ? 'selected' : ''}>${L("Segui gli orari di un altro giorno (palinsesto festivo)")}</option>
          <option value="skip" ${cur.mode === 'skip' ? 'selected' : ''}>${L("Salta: non scaricare")}</option>
          <option value="off" ${cur.mode === 'off' ? 'selected' : ''}>${L("Nessuna regola (orari del giorno)")}</option>
        </select></div>
      <div class="field" id="bh-treat-wrap"><label>${L("Segui gli orari di")}</label>
        <select id="bh-treat">${WEEKDAY_ORDER.map((d) => `<option value="${d}" ${d === (cur.treatAs ?? 0) ? 'selected' : ''}>${escapeHtml(weekdayName(d))}</option>`).join('')}</select></div>
    </div>
    <h4 class="settings-sub">${escapeHtml(L('Task a cui applicarla'))}</h4>
    <div class="apply-list">
      ${cats
        .map(
          (c) => `<div class="apply-group">
            <label class="toggle"><input type="checkbox" data-apply-cat="${escapeHtml(c)}" /> <b>${escapeHtml(c || L('Senza categoria'))}</b></label>
            ${byCat.get(c).map((t) => `<label class="toggle apply-task"><input type="checkbox" data-apply-task="${t.id}" data-cat="${escapeHtml(c)}" ${t.id === state.editing?.id ? 'checked' : ''} /> ${escapeHtml(t.name)}</label>`).join('')}
          </div>`
        )
        .join('')}
    </div>
    <div class="hint" id="bh-result"></div>
    <div class="btn-row"><button class="btn btn-primary" id="bh-apply">${escapeHtml(L('Applica'))}</button><button class="btn" data-close-app-modal>${escapeHtml(L('Annulla'))}</button></div>`);
  const box = document.getElementById('app-modal-box');
  const modeSel = document.getElementById('bh-mode');
  const showTreat = () => (document.getElementById('bh-treat-wrap').style.display = modeSel.value === 'treat' ? '' : 'none');
  modeSel.addEventListener('change', showTreat);
  showTreat();
  box.querySelectorAll('[data-apply-cat]').forEach((el) =>
    el.addEventListener('change', () => box.querySelectorAll(`[data-apply-task][data-cat="${CSS.escape(el.dataset.applyCat)}"]`).forEach((c) => (c.checked = el.checked)))
  );
  document.getElementById('bh-apply').addEventListener('click', async () => {
    const out = document.getElementById('bh-result');
    const ids = [...box.querySelectorAll('[data-apply-task]:checked')].map((c) => c.dataset.applyTask);
    if (!ids.length) {
      out.style.color = 'var(--err)';
      out.textContent = L('Scegli almeno un task.');
      return;
    }
    const rule = { mode: modeSel.value, treatAs: Number(document.getElementById('bh-treat').value) };
    const res = await window.api.holidays.apply(ids, rule);
    if (!res.ok) {
      out.style.color = 'var(--err)';
      out.textContent = res.error || 'error';
      return;
    }
    await loadTasks();
    await refreshSidebar();
    await refreshQueue();
    if (state.editing && ids.includes(state.editing.id)) {
      const fresh = await window.api.tasks.get(state.editing.id);
      if (fresh) state.editing.holidays = fresh.holidays;
    }
    closeModal();
    if (state.mode === 'task') renderEditor();
    alert(L('Regola per le date rosse applicata a {n} task.', { n: res.count }));
  });
}

// the banner of the next red day (the same text as the email and Telegram notice)
async function paintHolidayBanner(info) {
  const old = document.getElementById('holiday-banner');
  if (!info) {
    old?.remove();
    return;
  }
  let bar = old;
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'holiday-banner';
    bar.className = 'update-banner';
    document.querySelector('.main').prepend(bar);
  }
  const lines = String(info.body || '').split('\n');
  bar.innerHTML = `
    <div class="update-banner-main">
      <span class="update-banner-text">📅 ${escapeHtml(lines[0] || info.title)}</span>
      <button class="btn btn-sm" data-hol="more">${escapeHtml(L('Dettagli'))}</button>
      <button class="btn btn-sm" data-hol="dismiss" title="${escapeHtml(L('Nascondi'))}">×</button>
    </div>
    <div class="update-notes" id="holiday-banner-more" style="display:none;white-space:pre-line">${escapeHtml(lines.slice(1).join('\n').trim())}</div>`;
  bar.querySelector('[data-hol="more"]').addEventListener('click', () => {
    const more = document.getElementById('holiday-banner-more');
    more.style.display = more.style.display === 'none' ? '' : 'none';
  });
  bar.querySelector('[data-hol="dismiss"]').addEventListener('click', async () => {
    await window.api.holidays.dismiss(info.date);
    bar.remove();
  });
}

// ---------- calendar exceptions ----------
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function weekdayName(d) {
  return new Date(2024, 0, 7 + d).toLocaleDateString(nameLocale(), { weekday: 'long' });
}

function dayLabel2(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(nameLocale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

function exceptionText(ex) {
  const range = ex.from === ex.to ? dayLabel2(ex.from) : `${dayLabel2(ex.from)} → ${dayLabel2(ex.to)}`;
  const what = ex.mode === 'treat' ? L('tratta come {weekday}', { weekday: weekdayName(ex.treatAs) }) : L('salta (nessun download)');
  return `${range} — ${what}${ex.note ? ' · ' + ex.note : ''}`;
}

function exceptionFormHtml(p) {
  return `
      <div class="field-grid">
        <div class="field"><label>${L("Dal")}</label><input type="date" id="${p}-from" /></div>
        <div class="field"><label>${L("Al (facoltativo, incluso)")}</label><input type="date" id="${p}-to" /></div>
        <div class="field"><label>${L("Che cosa succede quel giorno")}</label>
          <select id="${p}-mode"><option value="skip">${L("Salta: non scaricare")}</option><option value="treat">${L("Tratta come un altro giorno della settimana")}</option></select></div>
        <div class="field" id="${p}-treat-wrap" style="display:none"><label>${L("Segui gli orari di")}</label>
          <select id="${p}-treat">${WEEKDAY_ORDER.map((d) => `<option value="${d}" ${d === 0 ? 'selected' : ''}>${escapeHtml(weekdayName(d))}</option>`).join('')}</select></div>
        <div class="field span-2"><label>${L("Nota (facoltativa)")}</label><input type="text" id="${p}-note" maxlength="120" placeholder="${escapeHtml(L("es. Ferragosto, palinsesto festivo dell'agenzia"))}" /></div>
      </div>`;
}

function readExceptionForm(p) {
  const from = document.getElementById(`${p}-from`).value;
  const to = document.getElementById(`${p}-to`).value || from;
  const mode = document.getElementById(`${p}-mode`).value;
  if (!from) return { error: L('Scegli almeno il giorno di inizio.') };
  if (to < from) return { error: L('La data finale è prima di quella iniziale.') };
  return { exception: { from, to, mode, ...(mode === 'treat' ? { treatAs: Number(document.getElementById(`${p}-treat`).value) } : {}), note: document.getElementById(`${p}-note`).value.trim() } };
}

function bindExceptionForm(p) {
  const mode = document.getElementById(`${p}-mode`);
  mode.addEventListener('change', () => {
    document.getElementById(`${p}-treat-wrap`).style.display = mode.value === 'treat' ? '' : 'none';
  });
}

function renderExceptionsCard(t) {
  const list = t.exceptions || [];
  const today = new Date();
  const k = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return `
    <div class="card">
      <h3>${L("Eccezioni di calendario")} <span class="hint">${L("— giorni in cui questo task non gira come al solito (festività, produzione ferma, palinsesto festivo dell'agenzia)")}</span></h3>
      <div id="exceptions-list">
        ${
          list.length
            ? list
                .map(
                  (ex, i) => `<div class="exception-row ${ex.from <= k && k <= ex.to ? 'active' : ''}">
              <span class="exception-text">${escapeHtml(exceptionText(ex))}</span>
              ${ex.from <= k && k <= ex.to ? `<span class="badge badge-idle">${L("oggi")}</span>` : ''}
              <button type="button" class="btn btn-xs" data-remove-exception="${i}" title="${escapeHtml(L("Rimuovi"))}">✕</button>
            </div>`
                )
                .join('')
            : `<div class="hint">${L("Nessuna eccezione.")}</div>`
        }
      </div>
      <h4 class="settings-sub">${L("Nuova eccezione")}</h4>
      ${exceptionFormHtml('ex')}
      <div class="btn-row">
        <button class="btn btn-sm" id="btn-add-exception">${L("+ Aggiungi eccezione")}</button>
        <button class="btn btn-sm" id="btn-apply-exceptions" title="${escapeHtml(L("Aggiunge la stessa eccezione a più task, scelti a mano o per categoria"))}">${L("Applica a più task…")}</button>
      </div>
      <div class="hint">${L("Salta: quel giorno non si scarica. Tratta come: quel giorno valgono gli orari di un altro giorno (con Domenica, le pianificazioni \"lun–ven\" restano ferme e partono quelle del weekend). Le esecuzioni manuali non cambiano. Le modifiche valgono dopo Salva.")}</div>
    </div>`;
}

// the same exception for several tasks, picked one by one or by category
function openApplyExceptions() {
  const byCat = new Map();
  for (const t of state.tasks) {
    const c = (t.category || '').trim();
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(t);
  }
  const cats = [...byCat.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  openModal(`
    <h3>${escapeHtml(L('Eccezione per più task'))}</h3>
    ${exceptionFormHtml('bx')}
    <h4 class="settings-sub">${escapeHtml(L('Task a cui applicarla'))}</h4>
    <div class="apply-list">
      ${cats
        .map(
          (c) => `<div class="apply-group">
            <label class="toggle"><input type="checkbox" data-apply-cat="${escapeHtml(c)}" /> <b>${escapeHtml(c || L('Senza categoria'))}</b></label>
            ${byCat.get(c).map((t) => `<label class="toggle apply-task"><input type="checkbox" data-apply-task="${t.id}" data-cat="${escapeHtml(c)}" ${t.id === state.editing?.id ? 'checked' : ''} /> ${escapeHtml(t.name)}</label>`).join('')}
          </div>`
        )
        .join('')}
    </div>
    <div class="hint" id="bx-result"></div>
    <div class="btn-row"><button class="btn btn-primary" id="bx-apply">${escapeHtml(L('Applica'))}</button><button class="btn" data-close-app-modal>${escapeHtml(L('Annulla'))}</button></div>`);
  bindExceptionForm('bx');
  const box = document.getElementById('app-modal-box');
  box.querySelectorAll('[data-apply-cat]').forEach((el) =>
    el.addEventListener('change', () => box.querySelectorAll(`[data-apply-task][data-cat="${CSS.escape(el.dataset.applyCat)}"]`).forEach((c) => (c.checked = el.checked)))
  );
  document.getElementById('bx-apply').addEventListener('click', async () => {
    const out = document.getElementById('bx-result');
    const r = readExceptionForm('bx');
    if (r.error) {
      out.style.color = 'var(--err)';
      out.textContent = r.error;
      return;
    }
    const ids = [...box.querySelectorAll('[data-apply-task]:checked')].map((c) => c.dataset.applyTask);
    if (!ids.length) {
      out.style.color = 'var(--err)';
      out.textContent = L('Scegli almeno un task.');
      return;
    }
    const res = await window.api.exceptions.apply(ids, r.exception);
    if (!res.ok) {
      out.style.color = 'var(--err)';
      out.textContent = res.error || 'error';
      return;
    }
    await loadTasks();
    await refreshSidebar();
    await refreshQueue();
    // the editor holds a copy of the task: bring in what changed
    if (state.editing && ids.includes(state.editing.id)) {
      const fresh = await window.api.tasks.get(state.editing.id);
      if (fresh) state.editing.exceptions = fresh.exceptions;
    }
    closeModal();
    if (state.mode === 'task') renderEditor();
    alert(L('Eccezione aggiunta a {n} task.', { n: res.count }));
  });
}

function renderEditor() {
  const root = document.getElementById('editor-root');
  if (state.mode === 'settings') return renderSettings();
  if (state.mode === 'dashboard') return renderDashboard();
  if (state.mode === 'tasks') return renderTasksPage();
  if (state.mode === 'about') return renderAbout();
  const t = state.editing;
  if (!t) {
    root.innerHTML = `<div class="empty-state"><h2>${escapeHtml(tr('noTaskSelected'))}</h2><p>${escapeHtml(tr('noTaskSelectedHint'))}</p></div>`;
    return;
  }

  const filenameMode = t.filenameMode || 'template';
  const sourceType = t.sourceType || 'web';
  const authEnabled = !!t.http?.auth?.enabled;
  const preDownloadAction = t.preDownloadAction || 'none';

  root.innerHTML = `
    <div class="editor-header">
      <div class="editor-title">
        <label class="toggle">
          <span class="switch ${t.enabled ? 'on' : ''}" data-toggle="enabled"></span>
        </label>
        <input type="text" data-bind="name" value="${escapeHtml(t.name)}" />
        <input type="text" class="category-input" data-bind="category" list="category-datalist" value="${escapeHtml(t.category || '')}" placeholder="${escapeHtml(tr('categoryPlaceholder'))}" />
        <datalist id="category-datalist">
          ${[...new Set(state.tasks.map((x) => x.category).filter(Boolean))].map((c) => `<option value="${escapeHtml(c)}"></option>`).join('')}
        </datalist>
      </div>
      <div class="editor-actions">
        <label class="toggle" title="${escapeHtml(L("Se attivo, avvia subito un download di prova ogni volta che salvi"))}">
          <span class="switch ${t.runOnSave ? 'on' : ''}" data-toggle="runOnSave"></span>
          ${escapeHtml(tr('runOnSave'))}
        </label>
        <button class="btn" id="btn-run-now" title="${escapeHtml(L("Scarica il file ed esegue le azioni successive"))}">${escapeHtml(tr('runNow'))}</button>
        <button class="btn" id="btn-run-download" title="${escapeHtml(L("Scarica il file senza eseguire le azioni successive"))}">${L("⬇ Solo download")}</button>
        ${(t.postActions || []).length ? `<button class="btn" id="btn-run-actions" title="${escapeHtml(L("Esegue solo le azioni successive sul file già presente, senza scaricare"))}">${L("⚙ Solo azioni")}</button>
        <button class="btn" id="btn-run-actions-other" title="${escapeHtml(L("Sceglie un file qualsiasi ed esegue le azioni su quello, senza scaricare"))}">${L("📂 Azioni su un altro file…")}</button>
        <span class="hint" id="actions-file-status"></span>` : ''}
      </div>
    </div>

    ${t.pendingActions ? `<div class="card pending-card">
        <div class="card-head">
          <h3>${L("⏸ Azioni in attesa di conferma")}</h3>
          <button type="button" class="btn btn-sm btn-install" id="btn-run-pending">${L("▶ Esegui azioni ora")}</button>
        </div>
        <div class="hint">${escapeHtml(t.pendingActions.filename || '')} — ${escapeHtml(fmtDate(t.pendingActions.at))}</div>
      </div>` : ''}

    ${(() => {
      const last = (t.history || []).find((h) => h.mode !== 'actions' && h.mode !== 'cleanup' && h.mode !== 'skipped');
      if (!last || last.status !== 'success' || !last.filepath) return '';
      const isAudio = AUDIO_EXTENSIONS.some((ext) => last.filepath.toLowerCase().endsWith(ext));
      return `<div class="card">
        <div class="card-head">
          <h3>${L("Ultimo download riuscito")}</h3>
          <button type="button" class="btn btn-sm" data-reveal-file="${escapeHtml(last.filepath)}" title="${escapeHtml(L("Apre la cartella con il file selezionato (o la cartella, se il file è stato spostato)"))}">${L("📂 Mostra file")}</button>
        </div>
        <div class="hint">${escapeHtml(last.filepath.split(/[\\/]/).pop())} — ${escapeHtml(fmtDate(last.finishedAt))}${last.bytes ? ' · ' + formatBytes(last.bytes) : ''}</div>
        <span class="reveal-result hint"></span>
        ${isAudio ? `<audio controls preload="none" style="width:100%;margin-top:8px" src="${escapeHtml(toFileUrl(last.filepath))}"></audio>` : ''}
      </div>`;
    })()}

    <div class="card">
      <h3>${escapeHtml(tr('source'))}</h3>
      <div class="field span-2">
        <label>${L("Tipo sorgente")}</label>
        <select data-bind="sourceType" data-reflow="true">
          <option value="web" ${sourceType === 'web' ? 'selected' : ''}>${L("Web (URL http/https)")}</option>
          <option value="local" ${sourceType === 'local' ? 'selected' : ''}>${L("File locale / rete (percorso su disco)")}</option>
        </select>
      </div>
      ${
        sourceType === 'web'
          ? `<div class="field span-2">
              <label>${L("URL (supporta placeholder dinamici)")}</label>
              <input type="text" class="template-field" data-bind="url" value="${escapeHtml(t.url)}" placeholder="${escapeHtml(L("https://esempio.com/report_{date:yyyyMMdd}.zip"))}" />
              <div class="placeholder-chips">
                ${PLACEHOLDERS.map((p) => `<span class="chip" data-insert="${escapeHtml(p.label)}" title="${escapeHtml(L(p.desc))}">${escapeHtml(p.label)}</span>`).join('')}
              </div>
            </div>`
          : `<div class="field span-2">
              <label>${L("Percorso file (supporta placeholder dinamici)")}</label>
              <div class="inline-fields">
                <input type="text" class="template-field" style="flex:1;min-width:280px" data-bind="localPath" value="${escapeHtml(t.localPath || '')}" placeholder="${escapeHtml(L("\\\\server\\audio\\clip_{date:yyyyMMdd}.mp3"))}" />
                <button class="btn" id="btn-pick-local-path">${escapeHtml(tr('browse'))}</button>
              </div>
              <div class="placeholder-chips">
                ${PLACEHOLDERS.map((p) => `<span class="chip" data-insert="${escapeHtml(p.label)}" title="${escapeHtml(L(p.desc))}">${escapeHtml(p.label)}</span>`).join('')}
              </div>
              <div class="hint">${L("Se il file non è ancora presente (es. file non ancora consegnato), verranno ripetuti i tentativi come per il web.")}</div>
            </div>`
      }
      ${
        sourceType === 'web'
          ? `<div class="field-grid">
              <div class="field">
                <label>${L("Metodo HTTP")}</label>
                <select data-bind="http.method" data-reflow="true">
                  ${['GET', 'POST'].map((m) => `<option ${t.http?.method === m ? 'selected' : ''}>${m}</option>`).join('')}
                </select>
              </div>
              <div class="field">
                <label>${L("Timeout (ms)")}</label>
                <input type="number" min="1000" step="1000" data-bind="http.timeoutMs" value="${t.http?.timeoutMs ?? 30000}" />
              </div>
            </div>
            ${
              t.http?.method === 'POST'
                ? `<div class="field-grid">
                    <div class="field">
                      <label>${L("Tipo corpo (Content-Type)")}</label>
                      <select data-bind="http.bodyType">
                        <option value="json" ${(t.http?.bodyType || 'json') === 'json' ? 'selected' : ''}>${L("JSON (application/json)")}</option>
                        <option value="text" ${t.http?.bodyType === 'text' ? 'selected' : ''}>${L("Testo semplice (text/plain)")}</option>
                      </select>
                    </div>
                  </div>
                  <div class="field span-2">
                    <label>${L("Corpo della richiesta (supporta placeholder dinamici)")}</label>
                    <textarea class="template-field" data-bind="http.body" rows="4" placeholder='{"data": "{date:yyyy-MM-dd}"}'>${escapeHtml(t.http?.body || '')}</textarea>
                  </div>`
                : ''
            }
            <div class="field span-2">
              <label class="toggle"><span class="switch ${authEnabled ? 'on' : ''}" data-toggle="http.auth.enabled"></span> ${L("Il server richiede autenticazione (utente/password)")}</label>
            </div>
            ${
              authEnabled
                ? `<div class="field-grid">
                    <div class="field">
                      <label>${L("Utente")}</label>
                      <input type="text" data-bind="http.auth.username" value="${escapeHtml(t.http?.auth?.username || '')}" autocomplete="off" />
                    </div>
                    <div class="field">
                      <label>${L("Password")}</label>
                      <div class="password-wrap"><input type="password" data-bind="http.auth.password" value="${escapeHtml(t.http?.auth?.password || '')}" autocomplete="new-password" /><button type="button" class="btn btn-sm password-eye" data-toggle-password title="${escapeHtml(L("Mostra/nascondi password"))}">👁</button></div>
                    </div>
                  </div>`
                : ''
            }`
          : ''
      }
      <div class="field-grid">
        <div class="field">
          <label>${L("Tentativi in caso di errore")}</label>
          <input type="number" min="0" data-bind="http.retries" value="${t.http?.retries ?? 3}" />
        </div>
        <div class="field">
          <label>${L("Attesa tra un tentativo e l'altro (ms)")}</label>
          <input type="number" min="1000" step="1000" data-bind="http.retryDelayMs" value="${t.http?.retryDelayMs ?? 15000}" />
        </div>
      </div>
      ${renderWaitWindow(t, sourceType)}
      <div class="field span-2">
        <label class="toggle"><span class="switch ${t.notifyOnFailure !== false ? 'on' : ''}" data-toggle="notifyOnFailure"></span> ${L("Avvisa via email/Telegram se il download fallisce dopo tutti i tentativi")}</label>
      </div>
    </div>

    <div class="card">
      <h3>${escapeHtml(tr('destinationAndFilename'))}</h3>
      <div class="field span-2">
        <label>${L("Cartella di destinazione")}</label>
        <div class="inline-fields">
          <input type="text" style="flex:1;min-width:280px" data-bind="destinationFolder" value="${escapeHtml(t.destinationFolder)}" placeholder="${escapeHtml(L("Lascia vuoto per usare la cartella predefinita"))}" />
          <button class="btn" id="btn-pick-folder">${escapeHtml(tr('browse'))}</button>
        </div>
      </div>
      <div class="field span-2">
        <label>${L("Pulizia della cartella di destinazione")}</label>
        <select data-bind="preDownloadAction" data-reflow="true">
          <option value="none" ${preDownloadAction === 'none' ? 'selected' : ''}>${L("Non fare nulla")}</option>
          <option value="deleteAll" ${preDownloadAction === 'deleteAll' ? 'selected' : ''}>${L("Elimina file")}</option>
          <option value="move" ${preDownloadAction === 'move' ? 'selected' : ''}>${L("Sposta altrove i file")}</option>
        </select>
      </div>
      ${
        preDownloadAction !== 'none'
          ? (() => {
              const scope = t.preDownloadScope || 'all';
              const timing = t.preDownloadTiming || 'before';
              const needsPattern = scope === 'pattern' || scope === 'olderThan' || scope === 'keepLast';
              return `
      <div class="field span-2">
        <label>${L("A quali file si applica")}</label>
        <select data-bind="preDownloadScope" data-reflow="true">
          <option value="all" ${scope === 'all' ? 'selected' : ''}>${L("Tutto il contenuto della cartella")}</option>
          <option value="sameName" ${scope === 'sameName' ? 'selected' : ''}>${L("Solo il file con lo stesso nome di questo download")}</option>
          <option value="pattern" ${scope === 'pattern' ? 'selected' : ''}>${L("Solo i file che corrispondono a un modello (es. report_*.mp3)")}</option>
          <option value="olderThan" ${scope === 'olderThan' ? 'selected' : ''}>${L("Solo i file più vecchi di…")}</option>
          <option value="keepLast" ${scope === 'keepLast' ? 'selected' : ''}>${L("Tutti tranne gli ultimi N file più recenti")}</option>
        </select>
      </div>
      ${
        needsPattern
          ? `<div class="field span-2">
              <label>${L('Modello nome file')} ${scope === 'pattern' ? '' : L('(opzionale: se vuoto vale per tutti i file)')}</label>
              <input type="text" class="template-field" data-bind="preDownloadPattern" value="${escapeHtml(t.preDownloadPattern || '')}" placeholder="${escapeHtml(L("es. report_*.mp3; *.tmp — * = qualsiasi testo, ? = un carattere, più modelli separati da ;"))}" />
            </div>`
          : ''
      }
      ${
        scope === 'olderThan'
          ? `<div class="field-grid">
              <div class="field"><label>${L("Età minima")}</label><input type="number" min="0" data-bind="preDownloadAgeValue" value="${t.preDownloadAgeValue ?? 7}" /></div>
              <div class="field"><label>${L("Unità")}</label>
                <select data-bind="preDownloadAgeUnit">
                  <option value="days" ${(t.preDownloadAgeUnit || 'days') === 'days' ? 'selected' : ''}>${L("Giorni")}</option>
                  <option value="hours" ${t.preDownloadAgeUnit === 'hours' ? 'selected' : ''}>${L("Ore")}</option>
                </select>
              </div>
            </div>`
          : ''
      }
      ${
        scope === 'keepLast'
          ? `<div class="field"><label>${L("Quanti file più recenti tenere")}</label><input type="number" min="0" data-bind="preDownloadKeepLast" value="${t.preDownloadKeepLast ?? 5}" /></div>`
          : ''
      }
      ${
        scope !== 'sameName'
          ? `<div class="field span-2"><label class="toggle"><span class="switch ${t.preDownloadSubfolders === false ? '' : 'on'}" data-toggle="preDownloadSubfolders"></span> ${L("Includi anche le sottocartelle (se spento tocca solo i file)")}</label></div>`
          : ''
      }
      ${
        preDownloadAction === 'deleteAll'
          ? `<div class="field span-2">
              <label>${L("Come eliminare")}</label>
              <select data-bind="preDownloadDelete" data-reflow="true">
                <option value="permanent" ${(t.preDownloadDelete || 'permanent') === 'permanent' ? 'selected' : ''}>${L("Definitivamente")}</option>
                <option value="trash" ${t.preDownloadDelete === 'trash' ? 'selected' : ''}>${L("Nel cestino (non funziona sulle cartelle di rete)")}</option>
                <option value="folder" ${t.preDownloadDelete === 'folder' ? 'selected' : ''}>${L("In una sottocartella _cestino che si svuota da sola (anche in rete)")}</option>
              </select>
            </div>
            ${t.preDownloadDelete === 'folder' ? `<div class="field"><label>${L("Giorni prima di eliminarli per sempre")}</label><input type="number" min="1" data-bind="preDownloadTrashDays" value="${t.preDownloadTrashDays ?? 7}" /></div>` : ''}`
          : ''
      }
      ${
        preDownloadAction === 'move'
          ? `<div class="field span-2">
              <label>${L("Cartella dove spostare i file")}</label>
              <div class="inline-fields">
                <input type="text" style="flex:1;min-width:280px" class="template-field" data-bind="preDownloadMoveTarget" value="${escapeHtml(t.preDownloadMoveTarget || '')}" placeholder="${escapeHtml(L("es. D:\\Archivio\\{date:yyyy-MM-dd}"))}" />
                <button class="btn" id="btn-pick-predownload-folder">${escapeHtml(tr('browse'))}</button>
              </div>
            </div>`
          : ''
      }
      <div class="field span-2">
        <label>${L("Quando eseguire la pulizia")}</label>
        <select data-bind="preDownloadTiming" data-reflow="true">
          <option value="before" ${timing === 'before' ? 'selected' : ''}>${L("Prima di scaricare")}</option>
          <option value="afterSuccess" ${timing === 'afterSuccess' ? 'selected' : ''}>${L("Solo dopo un download riuscito (il file appena salvato non viene toccato)")}</option>
        </select>
      </div>
      ${
        timing === 'before' && preDownloadAction !== 'none'
          ? `<div class="field span-2"><label class="toggle"><span class="switch ${t.preDownloadSafe ? 'on' : ''}" data-toggle="preDownloadSafe"></span> ${L("A prova di errore: metti i file da parte e, se il download fallisce, rimettili al loro posto")}</label></div>`
          : ''
      }
      ${
        preDownloadAction === 'deleteAll' && scope === 'all'
          ? `<div class="hint" style="color:var(--err)">${L("Attenzione: verranno eliminati TUTTI i file della cartella, anche quelli non scaricati da questo task (per esempio file .txt di configurazione di altri programmi). Se la cartella è condivisa con altri task o programmi scegli \"Solo il file con lo stesso nome\" o un modello.")}</div>`
          : timing === 'before' && preDownloadAction === 'deleteAll'
            ? `<div class="hint">${L("Con \"Prima di scaricare\", se il download poi fallisce i file eliminati non tornano: per cancellare solo a download riuscito scegli \"Solo dopo un download riuscito\".")}</div>`
            : ''
      }`;
            })()
          : ''
      }
      <div class="field span-2">
        <label>${L("Se nella cartella esiste già un file con lo stesso nome")}</label>
        <select data-bind="existingFile">
          <option value="archive" ${(t.existingFile || 'archive') === 'archive' ? 'selected' : ''}>${L("Conserva il vecchio rinominandolo (.old-data-ora)")}</option>
          <option value="overwrite" ${t.existingFile === 'overwrite' ? 'selected' : ''}>${L("Sovrascrivi (nessuna copia: utile per cartelle di scambio)")}</option>
        </select>
      </div>
      ${
        (t.existingFile || 'archive') === 'archive' || preDownloadAction === 'move'
          ? `<div class="field-grid">
              <div class="field"><label>${L("Copie vecchie (.old-…): tieni al massimo (0 = tutte)")}</label><input type="number" min="0" data-bind="oldCopiesKeep" value="${t.oldCopiesKeep ?? 0}" /></div>
              <div class="field"><label>${L("…ed elimina quelle più vecchie di N giorni (0 = mai)")}</label><input type="number" min="0" data-bind="oldCopiesDays" value="${t.oldCopiesDays ?? 0}" /></div>
            </div>`
          : ''
      }
      <div class="field span-2">
        <label>${L("Limite di spazio della cartella in GB (0 = nessun limite): se superato, elimina i file più vecchi")}</label>
        <input type="number" min="0" step="0.5" data-bind="quotaGB" value="${t.quotaGB ?? 0}" />
      </div>
      <div class="field span-2">
        <div class="btn-row">
          <button type="button" class="btn btn-sm" id="btn-preview-cleanup" title="${escapeHtml(L("Mostra che cosa verrebbe spostato o eliminato adesso, senza toccare nulla"))}">${L("👁 Anteprima pulizia")}</button>
          <button type="button" class="btn btn-sm" id="btn-run-cleanup" title="${escapeHtml(L("Esegue solo la pulizia della cartella, senza scaricare"))}">${L("🧹 Pulisci ora")}</button>
        </div>
        <pre class="action-preview" id="cleanup-preview" style="display:none"></pre>
      </div>
      <div class="field span-2">
        <label>${L("Checksum SHA-256 atteso (facoltativo: se il file scaricato non coincide, il download fallisce)")}</label>
        <input type="text" data-bind="expectedSha256" value="${escapeHtml(t.expectedSha256 || '')}" placeholder="${escapeHtml(L("es. 9f86d081884c7d659a2feaa0c55ad015…"))}" />
      </div>
      <div class="field span-2">
        <label>${L("Nome del file")}</label>
        <select data-bind="filenameMode" data-reflow="true">
          <option value="fixed" ${filenameMode === 'fixed' ? 'selected' : ''}>${L("Nome fisso")}</option>
          <option value="fromUrl" ${filenameMode === 'fromUrl' ? 'selected' : ''}>${L("Come nell'URL")}</option>
          <option value="template" ${filenameMode === 'template' ? 'selected' : ''}>${L("Modello con placeholder (data, contatore, ...)")}</option>
          <option value="ask" ${filenameMode === 'ask' ? 'selected' : ''}>${L("Chiedi dove salvare e come nominare a fine download")}</option>
        </select>
      </div>
      ${
        filenameMode === 'fixed'
          ? `<div class="field span-2"><label>${L("Nome file")}</label><input type="text" data-bind="fixedFilename" value="${escapeHtml(t.fixedFilename)}" /></div>`
          : ''
      }
      ${
        filenameMode === 'template'
          ? `<div class="field span-2">
              <label>${L("Modello nome file")}</label>
              <input type="text" class="template-field" data-bind="filenameTemplate" value="${escapeHtml(t.filenameTemplate)}" />
              <div class="placeholder-chips">
                ${PLACEHOLDERS.map((p) => `<span class="chip" data-insert="${escapeHtml(p.label)}" title="${escapeHtml(L(p.desc))}">${escapeHtml(p.label)}</span>`).join('')}
              </div>
            </div>`
          : ''
      }
      ${
        filenameMode === 'ask'
          ? `<div class="hint">${L("Al termine del download si aprirà la finestra \"Salva con nome\" per scegliere nome e cartella finali.")}</div>`
          : ''
      }
    </div>

    <div class="card">
      <h3>${escapeHtml(tr('schedules'))} <span class="hint">${escapeHtml(tr('schedulesHint'))}</span></h3>
      <div id="schedules-list">
        ${(t.schedules || []).map(renderScheduleRow).join('') || `<div class="hint">${escapeHtml(tr('noSchedulesYet'))}</div>`}
      </div>
      <button class="btn btn-sm" id="btn-add-schedule">${escapeHtml(tr('addSchedule'))}</button>
    </div>

    ${renderHolidaysCard(t)}
    ${renderExceptionsCard(t)}

    <div class="card">
      <h3>${escapeHtml(tr('postActions'))} <span class="hint">${escapeHtml(tr('postActionsHint'))}</span></h3>
      <div id="actions-list">
        ${(t.postActions || []).map(renderActionRow).join('') || `<div class="hint">${escapeHtml(tr('noActionsYet'))}</div>`}
      </div>
      <button class="btn btn-sm" id="btn-add-action">${escapeHtml(tr('addAction'))}</button>
    </div>

    <div class="editor-actions editor-actions-bottom">
      <button class="btn" id="btn-export-task" title="${escapeHtml(L("Salva questo task in un file, per condividerlo o duplicarlo su un altro PC"))}">${L("⤓ Esporta task")}</button>
      <div class="editor-actions" style="margin-left:auto">
        <button class="btn btn-danger" id="btn-delete-task">${escapeHtml(tr('delete'))}</button>
        <button class="btn btn-primary" id="btn-save-task">${escapeHtml(tr('save'))}</button>
      </div>
    </div>
  `;

  bindEditorEvents();
}

// Settings tabs: the same names and order in every OnAir Garage app (apps/COMMON-FEATURES.md, 5.1), then the app's own
// tabs right after General.
const SETTINGS_TABS = ['general', 'reliability', 'alerts', 'categories', 'updates', 'backup', 'help'];

function settingsTabLabel(id) {
  return { general: L('Generali'), reliability: L('Affidabilità'), alerts: L('Avvisi'), categories: L('Categorie'), updates: L('Aggiornamenti'), backup: L('Backup'), help: L('Aiuto e informazioni') }[id];
}

function toggleRow(key, label, on, attr = 'data-setting-toggle') {
  return `<div class="field span-2"><label class="toggle"><span class="switch ${on ? 'on' : ''}" ${attr}="${key}"></span> ${label}</label></div>`;
}

// password / token field with the show-hide button; it opens hidden every time the page is shown
function secretField(attrs, value, placeholder = '') {
  return `<div class="password-wrap"><input type="password" ${attrs} value="${escapeHtml(value || '')}" autocomplete="new-password" placeholder="${escapeHtml(placeholder)}" /><button type="button" class="btn btn-sm password-eye" data-toggle-password title="${escapeHtml(L("Mostra/nascondi password"))}">👁</button></div>`;
}

function settingsGeneralHtml(s) {
  return `
    <div class="card">
      <h3>${escapeHtml(tr('general'))}</h3>
      <div class="field-grid">
        <div class="field">
          <label>${L("Tema interfaccia")}</label>
          <select id="setting-theme-mode">
            <option value="dark" ${(s.themeMode || 'dark') === 'dark' ? 'selected' : ''}>${L("Scuro")}</option>
            <option value="light" ${s.themeMode === 'light' ? 'selected' : ''}>${L("Chiaro")}</option>
          </select>
        </div>
        <div class="field">
          <label>${L("Lingua guida/istruzioni")}</label>
          <select id="setting-language">
            <option value="it" ${(s.language || 'it') === 'it' ? 'selected' : ''}>Italiano</option>
            <option value="en" ${s.language === 'en' ? 'selected' : ''}>English</option>
            <option value="es" ${s.language === 'es' ? 'selected' : ''}>Español</option>
          </select>
        </div>
        <div class="field">
          <label>${L("Formato data e ora")}</label>
          <select id="setting-date-format">
            <option value="auto" ${(s.formatPreset ?? 'auto') === 'auto' ? 'selected' : ''}>${L("Automatico (secondo la lingua: it/es 24 ore GG/MM/AAAA, en AM/PM MM/GG/AAAA)")}</option>
            ${Object.entries(FORMAT_PRESETS)
              .map(([k, p]) => `<option value="${k}" ${(s.formatPreset ?? 'auto') === k ? 'selected' : ''}>${escapeHtml(L(p.label))}</option>`)
              .join('')}
          </select>
          <div class="hint">${L("Vale per tutta l'interfaccia. I campi orario/data dell'editor delle pianificazioni cambiano dopo il riavvio dell'app.")}</div>
        </div>
        <div class="field">
          <label>${L("Nome di questa installazione (compare negli avvisi)")}</label>
          <input type="text" id="setting-installation-name" maxlength="60" value="${escapeHtml(s.installationName || '')}" placeholder="${escapeHtml(L("es. Server sala regia"))}" />
          <div class="hint">${L("Ogni avviso inizia con [G-Downloader · nome]: con più PC in studio si capisce quale scrive. Vuoto = nome del computer.")}</div>
        </div>
      </div>
      <h4 class="settings-sub">${L("Uso non presidiato")}</h4>
      ${toggleRow('startOnBoot', L("Avvia G-Downloader all'accensione del computer"), s.startOnBoot)}
      ${toggleRow('startMinimized', L("Avvia ridotto a icona (nella tray)"), s.startMinimized)}
      ${toggleRow('closeHint', L("Quando chiudo la finestra, avvisami che l'app resta attiva nella tray"), s.closeHint !== false)}
      ${toggleRow('keepAwake', L("Tieni sveglio il computer finché l'app è aperta (impedisce la sospensione)"), s.keepAwake)}
      <div class="field">
        <label>${L("Icona barra menù")}</label>
        <select id="setting-tray-style">
          <option value="white" ${(s.trayIconStyle || 'white') === 'white' ? 'selected' : ''}>${L("Bianca (MacOs like)")}</option>
          <option value="color" ${s.trayIconStyle === 'color' ? 'selected' : ''}>${L("Blu (colore del brand)")}</option>
        </select>
      </div>
      <div class="hint">${L("Chiudendo la finestra l'app resta nella tray (con un avviso, che si può togliere); una seconda apertura mostra la finestra già aperta; dimensione e posizione della finestra vengono ricordate.")}</div>
      <h4 class="settings-sub">${L("Notifiche")}</h4>
      ${toggleRow('notifyOnSuccess', L("Notifica quando un download va a buon fine"), s.notifyOnSuccess)}
      ${toggleRow('notifyOnError', L("Notifica in caso di errore"), s.notifyOnError)}
      ${toggleRow('openFolderOnNotificationClick', L("Cliccando la notifica di successo, apri la cartella del file scaricato"), s.openFolderOnNotificationClick)}
      <h4 class="settings-sub">${L("Nuovi task")}</h4>
      <div class="field span-2">
        <label>${L("Cartella di destinazione predefinita")}</label>
        <div class="inline-fields">
          <input type="text" style="flex:1;min-width:280px" id="setting-default-dest" value="${escapeHtml(s.defaultDestination || '')}" />
          <button class="btn" id="btn-pick-default-folder">${escapeHtml(tr('browse'))}</button>
        </div>
      </div>
      <div class="field-grid">
        <div class="field">
          <label>${L("Tentativi di default per i nuovi task")}</label>
          <input type="number" min="0" id="setting-default-retries" value="${s.defaultRetries ?? 3}" />
        </div>
        <div class="field">
          <label>${L("Attesa di default tra tentativi (ms)")}</label>
          <input type="number" min="1000" step="1000" id="setting-default-retry-delay" value="${s.defaultRetryDelayMs ?? 15000}" />
        </div>
      </div>
      <div class="hint">${L("Valgono solo per i nuovi task creati da qui in poi; i task esistenti mantengono il proprio valore, modificabile nella scheda \"Sorgente\".")}</div>
    </div>`;
}

function settingsReliabilityHtml(s) {
  return `
    <div class="card">
      <h3>${L("Affidabilità")}</h3>
      ${toggleRow('checkMinFileSize', L("Verifica che il file scaricato non sia troppo piccolo (tratta come errore e riprova)"), s.checkMinFileSize)}
      ${
        s.checkMinFileSize
          ? `<div class="field">
              <label>${L("Dimensione minima accettata (KB)")}</label>
              <input type="number" min="1" id="setting-min-file-size" value="${s.minFileSizeKB ?? 1}" />
            </div>`
          : ''
      }
      ${toggleRow('warnIfUnchanged', L("Avvisa se il file scaricato è identico all'ultimo (possibile contenuto non aggiornato alla fonte)"), s.warnIfUnchanged)}
      ${toggleRow('watchdogMissedSchedules', L("Avvisa all'avvio se sono state saltate pianificazioni (app non attiva all'orario previsto)"), s.watchdogMissedSchedules)}
      <div class="hint">${L("Per un file che la fonte pubblica in ritardo c'è, in ogni task, \"Attesa del file\" (scheda Sorgente).")}</div>
    </div>
    <div class="card">
      <h3>${L("Prestazioni e controlli")}</h3>
      <div class="field-grid">
        <div class="field">
          <label>${L("Download contemporanei al massimo (0 = nessun limite, 1 = uno alla volta)")}</label>
          <input type="number" min="0" id="setting-max-parallel" value="${s.maxParallelDownloads ?? 0}" />
        </div>
        <div class="field">
          <label>${L("Avvisa se la fonte risulta ferma dopo N download identici di fila (0 = disattivato)")}</label>
          <input type="number" min="0" id="setting-stale-runs" value="${s.staleAlertRuns ?? 0}" />
        </div>
      </div>
      <div class="hint">${L("L'avviso \"fonte ferma\" usa email/Telegram se attivi. I download in eccesso restano in attesa e partono appena se ne libera uno.")}</div>
    </div>`;
}

function settingsAlertsHtml(s) {
  const email = s.notifications?.email || {};
  const telegram = s.notifications?.telegram || {};
  const recipients = Array.isArray(telegram.recipients) ? telegram.recipients : [];
  return `
    ${settingsHolidaysHtml(s)}
    <div class="card">
      <h3>${L("Report e log")}</h3>
      <div class="field-grid">
        <div class="field">
          <label>${L("Report riepilogativo via email")}</label>
          <select id="setting-report-frequency">
            <option value="off" ${(s.reportFrequency || 'off') === 'off' ? 'selected' : ''}>${L("Disattivato")}</option>
            <option value="daily" ${s.reportFrequency === 'daily' ? 'selected' : ''}>${L("Giornaliero")}</option>
            <option value="weekly" ${s.reportFrequency === 'weekly' ? 'selected' : ''}>${L("Settimanale (lunedì)")}</option>
          </select>
        </div>
        <div class="field">
          <label>${L("Ora di invio")}</label>
          <input type="number" min="0" max="23" id="setting-report-hour" value="${s.reportHour ?? 7}" />
        </div>
      </div>
      <div class="hint">${L("Usa la configurazione email qui sotto. Riepiloga i download completati/falliti nel periodo, con dettaglio errori; i giorni saltati per un'eccezione di calendario non contano come falliti.")}</div>
    </div>

    <div class="card">
      <h3>${L("Avvisi via email")}</h3>
      ${toggleRow('email.enabled', L("Abilita avvisi email"), email.enabled, 'data-notif-toggle')}
      <div class="field-grid">
        <div class="field"><label>${L("Server SMTP")}</label><input type="text" data-notif="email.host" value="${escapeHtml(email.host || '')}" placeholder="${escapeHtml(L("smtp.esempio.com"))}" /></div>
        <div class="field"><label>${L("Porta")}</label><input type="number" data-notif="email.port" value="${email.port ?? 587}" /></div>
        <div class="field"><label class="toggle"><span class="switch ${email.secure ? 'on' : ''}" data-notif-toggle="email.secure"></span> ${L("Connessione cifrata fin dall'inizio (SSL/TLS, di solito porta 465)")}</label>
          <div class="hint">${L("Spenta: la connessione si cifra con STARTTLS (di solito porta 587). Con un utente la connessione deve essere cifrata: la password non viaggia mai in chiaro.")}</div></div>
        <div class="field"><label>${L("Utente SMTP")}</label><input type="text" data-notif="email.user" value="${escapeHtml(email.user || '')}" autocomplete="off" /></div>
        <div class="field"><label>${L("Password SMTP")}</label>${secretField('data-notif="email.pass"', email.pass)}</div>
        <div class="field"><label>${L("Mittente")}</label><input type="text" data-notif="email.from" value="${escapeHtml(email.from || '')}" placeholder="${escapeHtml(L("downloader@tuodominio.it"))}" /></div>
        <div class="field span-2"><label>${L("Destinatari (separati da virgola, spazio o a capo)")}</label><input type="text" data-notif-list="email.recipients" value="${escapeHtml((email.recipients || []).join(', '))}" placeholder="${escapeHtml(L("anna@example.com, mario@example.com"))}" />
          <div class="hint">${L("Un solo messaggio per tutti, con i destinatari in copia nascosta (Bcc): nessuno vede gli indirizzi degli altri. Al massimo 20.")}</div></div>
      </div>
      <button class="btn btn-sm" id="btn-test-email">${L("Invia email di prova")}</button>
      <span id="email-test-result" class="hint"></span>
    </div>

    <div class="card">
      <h3>${L("Avvisi via Telegram")}</h3>
      ${toggleRow('telegram.enabled', L("Abilita avvisi Telegram"), telegram.enabled, 'data-notif-toggle')}
      <div class="field-grid">
        <div class="field"><label>${L("Bot Token")}</label>${secretField('data-notif="telegram.botToken"', telegram.botToken, '123456:ABC-DEF...')}</div>
      </div>
      <label class="field-label">${L("Destinatari")}</label>
      <div id="telegram-recipients">
        ${recipients
          .map(
            (r, i) => `<div class="inline-fields" style="margin-bottom:6px">
              <input type="text" data-tg-chat="${i}" value="${escapeHtml(r.chatId || '')}" placeholder="${escapeHtml(L("Chat ID (es. 123456789 o -1001234567890)"))}" />
              <input type="text" data-tg-note="${i}" value="${escapeHtml(r.note || '')}" placeholder="${escapeHtml(L("Nota: chi è (es. Anna, Regia)"))}" />
              <button class="btn btn-sm" data-tg-remove="${i}" title="${escapeHtml(L("Rimuovi"))}">✕</button>
            </div>`
          )
          .join('')}
      </div>
      <button class="btn btn-sm" id="btn-add-tg-recipient">${L("+ Aggiungi destinatario")}</button>
      <details class="help-details">
        <summary>${L("Come trovo il Bot Token e i Chat ID?")}</summary>
        <div class="hint">
          <b>${L("Bot Token")}</b> ${L("(uguale per tutti i destinatari)")}
          <ol>
            <li>${L("Su Telegram apri")} <b>@BotFather</b> ${L("e scrivi")} <code>/newbot</code>${L("; scegli un nome e un username che finisce con \"bot\".")}</li>
            <li>${L("BotFather risponde con il token, del tipo")} <code>123456789:AAF…</code>${L(": copialo qui. Se usi già un bot, dal suo menu in BotFather (")}<code>/mybots</code> ${L("→ il bot → API Token) lo rivedi.")}</li>
            <li>${L("Il token è come una password: non pubblicarlo. Se finisce in mani sbagliate,")} <code>/revoke</code> ${L("in BotFather ne crea uno nuovo (poi aggiornalo ovunque il bot sia usato).")}</li>
          </ol>
          <b>${L("Chat ID di una persona")}</b>
          <ol>
            <li>${L("La persona apre il bot e preme")} <b>${L("Avvia")}</b> (<code>/start</code>${L("): senza questo passaggio il bot non può scriverle.")}</li>
            <li>${L("Poi scrive a")} <b>@userinfobot</b> ${L("(o @getidsbot): risponde con il suo")} <code>Id</code>${L(", un numero come")} <code>123456789</code>${L(". Quello è il Chat ID.")}</li>
          </ol>
          <b>${L("Chat ID di un gruppo o di un canale")}</b>
          <ol>
            <li>${L("Aggiungi il bot al gruppo (per un canale, come amministratore) e scrivi un messaggio.")}</li>
            <li>${L("Il Chat ID inizia con")} <code>-</code> (es. <code>-1001234567890</code>${L("): inseriscilo con il segno meno. Per leggerlo puoi aggiungere temporaneamente @getidsbot al gruppo.")}</li>
          </ol>
          <b>${L("Se il bot è già usato da altri programmi (es. Home Assistant)")}</b>${L(": hanno il loro webhook e la ricerca degli update da browser non funziona (errore 409). Non toglierlo: usa @userinfobot per i Chat ID. G-Downloader invia soltanto e non disturba gli altri programmi.")}
        </div>
      </details>
      <div class="hint">${L("Ogni destinatario riceve gli avvisi. Usa la nota per ricordare chi è. Telegram viene contattato solo se questa opzione è attiva.")}</div>
      <button class="btn btn-sm" id="btn-test-telegram">${L("Invia messaggio di prova")}</button>
      <span id="telegram-test-result" class="hint"></span>
    </div>`;
}

function settingsCategoriesHtml() {
  const cats = [...new Map(state.tasks.map((x) => [(x.category || '').trim().toLowerCase(), (x.category || '').trim()]).filter(([k]) => k)).values()].sort((a, b) => a.localeCompare(b));
  return `
    <div class="card">
      <h3>${L("Categorie e colori")}</h3>
      <div class="hint">${L("Ogni categoria ha un colore assegnato in automatico, usato nell'elenco dei task, nel Palinsesto e nelle etichette. Cliccalo per sceglierne un altro, ↺ ripristina quello automatico. Rinomina cambia il nome in tutti i task (se esiste già, le due categorie si uniscono); Elimina chiede dove spostare i task.")}</div>
      ${
        cats.length
          ? `<div class="cat-color-list">${cats
              .map(
                (c) => `<div class="cat-color-row">
              <input type="color" value="${categoryColor(c)}" data-cat-color="${escapeHtml(c)}" title="${escapeHtml(L("Cambia colore"))}" />
              <span class="cat-color-name">${escapeHtml(c)}</span>
              <span class="hint">${state.tasks.filter((x) => (x.category || '').trim().toLowerCase() === c.toLowerCase()).length} ${L('task')}</span>
              <button type="button" class="btn btn-xs btn-ghost" data-cat-reset="${escapeHtml(c)}" title="${escapeHtml(L("Ripristina il colore automatico"))}">↺</button>
              <button type="button" class="btn btn-xs" data-cat-rename="${escapeHtml(c)}">${L("Rinomina")}</button>
              <button type="button" class="btn btn-xs btn-danger" data-cat-delete="${escapeHtml(c)}">${L("Elimina")}</button>
            </div>`
              )
              .join('')}</div>
            <span id="cat-result" class="hint"></span>`
          : `<div class="hint">${L("Nessuna categoria: assegnane una ai task dal campo \"Categoria\".")}</div>`
      }
    </div>`;
}

function settingsUpdatesHtml(s) {
  return `
    <div class="card">
      <h3>${L("Aggiornamenti")}</h3>
      ${toggleRow('checkUpdates', L("Controlla automaticamente se esiste una nuova versione (avviso e download su richiesta, nessuna installazione automatica)"), s.checkUpdates !== false)}
      ${toggleRow('updateAlert', L("Avvisami anche via email/Telegram quando esce una nuova versione (una sola volta per versione)"), s.updateAlert !== false)}
      <div class="hint">${L("Il controllo avviene 15 secondi dopo l'avvio e poi ogni 24 ore. Si contatta solo la pagina delle release di G-Downloader su GitHub.")}</div>
      <div class="btn-row">
        <button class="btn" id="btn-check-updates">${L("Controlla ora")}</button>
      </div>
      <div class="hint" id="update-last-check"></div>
      <div id="update-box"></div>
      <span id="update-result" class="hint"></span>
    </div>`;
}

function settingsBackupHtml() {
  return `
    <div class="card">
      <h3>${L("Backup configurazione")}</h3>
      <div class="hint">${L("Esporta o importa task, impostazioni, categorie e colori. Utile per portare la configurazione su un altro computer. Non contiene la cronologia dei download né i log.")}</div>
      <div class="field span-2" style="margin-top:10px">
        <label class="toggle"><input type="checkbox" id="backup-include-secrets" /> ${L("Includi password e token")}</label>
      </div>
      <div class="hint" id="backup-secrets-warning" style="display:none;color:var(--err)">${L("Attenzione: il file conterrà password e token in chiaro (SMTP, Telegram, password dei server e indirizzi con credenziali). Conservalo in un posto sicuro e non condividerlo.")}</div>
      <div class="hint" id="backup-secrets-note">${L("Spento (consigliato): password e token restano fuori dal file e, dopo l'importazione, l'app ti elenca quelli da riscrivere.")}</div>
      <div class="inline-fields" style="margin-top:8px">
        <button class="btn" id="btn-export-config">${L("Esporta")}</button>
        <select id="backup-import-mode">
          <option value="replace">${L("Importa: sostituisci tutto")}</option>
          <option value="add">${L("Importa: aggiungi solo i task mancanti")}</option>
        </select>
        <button class="btn" id="btn-import-config">${L("Importa")}</button>
      </div>
      <div class="hint">${L("Sostituisci tutto: impostazioni e task diventano quelli del file. Aggiungi solo i mancanti: i task che questo PC non ha vengono aggiunti, spenti; impostazioni e task esistenti restano come sono. Una password che il file non contiene resta quella di questo PC, solo per lo stesso server e utente. Se il file esegue programmi, ti viene chiesto prima di importare.")}</div>
      <span id="config-transfer-result" class="hint"></span>
      <div id="config-missing"></div>
    </div>`;
}

function settingsHelpHtml() {
  return `
    <div class="card">
      <h3>${L("Aiuto e informazioni")}</h3>
      <div class="hint">${L("Versione, licenza, collegamenti, informazioni per l'assistenza e cartella dei log sono nella pagina Aiuto e informazioni.")}</div>
      <div class="btn-row"><button class="btn" id="btn-open-help-page">${L("Apri Aiuto e informazioni")}</button></div>
    </div>`;
}

function renderSettings() {
  const root = document.getElementById('editor-root');
  const s = state.settings || {};
  const tab = SETTINGS_TABS.includes(state.settingsTab) ? state.settingsTab : 'general';
  const body = { general: () => settingsGeneralHtml(s), reliability: () => settingsReliabilityHtml(s), alerts: () => settingsAlertsHtml(s), categories: settingsCategoriesHtml, updates: () => settingsUpdatesHtml(s), backup: settingsBackupHtml, help: settingsHelpHtml }[tab]();
  root.innerHTML = `
    <div class="editor-header">
      <div class="editor-title"><h2 style="margin:0">${L("Impostazioni")}</h2></div>
    </div>
    <div class="settings-tabs" role="tablist">
      ${SETTINGS_TABS.map((id) => `<button type="button" role="tab" class="settings-tab ${id === tab ? 'active' : ''}" data-settings-tab="${id}">${escapeHtml(settingsTabLabel(id))}</button>`).join('')}
    </div>
    ${body}`;

  root.querySelectorAll('[data-settings-tab]').forEach((el) =>
    el.addEventListener('click', () => {
      state.settingsTab = el.dataset.settingsTab;
      renderSettings();
    })
  );
  bindSettings(root, tab);
}

// Looks for an element only in the tab that is shown.
function onSettings(id, evt, fn) {
  document.getElementById(id)?.addEventListener(evt, fn);
}

async function patchSettings(patch) {
  state.settings = await window.api.settings.update(patch);
  return state.settings;
}

function bindSettings(root, tab) {
  root.querySelectorAll('[data-setting-toggle]').forEach((el) => {
    el.addEventListener('click', async () => {
      await patchSettings({ [el.dataset.settingToggle]: !el.classList.contains('on') });
      renderSettings();
    });
  });
  onSettings('setting-theme-mode', 'change', async (e) => {
    await patchSettings({ themeMode: e.target.value });
    applyTheme(state.settings.themeMode);
  });
  onSettings('setting-tray-style', 'change', (e) => patchSettings({ trayIconStyle: e.target.value }));
  onSettings('setting-date-format', 'change', async (e) => {
    await patchSettings({ formatPreset: e.target.value });
    renderSidebar();
    renderNextWidget();
    tickClock();
  });
  onSettings('setting-language', 'change', async (e) => {
    await patchSettings({ language: e.target.value });
    applyStaticTranslations();
    renderSidebar();
    renderNextWidget();
    renderSettings();
  });
  onSettings('setting-installation-name', 'change', (e) => patchSettings({ installationName: e.target.value }));
  onSettings('setting-default-dest', 'change', (e) => patchSettings({ defaultDestination: e.target.value }));
  onSettings('btn-pick-default-folder', 'click', async () => {
    const folder = await window.api.dialogs.pickFolder();
    if (folder) {
      document.getElementById('setting-default-dest').value = folder;
      await patchSettings({ defaultDestination: folder });
    }
  });
  onSettings('setting-default-retries', 'change', (e) => patchSettings({ defaultRetries: Number(e.target.value) }));
  onSettings('setting-default-retry-delay', 'change', (e) => patchSettings({ defaultRetryDelayMs: Number(e.target.value) }));
  onSettings('setting-max-parallel', 'change', (e) => patchSettings({ maxParallelDownloads: Math.max(0, Number(e.target.value) || 0) }));
  onSettings('setting-stale-runs', 'change', (e) => patchSettings({ staleAlertRuns: Math.max(0, Number(e.target.value) || 0) }));
  onSettings('setting-min-file-size', 'change', (e) => patchSettings({ minFileSizeKB: Number(e.target.value) }));
  onSettings('setting-report-frequency', 'change', (e) => patchSettings({ reportFrequency: e.target.value }));
  onSettings('setting-report-hour', 'change', (e) => patchSettings({ reportHour: Number(e.target.value) }));

  if (tab === 'updates') bindUpdatesTab();
  if (tab === 'categories') bindCategoriesTab(root);
  if (tab === 'alerts') bindAlertsTab(root);
  if (tab === 'backup') bindBackupTab();
  onSettings('btn-open-help-page', 'click', () => {
    state.mode = 'about';
    state.selectedId = null;
    renderSidebar();
    renderEditor();
  });
}

function bindUpdatesTab() {
  paintUpdate();
  paintLastCheck();
  onSettings('btn-check-updates', 'click', async () => {
    if (upd.state === 'downloading') return;
    const out = document.getElementById('update-result');
    out.style.color = '';
    out.textContent = L('Controllo in corso…');
    const info = await window.api.updates.check();
    upd.lastCheck = info.state?.lastCheck || upd.lastCheck;
    paintLastCheck();
    if (!info.ok) {
      // a failed check leaves a downloaded installer usable
      if (upd.state === 'ready') paintUpdate();
      out.style.color = 'var(--err)';
      out.textContent = L('Controllo non riuscito: ') + info.error;
    } else if (info.available) {
      out.textContent = '';
      showUpdateBanner(info);
      paintUpdate();
    } else {
      out.style.color = 'var(--ok)';
      out.textContent = L('Sei aggiornato (versione {current}) ✓', { current: info.current }) + (info.noRelease ? ' ' + L('Nessuna release pubblicata') + '.' : '');
    }
  });
}

function bindCategoriesTab(root) {
  const saveCategoryColor = async (name, color) => {
    const colors = { ...(state.settings.categoryColors || {}) };
    if (color) colors[name] = color;
    else delete colors[name];
    await patchSettings({ categoryColors: colors });
    renderSidebar();
    renderSettings();
  };
  root.querySelectorAll('[data-cat-color]').forEach((el) => el.addEventListener('change', () => saveCategoryColor(el.dataset.catColor, el.value)));
  root.querySelectorAll('[data-cat-reset]').forEach((el) => el.addEventListener('click', () => saveCategoryColor(el.dataset.catReset, null)));
  const after = async (res, message) => {
    if (!res.ok) {
      alert(res.error || 'error');
      return;
    }
    state.settings = res.settings;
    await loadTasks();
    renderSidebar();
    renderSettings();
    const out = document.getElementById('cat-result');
    if (out) out.textContent = message;
  };
  root.querySelectorAll('[data-cat-rename]').forEach((el) =>
    el.addEventListener('click', async () => {
      const from = el.dataset.catRename;
      const to = prompt(L('Nuovo nome per la categoria "{name}" (se esiste già, le due categorie si uniscono):', { name: from }), from);
      if (to === null || !to.trim() || to.trim() === from) return;
      const res = await window.api.categories.rename(from, to.trim());
      await after(res, res.merged ? L('Categorie unite: {n} task spostati.', { n: res.count }) : L('Categoria rinominata in {n} task.', { n: res.count }));
    })
  );
  root.querySelectorAll('[data-cat-delete]').forEach((el) =>
    el.addEventListener('click', () => {
      const name = el.dataset.catDelete;
      const others = [...new Set(state.tasks.map((x) => (x.category || '').trim()).filter((c) => c && c.toLowerCase() !== name.toLowerCase()))].sort((a, b) => a.localeCompare(b));
      openModal(`
        <h3>${escapeHtml(L('Elimina la categoria "{name}"', { name }))}</h3>
        <p>${escapeHtml(L('I task di questa categoria non vengono eliminati. Dove li sposto?'))}</p>
        <div class="field"><select id="cat-move-to">
          <option value="">${escapeHtml(L('Nessuna categoria'))}</option>
          ${others.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
        </select></div>
        <div class="btn-row"><button class="btn btn-danger" id="cat-delete-ok">${escapeHtml(L('Elimina categoria'))}</button><button class="btn" data-close-app-modal>${escapeHtml(L('Annulla'))}</button></div>`);
      document.getElementById('cat-delete-ok').addEventListener('click', async () => {
        const moveTo = document.getElementById('cat-move-to').value;
        closeModal();
        const res = await window.api.categories.remove(name, moveTo);
        await after(res, L('Categoria eliminata: {n} task spostati.', { n: res.count }));
      });
    })
  );
}


// Settings → Alerts → Date rosse: the calendar, the days to leave out, the user's own days and the advance notice.
const holidaysUi = { catalog: [], upcoming: [] };
function settingsHolidaysHtml(s) {
  const h = s.holidays || {};
  const notice = h.notice || {};
  const country = h.country || 'auto';
  return `
    <div class="card" id="holidays-card">
      <h3>${L("Date rosse (festività)")}</h3>
      <div class="hint">${L("Le agenzie nelle feste mandano il palinsesto della domenica. Qui scegli il calendario; poi, in ogni task, \"Date rosse\" dice cosa fare. L'app ti avvisa con anticipo (anche per chiedere alle agenzie cosa faranno) su email, Telegram, notifica del computer e banner nell'app.")}</div>
      <div class="field-grid">
        <div class="field"><label>${L("Calendario")}</label>
          <select id="hol-country">
            <option value="auto" ${country === 'auto' ? 'selected' : ''}>${L("Automatico (dalla lingua dell'app)")}</option>
            <option value="IT" ${country === 'IT' ? 'selected' : ''}>${L("Italia")}</option>
            <option value="ES" ${country === 'ES' ? 'selected' : ''}>${L("Spagna")}</option>
            <option value="none" ${country === 'none' ? 'selected' : ''}>${L("Nessuno (solo le mie date)")}</option>
          </select></div>
        <div class="field"><label>${L("Avvisami con anticipo di (giorni)")}</label>
          <input type="number" min="1" max="60" id="hol-days" value="${notice.daysBefore ?? 7}" /></div>
      </div>
      ${toggleRow('hol-notice', L("Avvisi attivi per le date rosse"), notice.enabled !== false, 'data-hol-toggle')}
      ${toggleRow('hol-daybefore', L("Ripeti l'avviso il giorno prima"), notice.dayBefore !== false, 'data-hol-toggle')}
      <h4 class="settings-sub">${L("Giorni del calendario")}</h4>
      <div id="hol-catalog"></div>
      <h4 class="settings-sub">${L("Le mie date (patrono, giorni di chiusura…)")}</h4>
      <div id="hol-custom"></div>
      <div class="field-grid">
        <div class="field"><label>${L("Data")}</label><input type="date" id="hol-c-date" /></div>
        <div class="field"><label>${L("Nome (facoltativo)")}</label><input type="text" id="hol-c-name" maxlength="80" placeholder="${escapeHtml(L("es. Sant'Ambrogio"))}" /></div>
        <div class="field span-2"><label class="toggle"><input type="checkbox" id="hol-c-yearly" checked /> ${L("Ogni anno")}</label></div>
      </div>
      <div class="btn-row">
        <button class="btn btn-sm" id="hol-c-add">${L("+ Aggiungi data")}</button>
        <button class="btn btn-sm" id="hol-test">${L("Invia avviso di prova")}</button>
        <span class="hint" id="hol-test-out"></span>
      </div>
      <div class="hint">${L("L'avviso di prova usa la prossima data rossa e il testo vero, su tutti i canali attivi; non conta come avviso già dato.")}</div>
    </div>`;
}

async function bindHolidaysSettings(root) {
  const card = root.querySelector('#holidays-card');
  if (!card) return;
  const patch = async (fn) => {
    const cur = JSON.parse(JSON.stringify(state.settings.holidays || {}));
    cur.notice ||= {};
    fn(cur);
    await patchSettings({ holidays: cur });
  };
  const paint = async () => {
    holidaysUi.catalog = await window.api.holidays.catalog();
    const cust = state.settings.holidays?.custom || [];
    const catEl = document.getElementById('hol-catalog');
    if (catEl) {
      catEl.innerHTML = holidaysUi.catalog.length
        ? holidaysUi.catalog.map((d) => `<label class="toggle apply-task"><input type="checkbox" data-hol-day="${escapeHtml(d.id)}" ${d.removed ? '' : 'checked'} /> ${escapeHtml(dayLabel2(d.date))} — ${escapeHtml(d.name)}</label>`).join('')
        : `<div class="hint">${L("Nessun giorno: il calendario è \"nessuno\".")}</div>`;
      catEl.querySelectorAll('[data-hol-day]').forEach((el) =>
        el.addEventListener('change', async () => {
          await patch((h) => {
            const set = new Set(h.removed || []);
            if (el.checked) set.delete(el.dataset.holDay);
            else set.add(el.dataset.holDay);
            h.removed = [...set];
          });
        })
      );
    }
    const cuEl = document.getElementById('hol-custom');
    if (cuEl) {
      cuEl.innerHTML = cust.length
        ? cust.map((c, i) => `<div class="exception-row"><span class="exception-text">${escapeHtml(c.date.length === 5 ? c.date.split('-').reverse().join('/') + ' · ' + L('ogni anno') : dayLabel2(c.date))}${c.name ? ' — ' + escapeHtml(c.name) : ''}</span><button type="button" class="btn btn-xs" data-hol-del="${i}" title="${escapeHtml(L('Rimuovi'))}">✕</button></div>`).join('')
        : `<div class="hint">${L("Nessuna data tua.")}</div>`;
      cuEl.querySelectorAll('[data-hol-del]').forEach((el) =>
        el.addEventListener('click', async () => {
          await patch((h) => h.custom.splice(Number(el.dataset.holDel), 1));
          renderSettings();
        })
      );
    }
  };
  onSettings('hol-country', 'change', async (e) => {
    await patch((h) => (h.country = e.target.value));
    renderSettings();
  });
  onSettings('hol-days', 'change', (e) => patch((h) => (h.notice.daysBefore = Math.min(60, Math.max(1, Number(e.target.value) || 7)))));
  card.querySelectorAll('[data-hol-toggle]').forEach((el) =>
    el.addEventListener('click', async () => {
      const on = !el.classList.contains('on');
      await patch((h) => {
        if (el.dataset.holToggle === 'hol-notice') h.notice.enabled = on;
        else h.notice.dayBefore = on;
      });
      renderSettings();
    })
  );
  onSettings('hol-c-add', 'click', async () => {
    const date = document.getElementById('hol-c-date').value;
    if (!date) {
      alert(L('Scegli una data.'));
      return;
    }
    const yearly = document.getElementById('hol-c-yearly').checked;
    const name = document.getElementById('hol-c-name').value.trim();
    await patch((h) => (h.custom = [...(h.custom || []), { date: yearly ? date.slice(5) : date, name }]));
    renderSettings();
  });
  onSettings('hol-test', 'click', async () => {
    const out = document.getElementById('hol-test-out');
    out.textContent = '…';
    const r = await window.api.holidays.testNotice();
    if (!r.ok) {
      out.style.color = 'var(--err)';
      out.textContent = L('Nessuna data rossa in calendario.');
      return;
    }
    const bad = Object.entries(r.results || {}).filter(([, v]) => !v.ok);
    out.style.color = bad.length ? 'var(--err)' : 'var(--ok)';
    out.textContent = bad.length ? bad.map(([k, v]) => `${k}: ${v.error}`).join(' | ') : L('Avviso di prova inviato ({date}).', { date: r.date });
  });
  await paint();
}

function bindAlertsTab(root) {
  bindHolidaysSettings(root);
  async function patchNotifications(path, value) {
    const notifications = JSON.parse(JSON.stringify(state.settings.notifications || {}));
    setPath(notifications, path, value);
    await patchSettings({ notifications });
    return state.settings.notifications;
  }
  root.querySelectorAll('[data-notif-toggle]').forEach((el) =>
    el.addEventListener('click', async () => {
      await patchNotifications(el.dataset.notifToggle, !el.classList.contains('on'));
      renderSettings();
    })
  );
  root.querySelectorAll('[data-notif]').forEach((el) =>
    el.addEventListener('change', async () => {
      await patchNotifications(el.dataset.notif, el.type === 'number' ? Number(el.value) : el.value);
    })
  );
  root.querySelectorAll('[data-notif-list]').forEach((el) =>
    el.addEventListener('change', async () => {
      await patchNotifications(el.dataset.notifList, el.value.split(/[\s,;]+/).filter(Boolean));
      renderSettings();
    })
  );
  const current = () => state.settings.notifications?.telegram?.recipients || [];
  const readRecipients = () =>
    current().map((r, i) => ({
      chatId: root.querySelector(`[data-tg-chat="${i}"]`)?.value.trim() ?? r.chatId,
      note: root.querySelector(`[data-tg-note="${i}"]`)?.value.trim() ?? r.note
    }));
  // an empty row is kept while it is being typed: the settings drop it, the screen does not
  const saveRecipients = async (list) => patchNotifications('telegram.recipients', list);
  root.querySelectorAll('[data-tg-chat],[data-tg-note]').forEach((el) => el.addEventListener('change', () => saveRecipients(readRecipients())));
  root.querySelectorAll('[data-tg-remove]').forEach((el) =>
    el.addEventListener('click', async () => {
      await saveRecipients(readRecipients().filter((_, i) => i !== Number(el.dataset.tgRemove)));
      renderSettings();
    })
  );
  onSettings('btn-add-tg-recipient', 'click', async () => {
    const list = [...readRecipients(), { chatId: '', note: '' }];
    // the settings keep only rows with a chat ID, so show the empty row without saving it
    const tg = state.settings.notifications.telegram;
    tg.recipients = list;
    renderSettings();
  });
  onSettings('btn-test-email', 'click', async () => {
    const out = document.getElementById('email-test-result');
    out.textContent = L('Invio in corso…');
    const result = await window.api.notifications.testEmail(state.settings.notifications.email);
    out.textContent = result.ok ? L('✓ Email inviata') : `✕ ${result.error}`;
  });
  onSettings('btn-test-telegram', 'click', async () => {
    const out = document.getElementById('telegram-test-result');
    out.textContent = L('Invio in corso…');
    const result = await window.api.notifications.testTelegram(state.settings.notifications.telegram);
    out.textContent = result.ok ? L('✓ Messaggio inviato a tutti i destinatari') : `✕ ${result.error}`;
  });
}

function missingSecretLabel(m) {
  const kind = { 'email.pass': L('Password SMTP (avvisi email)'), 'telegram.botToken': L('Bot Token Telegram'), 'task-auth': L('Password del server'), url: L('Indirizzo con utente e password'), header: L('Intestazione con chiave o token') }[m.kind] || m.kind;
  return m.name ? `${kind} — ${m.name}` : kind;
}

function bindBackupTab() {
  const box = document.getElementById('backup-include-secrets');
  const sync = () => {
    document.getElementById('backup-secrets-warning').style.display = box.checked ? '' : 'none';
    document.getElementById('backup-secrets-note').style.display = box.checked ? 'none' : '';
  };
  box.addEventListener('change', sync);
  sync();
  onSettings('btn-export-config', 'click', async () => {
    const out = document.getElementById('config-transfer-result');
    const result = await window.api.config.export({ includeSecrets: box.checked });
    if (result.canceled) return;
    out.style.color = result.ok ? '' : 'var(--err)';
    out.textContent = result.ok ? L('✓ Salvato in {path}', { path: result.filePath }) + (result.includesSecrets ? ' — ' + L('contiene password e token in chiaro') : '') : `✕ ${result.error}`;
  });
  onSettings('btn-import-config', 'click', async () => {
    const out = document.getElementById('config-transfer-result');
    const list = document.getElementById('config-missing');
    const result = await window.api.config.import({ mode: document.getElementById('backup-import-mode').value });
    if (result.canceled) return;
    list.innerHTML = '';
    if (!result.ok) {
      out.style.color = 'var(--err)';
      out.textContent = `✕ ${result.error}`;
      return;
    }
    out.style.color = '';
    out.textContent = result.mode === 'add' ? L('✓ Aggiunti {n} task (spenti)', { n: result.added }) : L('✓ Importati {n} task e impostazioni', { n: result.tasksCount });
    state.settings = result.settings;
    applyTheme(state.settings.themeMode);
    applyStaticTranslations();
    await loadTasks();
    renderSidebar();
    if (result.missing?.length) {
      list.innerHTML = `<div class="hint" style="color:var(--warn);margin-top:8px"><b>${escapeHtml(L('Da riscrivere (non erano nel file):'))}</b><ul>${result.missing.map((m) => `<li>${escapeHtml(missingSecretLabel(m))}</li>`).join('')}</ul></div>`;
    }
  });
}

// The tip card opens the site's own page in the app's language (same three addresses as src/tip.js, tested).
const TIP_URLS = { en: 'https://onairgarage.com/support/', it: 'https://onairgarage.com/it/support/', es: 'https://onairgarage.com/es/support/' };

async function renderAbout() {
  const root = document.getElementById('editor-root');
  if (!state.appInfo) state.appInfo = await window.api.app.info();
  const info = state.appInfo;
  const lang = state.settings?.language || 'it';
  const guide = GUIDE_CONTENT[lang] || GUIDE_CONTENT.it;

  root.innerHTML = `
    <div class="editor-header">
      <div class="editor-title"><h2 style="margin:0">${L("Aiuto e informazioni")}</h2></div>
    </div>

    <div class="card about-card">
      <img src="../assets/icon.png" alt="G-Downloader" class="about-icon" />
      <div>
        <div class="about-name">${escapeHtml(info.name)}</div>
        <div class="about-version">${L('Versione')} ${escapeHtml(info.version)}</div>
        <div class="hint">Electron ${escapeHtml(info.electron)} · Node ${escapeHtml(info.node)} · ${escapeHtml(info.platform)} ${escapeHtml(info.arch || '')}</div>
        <div class="hint">${L("Licenza MIT · © 2026 Graziano Melzi, OnAir Garage")}</div>
      </div>
    </div>

    <div class="card">
      <h3>${L("Assistenza")}</h3>
      <div class="btn-row">
        <button class="btn" id="btn-copy-support">${L("Copia info per assistenza")}</button>
        <button class="btn" id="btn-open-logs">${L("Apri cartella log")}</button>
        <button class="btn" id="btn-about-check-updates">${L("Controlla aggiornamenti")}</button>
      </div>
      <span class="hint" id="about-result"></span>
      <div class="hint">${L("Le info per l'assistenza contengono versione, sistema, lingua, nome dell'installazione, ultimo controllo aggiornamenti e ultimo errore: mai impostazioni, indirizzi, password o nomi di file.")}</div>
      <div class="hint">${L("Log: un file al giorno in una cartella dell'app, al massimo 5 MB ciascuno, gli ultimi 7 giorni.")}</div>
    </div>

    <div class="card">
      <h3>${L("Collegamenti")}</h3>
      <ul class="about-links">
        <li><a href="#" data-about-link="https://onairgarage.com/tools/g-downloader/">onairgarage.com/tools/g-downloader</a></li>
        <li><a href="#" data-about-link="release">${L("Pagina delle release (note di rilascio e installer)")}</a></li>
        <li><a href="#" data-about-link="mailto:hello@onairgarage.com">hello@onairgarage.com</a></li>
        <li><a href="#" data-about-link="https://onairgarage.com">onairgarage.com</a></li>
      </ul>
    </div>

    <div class="card tip-card">
      <button type="button" class="tip-jar-btn" data-about-link="${TIP_URLS[lang] || TIP_URLS.en}" aria-label="${L("Salvadanaio")}"><img src="img/tip-jar.png" alt="" class="tip-jar" width="80" height="59" /></button>
      <div class="tip-body">
        <p>${L("Ti è utile? Un caffè per i meccanici è sempre ben accetto.")}</p>
        <button type="button" class="tip-pill" data-about-link="${TIP_URLS[lang] || TIP_URLS.en}">${L("Salvadanaio")}</button>
      </div>
    </div>

    <div class="card">
      <h3>${L("Privacy")}</h3>
      <p>${L("G-Downloader contatta solo: le sorgenti dei tuoi task; GitHub (pagina delle release di questo programma) per il controllo degli aggiornamenti, se attivo; il server email e Telegram, solo se li hai attivati. Non invia statistiche e non ha account.")}</p>
    </div>

    <div class="card">
      <h3>${L("Componenti open source")}</h3>
      <p class="hint">Electron (MIT) · electron-store (MIT) · nodemailer (MIT-0) · basic-ftp (MIT) · cron-parser (MIT) · date-fns (MIT)</p>
    </div>

    <div class="card">
      <h3>${L("Primo avvio su Windows e macOS")}</h3>
      <p>${L("L'app è gratuita e senza certificato a pagamento. Windows: se compare SmartScreen, clicca \"Ulteriori informazioni\" e poi \"Esegui comunque\". macOS: l'app ha una firma ad-hoc, quindi al primo avvio compare \"sviluppatore non identificato\": apri Impostazioni di Sistema → Privacy e sicurezza e clicca \"Apri comunque\" (il clic destro → Apri non esiste più da macOS 15). Se una versione precedente dice \"app danneggiata\", nel Terminale: xattr -cr /Applications/G-Downloader.app && codesign --force --deep -s - /Applications/G-Downloader.app")}</p>
    </div>

    <div class="card">
      <div class="row-top" style="margin-bottom:12px">
        <h3 style="margin:0">${escapeHtml(guide.title)}</h3>
        <span class="spacer"></span>
        <select id="guide-language-select">
          ${Object.entries(GUIDE_CONTENT)
            .map(([code, g]) => `<option value="${code}" ${code === lang ? 'selected' : ''}>${g.label}</option>`)
            .join('')}
        </select>
      </div>
      ${guide.sections
        .map(
          (sec) => `
        <div class="guide-section">
          <h4>${escapeHtml(sec.h)}</h4>
          <p>${sec.p}</p>
        </div>`
        )
        .join('')}
    </div>
  `;

  root.querySelectorAll('[data-about-link]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const target = el.dataset.aboutLink;
      window.api.updates.open(target === 'release' ? upd.info?.url || '' : target);
    })
  );
  document.getElementById('btn-copy-support').addEventListener('click', async () => {
    const r = await window.api.support.copyInfo();
    document.getElementById('about-result').textContent = r.ok ? L('✓ Copiato negli appunti') : '';
  });
  document.getElementById('btn-open-logs').addEventListener('click', () => window.api.system.openLogFolder());
  document.getElementById('btn-about-check-updates').addEventListener('click', async () => {
    const out = document.getElementById('about-result');
    out.textContent = L('Controllo in corso…');
    const res = await window.api.updates.check();
    upd.lastCheck = res.state?.lastCheck || upd.lastCheck;
    if (!res.ok) out.textContent = L('Controllo non riuscito: ') + res.error;
    else if (res.available) {
      showUpdateBanner(res);
      out.textContent = L('Nuova versione {latest} disponibile (installata: {current}).', { latest: res.latest, current: res.current });
    } else out.textContent = L('Sei aggiornato (versione {current}) ✓', { current: res.current });
  });
  document.getElementById('guide-language-select').addEventListener('change', async (e) => {
    state.settings = await window.api.settings.update({ language: e.target.value });
    applyStaticTranslations();
    renderSidebar();
    renderNextWidget();
    renderAbout();
  });
}

// ---------- editor events ----------
function bindEditorEvents() {
  const root = document.getElementById('editor-root');

  root.querySelectorAll('[data-bind]').forEach((el) => {
    const bindPath = el.dataset.bind;
    if (el.classList.contains('template-field')) {
      el.addEventListener('focus', () => (lastFocusedTemplateInput = el));
    }
    const evt = el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input';
    el.addEventListener(evt, () => {
      let value = el.value;
      if (el.type === 'number') value = value === '' ? '' : Number(value);
      setPath(state.editing, bindPath, value);
      const scheduleFieldMatch = bindPath.match(/^schedules\.(\d+)\.(?!label$|enabled$)/);
      if (scheduleFieldMatch) rearmSchedule(state.editing.schedules[Number(scheduleFieldMatch[1])]);
      if (el.dataset.reflow) renderEditor();
    });
    // Paths pasted from Terminal/Finder often come wrapped in quotes or backslash-escaped
    // spaces (e.g. '/path/With MP3' or /path/With\ MP3) — clean them up once the user leaves the field.
    if (bindPath === 'localPath' || bindPath === 'destinationFolder') {
      el.addEventListener('blur', () => {
        const cleaned = cleanPathForDisplay(el.value);
        if (cleaned !== el.value) {
          el.value = cleaned;
          setPath(state.editing, bindPath, cleaned);
        }
      });
    }
  });

  root.querySelectorAll('[data-bind-list]').forEach((el) => {
    el.addEventListener('input', () => {
      const path = el.dataset.bindList;
      setPath(
        state.editing,
        path,
        el.value.split('\n').map((s) => s).filter((s) => s.length)
      );
    });
  });

  root.querySelectorAll('[data-toggle]').forEach((el) => {
    el.addEventListener('click', () => {
      const path = el.dataset.toggle;
      const current = getPath(state.editing, path);
      const next = path === 'preDownloadSafe' || path === 'waitWindow.enabled' ? !current : !(current !== false); // these are off unless set
      setPath(state.editing, path, next);
      const scheduleEnableMatch = path.match(/^schedules\.(\d+)\.enabled$/);
      if (scheduleEnableMatch && next) rearmSchedule(state.editing.schedules[Number(scheduleEnableMatch[1])]);
      renderEditor();
    });
  });

  root.querySelectorAll('[data-day-toggle]').forEach((el) => {
    el.addEventListener('click', () => {
      const [idxStr, dayStr] = el.dataset.dayToggle.split(':');
      const idx = Number(idxStr);
      const day = Number(dayStr);
      const sched = state.editing.schedules[idx];
      sched.days = Array.isArray(sched.days) ? sched.days : [];
      const pos = sched.days.indexOf(day);
      if (pos >= 0) sched.days.splice(pos, 1);
      else sched.days.push(day);
      rearmSchedule(sched);
      renderEditor();
    });
  });

  root.querySelectorAll('[data-day-preset]').forEach((el) => {
    el.addEventListener('click', () => {
      const [preset, idxStr] = el.dataset.dayPreset.split(':');
      const idx = Number(idxStr);
      const sched = state.editing.schedules[idx];
      if (preset === 'weekdays') sched.days = [1, 2, 3, 4, 5];
      else if (preset === 'weekend') sched.days = [0, 6];
      else if (preset === 'all') sched.days = [0, 1, 2, 3, 4, 5, 6];
      rearmSchedule(sched);
      renderEditor();
    });
  });

  root.querySelectorAll('.chip[data-insert]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const target = lastFocusedTemplateInput || root.querySelector('.template-field');
      if (!target) return;
      const insertText = chip.dataset.insert;
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? target.value.length;
      target.value = target.value.slice(0, start) + insertText + target.value.slice(end);
      target.dispatchEvent(new Event('input'));
      target.focus();
      target.selectionStart = target.selectionEnd = start + insertText.length;
    });
  });

  const addScheduleBtn = document.getElementById('btn-add-schedule');
  if (addScheduleBtn)
    addScheduleBtn.addEventListener('click', () => {
      state.editing.schedules = state.editing.schedules || [];
      const sched = {
        id: uid(),
        type: 'cron',
        cronMode: 'friendly',
        days: [1, 2, 3, 4, 5],
        times: ['09:00'],
        expr: '0 9 * * 1-5',
        enabled: true
      };
      rearmSchedule(sched);
      state.editing.schedules.push(sched);
      renderEditor();
    });

  root.querySelectorAll('[data-remove-schedule]').forEach((el) => {
    el.addEventListener('click', () => {
      state.editing.schedules.splice(Number(el.dataset.removeSchedule), 1);
      renderEditor();
    });
  });

  root.querySelectorAll('[data-preview-schedule]').forEach((el) => {
    el.addEventListener('click', async () => {
      const idx = Number(el.dataset.previewSchedule);
      const box = document.getElementById(`schedule-preview-${idx}`);
      if (box.style.display !== 'none') {
        box.style.display = 'none';
        return;
      }
      box.style.display = 'block';
      box.innerHTML = `<div class="hint">${L("Calcolo in corso…")}</div>`;
      const times = await window.api.schedules.preview(state.editing.schedules[idx], state.editing.exceptions || [], state.editing.holidays || null);
      box.innerHTML = times.length
        ? `<div class="hint">${L("Prossime occorrenze:")}</div><ul class="cron-help-examples">${times
            .map((t) => `<li>${escapeHtml(new Date(t).toLocaleDateString(nameLocale(), { weekday: 'short' }) + ' ' + fmtDate(t))}</li>`)
            .join('')}</ul>`
        : `<div class="hint">${L("Nessuna occorrenza futura trovata (controlla i campi della pianificazione).")}</div>`;
    });
  });

  root.querySelectorAll('[data-copy-schedule]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.copySchedule);
      const clone = shiftScheduleByHour(state.editing.schedules[idx]);
      rearmSchedule(clone);
      state.editing.schedules.splice(idx + 1, 0, clone);
      renderEditor();
    });
  });

  root.querySelectorAll('[data-add-time]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.addTime);
      const sched = state.editing.schedules[idx];
      const times = Array.isArray(sched.times) && sched.times.length ? sched.times : [sched.time || '09:00'];
      const [hh, mm] = String(times[times.length - 1] || '09:00').split(':').map((n) => parseInt(n, 10) || 0);
      times.push(`${String((hh + 1) % 24).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);
      sched.times = times;
      delete sched.time;
      rearmSchedule(sched);
      renderEditor();
    });
  });

  root.querySelectorAll('[data-remove-time]').forEach((el) => {
    el.addEventListener('click', () => {
      const [idxStr, tiStr] = el.dataset.removeTime.split(':');
      const sched = state.editing.schedules[Number(idxStr)];
      sched.times.splice(Number(tiStr), 1);
      rearmSchedule(sched);
      renderEditor();
    });
  });

  bindHolidaysCard();
  bindExceptionForm('ex');
  const addExceptionBtn = document.getElementById('btn-add-exception');
  if (addExceptionBtn)
    addExceptionBtn.addEventListener('click', () => {
      const r = readExceptionForm('ex');
      if (r.error) {
        alert(r.error);
        return;
      }
      state.editing.exceptions = [...(state.editing.exceptions || []), { id: uid(), ...r.exception }].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
      renderEditor();
    });
  const applyExceptionsBtn = document.getElementById('btn-apply-exceptions');
  if (applyExceptionsBtn) applyExceptionsBtn.addEventListener('click', openApplyExceptions);
  root.querySelectorAll('[data-remove-exception]').forEach((el) =>
    el.addEventListener('click', () => {
      state.editing.exceptions.splice(Number(el.dataset.removeException), 1);
      renderEditor();
    })
  );

  const addActionBtn = document.getElementById('btn-add-action');
  if (addActionBtn)
    addActionBtn.addEventListener('click', () => {
      state.editing.postActions = state.editing.postActions || [];
      state.editing.postActions.push({ id: uid(), type: 'run', command: '', args: [], enabled: true });
      renderEditor();
    });

  root.querySelectorAll('[data-remove-action]').forEach((el) => {
    el.addEventListener('click', () => {
      state.editing.postActions.splice(Number(el.dataset.removeAction), 1);
      renderEditor();
    });
  });

  const pickFolderBtn = document.getElementById('btn-pick-folder');
  if (pickFolderBtn)
    pickFolderBtn.addEventListener('click', async () => {
      const folder = await window.api.dialogs.pickFolder();
      if (folder) {
        state.editing.destinationFolder = folder;
        renderEditor();
      }
    });

  const pickPreDownloadFolderBtn = document.getElementById('btn-pick-predownload-folder');
  if (pickPreDownloadFolderBtn)
    pickPreDownloadFolderBtn.addEventListener('click', async () => {
      const folder = await window.api.dialogs.pickFolder();
      if (folder) {
        state.editing.preDownloadMoveTarget = folder;
        renderEditor();
      }
    });

  const pickLocalPathBtn = document.getElementById('btn-pick-local-path');
  if (pickLocalPathBtn)
    pickLocalPathBtn.addEventListener('click', async () => {
      const file = await window.api.dialogs.pickFile();
      if (file) {
        state.editing.localPath = file;
        renderEditor();
      }
    });

  root.querySelectorAll('[data-pick-action-file]').forEach((el) => {
    el.addEventListener('click', async () => {
      const file = await window.api.dialogs.pickFile();
      if (file) {
        state.editing.postActions[Number(el.dataset.pickActionFile)].command = file;
        renderEditor();
      }
    });
  });

  root.querySelectorAll('[data-pick-action-folder]').forEach((el) => {
    el.addEventListener('click', async () => {
      const folder = await window.api.dialogs.pickFolder();
      if (folder) {
        state.editing.postActions[Number(el.dataset.pickActionFolder)].targetFolder = folder;
        renderEditor();
      }
    });
  });

  const saveBtn = document.getElementById('btn-save-task');
  if (saveBtn)
    saveBtn.addEventListener('click', async () => {
      await window.api.tasks.save(state.editing);
      await refreshSidebar();
      await refreshQueue();
      flashButton(saveBtn, L('Salvato ✓'));
      if (state.editing.runOnSave) {
        await window.api.tasks.runNow(state.editing.id);
      }
    });

  const deleteBtn = document.getElementById('btn-delete-task');
  if (deleteBtn)
    deleteBtn.addEventListener('click', async () => {
      if (!confirm(L('Eliminare definitivamente il task "{name}"?', { name: state.editing.name }))) return;
      await window.api.tasks.delete(state.editing.id);
      state.editing = null;
      state.selectedId = null;
      state.mode = 'empty';
      await refreshSidebar();
      renderEditor();
    });

  const exportTaskBtn = document.getElementById('btn-export-task');
  if (exportTaskBtn)
    exportTaskBtn.addEventListener('click', async () => {
      const result = await window.api.tasks.exportOne(state.editing.id);
      if (result.canceled) return;
      flashButton(exportTaskBtn, result.ok ? 'Esportato ✓' : `✕ ${result.error}`);
    });

  const runBtn = document.getElementById('btn-run-now');
  if (runBtn) runBtn.addEventListener('click', () => runPartFromEditor(runBtn, {}));
  const runDownloadBtn = document.getElementById('btn-run-download');
  if (runDownloadBtn) runDownloadBtn.addEventListener('click', () => runPartFromEditor(runDownloadBtn, { mode: 'download' }));
  const runActionsBtn = document.getElementById('btn-run-actions');
  if (runActionsBtn) runActionsBtn.addEventListener('click', () => runPartFromEditor(runActionsBtn, { mode: 'actions' }));
  const previewCleanupBtn = document.getElementById('btn-preview-cleanup');
  const cleanupBox = document.getElementById('cleanup-preview');
  const describeCleanup = (p) => {
    const lines = [L('Cartella: {folder}', { folder: p.folder })];
    const names = (a) => a.slice(0, 15).join('\n  ') + (a.length > 15 ? '\n  …' : '');
    if (p.items.length) {
      const verb = p.action === 'move' ? L('Verranno spostati in {target}:', { target: p.target }) : p.how === 'trash' ? L('Andranno nel cestino del sistema:') : p.how === 'folder' ? L('Andranno nella cartella _cestino:') : L('Verranno eliminati per sempre:');
      lines.push(`${verb} (${p.items.length})\n  ${names(p.items)}`);
    }
    if (p.oldCopies.length) lines.push(`${L('Copie vecchie da eliminare:')} (${p.oldCopies.length})\n  ${names(p.oldCopies)}`);
    if (p.quota?.remove.length) lines.push(`${L('Limite di spazio ({limit} GB, ora {now} MB): eliminati per sempre i più vecchi:', { limit: p.quota.limitGB, now: p.quota.totalMB })} (${p.quota.remove.length})\n  ${names(p.quota.remove)}`);
    if (p.trashExpired.length) lines.push(`${L('Cartelle scadute nel _cestino da svuotare:')} (${p.trashExpired.length})`);
    if (lines.length === 1) lines.push(L('Niente da fare: la cartella è già a posto.'));
    return lines;
  };
  if (previewCleanupBtn)
    previewCleanupBtn.addEventListener('click', async () => {
      if (cleanupBox.style.display !== 'none') {
        cleanupBox.style.display = 'none';
        return;
      }
      await window.api.tasks.save(state.editing);
      const p = await window.api.tasks.previewCleanup(state.editing.id);
      cleanupBox.textContent = describeCleanup(p).join('\n');
      cleanupBox.style.display = '';
    });
  const cleanupNowBtn = document.getElementById('btn-run-cleanup');
  if (cleanupNowBtn)
    cleanupNowBtn.addEventListener('click', async () => {
      await window.api.tasks.save(state.editing);
      const p = await window.api.tasks.previewCleanup(state.editing.id);
      const lines = describeCleanup(p);
      cleanupBox.textContent = lines.join('\n');
      cleanupBox.style.display = '';
      if (!(p.items.length || p.oldCopies.length || p.quota?.remove.length || p.trashExpired.length)) return;
      if (!confirm(`${L('Eseguire questa pulizia adesso?')}\n\n${lines.join('\n')}`)) return;
      await runPartFromEditor(cleanupNowBtn, { mode: 'cleanup' });
    });
  const runOtherBtn = document.getElementById('btn-run-actions-other');
  if (runOtherBtn)
    runOtherBtn.addEventListener('click', async () => {
      const file = await window.api.dialogs.pickFile();
      if (file) runPartFromEditor(runOtherBtn, { mode: 'actions', filepath: file });
    });
  const runPendingBtn = document.getElementById('btn-run-pending');
  if (runPendingBtn)
    runPendingBtn.addEventListener('click', async () => {
      const result = await runPartFromEditor(runPendingBtn, { mode: 'actions' });
      if (result.status !== 'error') selectTask(state.editing.id);
    });
  paintActionsStatus(state.editing.id, document.getElementById('actions-file-status'));
  root.querySelectorAll('[data-preview-action]').forEach((el) => {
    el.addEventListener('click', async () => {
      const idx = Number(el.dataset.previewAction);
      const box = document.getElementById(`action-preview-${idx}`);
      if (box.style.display !== 'none') {
        box.style.display = 'none';
        return;
      }
      await window.api.tasks.save(state.editing);
      const r = await window.api.tasks.previewAction(state.editing.id, state.editing.postActions[idx]);
      box.textContent =
        (r.file ? L('File: {file}', { file: r.file }) : L('Nessun file trovato: vengono mostrati i segnaposto.')) + '\n' + (r.lines || []).join('\n');
      box.style.display = '';
    });
  });
  root.querySelectorAll('[data-run-action]').forEach((el) => {
    el.addEventListener('click', () => {
      const action = state.editing.postActions[Number(el.dataset.runAction)];
      if (action) runPartFromEditor(el, { mode: 'actions', actionIds: [action.id] });
    });
  });

  // "Run a past edition": for tasks whose URL depends on the scheduled time/date, offer the
  // latest scheduled occurrences, so an edition that was missed can be fetched by hand.
  if (runBtn && /{(time|date)/.test(`${state.editing.url || ''}${state.editing.localPath || ''}`)) {
    window.api.tasks.recentOccurrences(state.editing.id).then((list) => {
      if (!list.length || !document.body.contains(runBtn)) return;
      const sel = document.createElement('select');
      sel.id = 'run-edition';
      sel.title = L("Scarica una edizione precedente (usa la sua data e ora nel nome del file)");
      sel.innerHTML =
        `<option value="">${L("Esegui edizione…")}</option>` +
        list.map((o, i) => `<option value="${i}">${escapeHtml(fmtDate(o.iso))}${o.scheduleLabel ? ' · ' + escapeHtml(o.scheduleLabel) : ''}</option>`).join('');
      (document.getElementById('btn-run-actions') || document.getElementById('btn-run-download') || runBtn).after(sel);
      sel.addEventListener('change', async () => {
        const o = list[Number(sel.value)];
        sel.value = '';
        if (!o) return;
        await window.api.tasks.save(state.editing);
        runBtn.disabled = true;
        const result = await window.api.tasks.runNow(state.editing.id, { scheduledAt: o.iso, scheduleId: o.scheduleId });
        runBtn.disabled = false;
        await refreshSidebar();
        flashButton(runBtn, result.status === 'error' ? L('Errore ✕') : L('Fatto ✓'));
      });
    });
  }
}

// Runs a task (or only a part of it) and returns the result. When the actions find no file to
// work on, the user is asked to pick one and the run is repeated on it.
async function runTaskPart(id, opts = {}) {
  let res = await window.api.tasks.runNow(id, opts);
  if (res.status === 'error' && res.code === 'no-file') {
    const file = confirm(L('Nessun file trovato per questo task. Vuoi scegliere il file su cui eseguire le azioni?')) ? await window.api.dialogs.pickFile() : null;
    if (file) res = await window.api.tasks.runNow(id, { ...opts, filepath: file });
  }
  if (res.status === 'error' && res.code === 'no-actions') alert(res.error);
  return res;
}

// Shows whether "Actions only" has a file to work on (and which), for the editor and the cards.
async function paintActionsStatus(taskId, el) {
  if (!el) return;
  const info = await window.api.tasks.actionsStatus(taskId);
  if (!document.body.contains(el)) return;
  const sources = { pending: L('in attesa'), expected: L('file del task'), last: L('ultimo scaricato') };
  const name = info.ok ? info.filepath.split(/[\\/]/).pop() : '';
  el.textContent = info.ok ? `● ${L('file presente')}: ${name} (${sources[info.source] || ''})` : `○ ${L('nessun file: verrà chiesto')}`;
  el.title = info.ok ? info.filepath : '';
  el.style.color = info.ok ? 'var(--ok)' : 'var(--warn)';
}

async function runPartFromEditor(btn, opts) {
  await window.api.tasks.save(state.editing);
  document.querySelectorAll('#btn-run-now,#btn-run-download,#btn-run-actions,#btn-run-actions-other,#btn-run-cleanup,[data-run-action]').forEach((b) => (b.disabled = true));
  const result = await runTaskPart(state.editing.id, opts);
  document.querySelectorAll('#btn-run-now,#btn-run-download,#btn-run-actions,#btn-run-actions-other,#btn-run-cleanup,[data-run-action]').forEach((b) => (b.disabled = false));
  await refreshSidebar();
  if (btn && document.body.contains(btn)) flashButton(btn, result.status === 'error' ? L('Errore ✕') : L('Fatto ✓'));
  return result;
}

function flashButton(btn, text) {
  const original = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = original), 1600);
}

// ---------- console ----------
function appendLog(entry) {
  const body = document.getElementById('console-body');
  const line = document.createElement('div');
  line.className = `log-line ${entry.level || 'info'}`;
  const taskName = state.tasks.find((t) => t.id === entry.taskId)?.name || entry.taskId;
  line.innerHTML = `<span class="log-ts">${fmtTime(new Date(entry.ts), true)}</span><span class="log-msg">[${escapeHtml(taskName)}] ${escapeHtml(entry.message)}</span>`;
  body.appendChild(line);
  body.scrollTop = body.scrollHeight;
}

// ---------- clock ----------
function tickClock() {
  const now = new Date();
  document.getElementById('clock-time').textContent = fmtTime(now, true);
  document.getElementById('clock-date').textContent = now.toLocaleDateString(nameLocale(), { weekday: 'long', day: '2-digit', month: 'long' });
}

// ---------- queue / next-download countdown ----------
async function refreshQueue() {
  state.queue = await window.api.queue.list();
  renderQueueSidebar();
  renderNextWidget();
}

function renderQueueSidebar() {
  const list = document.getElementById('queue-list');
  if (!state.queue.length) {
    list.innerHTML = `<div class="queue-empty">${escapeHtml(tr('noUpcoming'))}</div>`;
    return;
  }
  list.innerHTML = state.queue
    .map(
      (item, idx) => `
      <div class="queue-item ${idx === 0 ? 'next' : ''}">
        <span class="queue-time">${fmtDate(item.time)}</span>
        <span class="queue-name">${escapeHtml(item.taskName)}</span>
      </div>`
    )
    .join('');
}

function formatCountdown(ms) {
  if (ms <= 0) return L('adesso');
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return L('tra {t}', { t: `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s` });
  if (m > 0) return L('tra {t}', { t: `${m}m ${String(s).padStart(2, '0')}s` });
  return L('tra {t}', { t: `${s}s` });
}

function renderNextWidget() {
  const nameEl = document.getElementById('next-widget-name');
  const countEl = document.getElementById('next-widget-countdown');
  const next = state.queue[0];
  if (!next) {
    nameEl.textContent = tr('noActiveSchedule');
    countEl.textContent = '—';
    return;
  }
  // Every download due at the same minute as the first one, not just the first.
  const minute = (iso) => Math.floor(new Date(iso).getTime() / 60_000);
  const together = state.queue.filter((q) => minute(q.time) === minute(next.time));
  const names = [...new Set(together.map((q) => q.taskName))];
  nameEl.textContent = `${names.join(' · ')} — ${fmtDate(next.time)}`;
  nameEl.title = names.length > 1 ? L('{n} download insieme: {names}', { n: names.length, names: names.join(', ') }) : '';
  const diff = new Date(next.time) - new Date();
  countEl.textContent = formatCountdown(diff);
  if (diff <= 0) refreshQueue();
}

function tickCountdown() {
  if (state.queue.length) renderNextWidget();
  document.querySelectorAll('.task-card-countdown[data-time]').forEach((el) => {
    el.textContent = formatCountdown(new Date(el.dataset.time) - new Date());
  });
}

// ---------- tasks overview page ----------
function describeSchedule(s) {
  if (s.type === 'once') return `${L('Una volta:')} ${fmtDate(s.datetime)}`;
  if (s.type === 'interval') {
    const units = { seconds: L('sec'), minutes: L('min'), hours: L('ore'), days: L('giorni') };
    const n = s.everyValue ?? s.everyMinutes ?? 60;
    const u = s.everyUnit ? units[s.everyUnit] : L('min');
    const isDays = s.everyUnit === 'days';
    let txt = n === 1 && isDays ? L('Ogni giorno') : n === 2 && isDays ? L('Giorni alterni') : L('Ogni {n} {u}', { n, u });
    if (s.startAt) txt += ` · ${L('da {d}', { d: fmtDate(s.startAt) })}`;
    if (s.untilAt) txt += ` · ${L('fino a {d}', { d: fmtDate(s.untilAt) })}`;
    return txt;
  }
  if (s.cronMode === 'advanced') return `Cron: ${s.expr || ''}`;
  const days = (Array.isArray(s.days) && s.days.length ? s.days : [0, 1, 2, 3, 4, 5, 6]).slice().sort((a, b) => a - b);
  const key = days.join(',');
  let dayTxt;
  if (days.length === 7) dayTxt = L('Ogni giorno');
  else if (key === '1,2,3,4,5') dayTxt = L('Lun-Ven');
  else if (key === '0,6') dayTxt = L('Sab-Dom');
  else if (days.length === 1) dayTxt = L('Ogni {day} (settimanale)', { day: DAY_DEFS.find((d) => d.v === days[0]).l });
  else dayTxt = DAY_DEFS.filter((d) => days.includes(d.v)).map((d) => d.l).join(' ');
  const times = (Array.isArray(s.times) && s.times.length ? s.times : [s.time || '09:00']).slice().sort();
  const shown = times.slice(0, 6).join(' · ');
  return `${dayTxt} · ${shown}${times.length > 6 ? ` +${times.length - 6}` : ''}`;
}

function dayLabel(date) {
  const today = new Date();
  const d0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const d1 = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diff = Math.round((d1 - d0) / 86_400_000);
  if (diff === 0) return L('Oggi');
  if (diff === 1) return L('Domani');
  return date.toLocaleDateString(nameLocale(), { weekday: 'long', day: '2-digit', month: 'long' });
}

async function renderTasksPage() {
  const root = document.getElementById('editor-root');
  const view = state.tasksView === 'steps' ? 'steps' : 'task';
  const range = state.stepsRange === '7d' ? '7d' : '24h';
  const active = state.tasks.filter((t) => t.enabled).length;
  const header = `
    <div class="editor-header">
      <div class="editor-title">
        <span class="editor-title-logo" style="display:inline-flex;align-items:center;justify-content:center;font-size:22px;line-height:1">📅</span>
        <h2 style="margin:0">${escapeHtml(tr('tasksPage'))}</h2>
        <span class="hint">${L('{n} task · {a} attivi', { n: state.tasks.length, a: active })}</span>
      </div>
      <div class="seg-control">
        <button class="seg-btn ${view === 'task' ? 'on' : ''}" data-tasks-view="task">${L("Task")}</button>
        <button class="seg-btn ${view === 'steps' ? 'on' : ''}" data-tasks-view="steps">${L("Tutti i passaggi")}</button>
      </div>
    </div>
    ${
      view === 'task'
        ? `<div class="page-actions">
            <button class="btn btn-primary" id="page-new-task">${L("+ Nuovo task")}</button>
            <button class="btn" id="page-import-task">${L("⤒ Importa task da file")}</button>
            <span class="page-view">${viewControls('sortPage', { search: 'page-search', sort: 'page-sort', filter: 'page-filter', reset: 'page-view-reset' })}</span>
          </div>`
        : `<div class="page-actions">
            <div class="seg-control">
              <button class="seg-btn ${range === '24h' ? 'on' : ''}" data-steps-range="24h">${L("Prossime 24 ore")}</button>
              <button class="seg-btn ${range === '7d' ? 'on' : ''}" data-steps-range="7d">${L("Prossimi 7 giorni")}</button>
            </div>
          </div>`
    }`;

  let body = '';
  if (view === 'steps') {
    const queue = await window.api.queue.list(2000);
    if (state.mode !== 'tasks') return;
    const limit = Date.now() + (range === '7d' ? 7 * 24 : 24) * 3_600_000;
    const items = queue.filter((q) => new Date(q.time).getTime() <= limit);
    let lastDay = '';
    const rows = items
      .map((q) => {
        const t = state.tasks.find((x) => x.id === q.taskId) || {};
        const when = new Date(q.time);
        const label = dayLabel(when);
        const heading = label !== lastDay ? `<div class="timeline-day">${escapeHtml(label)}</div>` : '';
        lastDay = label;
        return `${heading}
        <div class="timeline-row ${statusClass(t)}" data-open-task="${q.taskId}">
          <div class="timeline-time">${fmtTime(when, false)}</div>
          <div class="timeline-main">
            <div class="timeline-name">${categoryDot(t.category)}${taskIcon(t)} ${escapeHtml(q.taskName)}</div>
            <div class="timeline-sub">${escapeHtml(q.scheduleLabel || '')}${t.category ? ` · ${escapeHtml(t.category)}` : ''}</div>
          </div>
          ${statusBadge(t)}
          <div class="task-card-countdown timeline-count" data-time="${when.toISOString()}">${formatCountdown(when - new Date())}</div>
        </div>`;
      })
      .join('');
    body = items.length
      ? `<div class="hint" style="margin-bottom:10px">${range === '7d' ? L('{n} passaggi previsti nei prossimi 7 giorni', { n: items.length }) : L('{n} passaggi previsti nelle prossime 24 ore', { n: items.length })}</div><div class="timeline">${rows}</div>`
      : `<div class="hint">${L("Nessun passaggio previsto nel periodo.")}</div>`;
  } else {
    const sorted = sortTasks(state.tasks.filter(taskMatchesView), state.view.sortPage);
    const cards = sorted
      .map((t) => {
        const next = t.enabled && t.nextRun ? new Date(t.nextRun) : null;
        const history = (t.history || []).filter((h) => h.mode !== 'skipped');
        const ok = history.filter((h) => h.status === 'success').length;
        const ko = history.filter((h) => h.status === 'error').length;
        const last = history.find((h) => h.mode !== 'actions' && h.mode !== 'cleanup');
        const schedules = (t.schedules || []).filter((s) => s.enabled !== false);
        const source = t.sourceType === 'local' ? t.localPath : t.url;
        const running = !!state.activeDownloads[t.id];
        return `
      <div class="task-card ${statusClass(t)}" data-open-task="${t.id}" style="border-top:3px solid ${categoryColor(t.category)}">
        <div class="task-card-head">
          <div class="task-card-name">${taskIcon(t)} ${escapeHtml(t.name)}</div>
          ${t.category ? categoryPill(t.category) : ''}
        </div>
        <div class="task-card-next">
          <div class="task-card-time">${next ? fmtTime(next, false) : '--:--'}</div>
          <div class="task-card-nextinfo">
            <div>${next ? fmtDate(next) : escapeHtml(t.enabled ? L('Nessuna pianificazione') : L('Task disattivato'))}</div>
            ${next ? `<div class="task-card-countdown" data-time="${next.toISOString()}">${formatCountdown(next - new Date())}</div>` : ''}
          </div>
        </div>
        <div class="task-card-badges">
          ${running ? `<span class="badge badge-idle">${L("⏳ In corso")}</span>` : ''}
          ${t.enabled ? `<span class="badge badge-ok">${L("Attivo")}</span>` : `<span class="badge badge-off">${L("Disattivo")}</span>`}
          ${statusBadge({ ...t, enabled: true })}
          ${t.pendingActions ? `<span class="badge badge-idle">${L("⏸ Azioni in attesa")}</span>` : ''}
        </div>
        <div class="task-card-sched">
          ${schedules.length ? schedules.map((s) => `<div><b>${escapeHtml(s.label || L('Pianificazione'))}</b><span>${escapeHtml(describeSchedule(s))}</span></div>`).join('') : `<div><span>${L("Nessuna pianificazione attiva")}</span></div>`}
        </div>
        <div class="task-card-info">
          <div><span>${L("Ultimo download")}</span><b>${last ? fmtDate(last.finishedAt) : '—'}${last && last.bytes ? ` · ${formatBytes(last.bytes)}` : ''}</b></div>
          ${t.lastStatus === 'error' && t.lastError ? `<div class="task-card-error"><span>${L("Ultimo errore")}</span><b>${escapeHtml(t.lastError)}</b></div>` : ''}
          <div><span>${L('Esito (ultimi {n})', { n: history.length })}</span><b><span style="color:var(--ok)">${ok} ok</span> · <span style="color:${ko ? 'var(--err)' : 'var(--text-dim)'}">${ko} ${L('falliti')}</span></b></div>
          ${(t.postActions || []).some((a) => a.enabled !== false) ? `<div><span>${L("Azioni")}</span><b data-actions-status="${t.id}">…</b></div>` : ''}
          <div><span>${L("Sorgente")}</span><b title="${escapeHtml(source || '')}">${escapeHtml(source || '—')}</b></div>
          <div><span>${L("Destinazione")}</span><b title="${escapeHtml(t.destinationFolder || '')}">${escapeHtml(t.destinationFolder || L('Cartella predefinita'))}</b></div>
        </div>
        <div class="task-card-actions">
          <button class="btn btn-sm" data-run-task="${t.id}" ${running ? 'disabled' : ''}>${L("▶ Esegui ora")}</button>
          ${(t.postActions || []).some((a) => a.enabled !== false) ? `<button class="btn btn-sm" data-run-task-actions="${t.id}" ${running ? 'disabled' : ''} title="${escapeHtml(L("Esegue solo le azioni successive sul file già presente, senza scaricare"))}">${L("⚙ Solo azioni")}</button>` : ''}
          ${last && last.filepath ? `<button class="btn btn-sm" data-reveal-file="${escapeHtml(last.filepath)}" title="${escapeHtml(L("Mostra l'ultimo file scaricato"))}">${L("📂 File")}</button>` : ''}
          <button class="btn btn-sm" data-toggle-task="${t.id}">${t.enabled ? L('⏸ Disattiva') : L('▶ Attiva')}</button>
          <button class="btn btn-sm btn-primary" data-open-task-btn="${t.id}">${L("Modifica")}</button>
        </div>
      </div>`;
      })
      .join('');
    body = cards
      ? `<div class="task-grid">${cards}</div>`
      : `<div class="hint">${escapeHtml(state.tasks.length ? L('Nessun task corrisponde ai filtri.') : tr('noTasks'))}</div>`;
  }

  root.innerHTML = header + body;

  if (document.getElementById('page-search'))
    bindViewControls('sortPage', { search: 'page-search', sort: 'page-sort', filter: 'page-filter', reset: 'page-view-reset' }, async (refocus) => {
      renderSidebar();
      await renderTasksPage();
      if (refocus) {
        const el = document.getElementById('page-search');
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  root.querySelectorAll('[data-steps-range]').forEach((el) => {
    el.addEventListener('click', () => {
      state.stepsRange = el.dataset.stepsRange;
      renderTasksPage();
    });
  });
  const pageNew = document.getElementById('page-new-task');
  if (pageNew) pageNew.addEventListener('click', newTask);
  const pageImport = document.getElementById('page-import-task');
  if (pageImport) pageImport.addEventListener('click', () => document.getElementById('btn-import-task').click());
  root.querySelectorAll('[data-tasks-view]').forEach((el) => {
    el.addEventListener('click', () => {
      state.tasksView = el.dataset.tasksView;
      renderTasksPage();
    });
  });
  root.querySelectorAll('[data-open-task]').forEach((el) => {
    el.addEventListener('click', () => selectTask(el.dataset.openTask));
  });
  root.querySelectorAll('[data-open-task-btn],[data-run-task],[data-run-task-actions],[data-toggle-task],[data-reveal-file]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });
  root.querySelectorAll('[data-run-task]').forEach((el) => {
    el.addEventListener('click', async () => {
      el.disabled = true;
      await window.api.tasks.runNow(el.dataset.runTask);
      await refreshSidebar();
    });
  });
  root.querySelectorAll('[data-actions-status]').forEach((el) => paintActionsStatus(el.dataset.actionsStatus, el));
  root.querySelectorAll('[data-run-task-actions]').forEach((el) => {
    el.addEventListener('click', async () => {
      el.disabled = true;
      await runTaskPart(el.dataset.runTaskActions, { mode: 'actions' });
      await refreshSidebar();
    });
  });
  root.querySelectorAll('[data-toggle-task]').forEach((el) => {
    el.addEventListener('click', async () => {
      const task = await window.api.tasks.get(el.dataset.toggleTask);
      task.enabled = !task.enabled;
      await window.api.tasks.save(task);
      await refreshSidebar();
      await refreshQueue();
    });
  });
  root.querySelectorAll('[data-open-task-btn]').forEach((el) => {
    el.addEventListener('click', () => selectTask(el.dataset.openTaskBtn));
  });
}

// ---------- active downloads (in corso) ----------
function renderActiveWidget() {
  const widget = document.getElementById('active-widget');
  const body = document.getElementById('active-widget-body');
  const entries = Object.entries(state.activeDownloads);
  if (!entries.length) {
    widget.style.display = 'none';
    return;
  }
  widget.style.display = 'flex';
  body.innerHTML = entries
    .map(
      ([, d]) => `
      <div class="active-download-row">
        <div class="active-download-name"><span>${escapeHtml(d.name)}</span><span>${d.total ? d.pct + '%' : '…'}</span></div>
        <div class="progress-bar"><div class="progress-bar-fill" style="width:${d.total ? d.pct : 8}%"></div></div>
      </div>`
    )
    .join('');
}

// ---------- cron quick-reference modal ----------
function renderCronHelpBox() {
  const lang = state.settings?.language || 'it';
  const c = CRON_HELP_CONTENT[lang] || CRON_HELP_CONTENT.it;
  return `
    <button type="button" class="modal-close" data-close-cron-help title="${escapeHtml(L("Chiudi"))}">✕</button>
    <h3>${escapeHtml(c.title)}</h3>
    <p>${escapeHtml(c.intro)}</p>
    <table class="cron-help-table">
      ${c.fields.map((f) => `<tr><td>${escapeHtml(f.f)}</td><td>${escapeHtml(f.d)}</td></tr>`).join('')}
    </table>
    <table class="cron-help-table">
      ${c.tokens.map((t) => `<tr><td>${escapeHtml(t.t)}</td><td>${escapeHtml(t.d)}</td></tr>`).join('')}
    </table>
    <h4>${escapeHtml(c.examplesLabel)}</h4>
    <ul class="cron-help-examples">
      ${c.examples.map((ex) => `<li><code>${escapeHtml(ex.expr)}</code>${escapeHtml(ex.d)}</li>`).join('')}
    </ul>
    <div class="hint">${escapeHtml(c.tip)}</div>
  `;
}

function openCronHelp() {
  document.getElementById('cron-help-box').innerHTML = renderCronHelpBox();
  document.getElementById('cron-help-overlay').classList.add('open');
}

function closeCronHelp() {
  document.getElementById('cron-help-overlay').classList.remove('open');
}

// ---------- top-level wiring ----------
function initGlobalUI() {
  document.getElementById('btn-new-task').addEventListener('click', newTask);
  document.getElementById('btn-import-task').addEventListener('click', async () => {
    const result = await window.api.tasks.importOne();
    if (result.canceled) return;
    if (!result.ok) {
      alert(L('Import fallito: {error}', { error: result.error }));
      return;
    }
    await refreshSidebar();
    selectTask(result.task.id);
    if (result.count > 1) alert(L('Importati {n} task.', { n: result.count }));
  });

  // Delegated on document (not editor-root, which gets replaced on every render)
  // so the "?" button works no matter which screen/schedule row it's clicked from.
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-cron-help]')) {
      openCronHelp();
    } else if (e.target.id === 'cron-help-overlay' || e.target.closest('.modal-close')) {
      closeCronHelp();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeCronHelp();
      closeModal();
    }
  });
  // the generic window (What's new, delete a category, exceptions for several tasks)
  document.addEventListener('click', (e) => {
    if (e.target.id === 'app-modal-overlay' || e.target.closest('[data-close-app-modal]')) closeModal();
  });
  document.getElementById('btn-dashboard').addEventListener('click', () => {
    state.mode = 'dashboard';
    state.selectedId = null;
    renderSidebar();
    renderEditor();
  });
  // "Mostra file": delegated because the editor and the Palinsesto re-render often.
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-reveal-file]');
    if (!btn) return;
    e.stopPropagation();
    const result = await window.api.files.reveal(btn.dataset.revealFile);
    const out = btn.parentElement.parentElement.querySelector('.reveal-result');
    const msg = result.ok ? (result.kind === 'folder' ? L('File non più presente: aperta la cartella.') : '') : result.error;
    if (out) out.textContent = msg;
    else if (!result.ok) alert(result.error);
  });
  // Show/hide password fields (delegated: the editor re-renders often).
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-toggle-password]');
    if (!btn) return;
    const input = btn.parentElement.querySelector('input');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? '🙈' : '👁';
  });
  document.getElementById('btn-tasks').addEventListener('click', async () => {
    state.mode = 'tasks';
    state.selectedId = null;
    await loadTasks();
    renderSidebar();
    renderEditor();
  });
  document.getElementById('btn-settings').addEventListener('click', async () => {
    state.mode = 'settings';
    state.settings = await window.api.settings.get();
    renderSidebar();
    renderEditor();
  });
  document.getElementById('btn-about').addEventListener('click', () => {
    state.mode = 'about';
    state.selectedId = null;
    renderSidebar();
    renderEditor();
  });
  document.getElementById('btn-clear-console').addEventListener('click', () => {
    document.getElementById('console-body').innerHTML = '';
  });
  document.getElementById('btn-toggle-console').addEventListener('click', (e) => {
    const el = document.getElementById('console');
    el.classList.toggle('collapsed');
    e.target.textContent = el.classList.contains('collapsed') ? '▸' : '▾';
  });

  const consoleEl = document.getElementById('console');
  const resizeHandle = document.getElementById('console-resize-handle');
  resizeHandle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = consoleEl.getBoundingClientRect().height;
    const onMove = (moveEvent) => {
      const delta = startY - moveEvent.clientY;
      const newHeight = Math.min(Math.max(startHeight + delta, 40), Math.round(window.innerHeight * 0.75));
      consoleEl.style.height = `${newHeight}px`;
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  window.api.on.log(appendLog);
  window.api.on.taskStarted(({ taskId }) => {
    const task = state.tasks.find((t) => t.id === taskId);
    state.activeDownloads[taskId] = { name: task?.name || taskId, pct: 0, received: 0, total: 0 };
    renderActiveWidget();
    refreshSidebar();
  });
  window.api.on.progress(({ taskId, pct, received, total }) => {
    if (!state.activeDownloads[taskId]) return;
    Object.assign(state.activeDownloads[taskId], { pct, received, total });
    renderActiveWidget();
  });
  window.api.on.settingsChanged((next) => {
    state.settings = next;
    if (state.mode === 'settings') renderSettings();
  });
  window.api.on.updateAvailable((info) => showUpdateBanner(info));
  window.api.on.updateProgress(onUpdateProgress);
  window.api.on.holidayBanner(paintHolidayBanner);
  window.api.holidays.banner().then(paintHolidayBanner);
  // buttons in the bar and in Settings share the same actions
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-upd]');
    if (btn) handleUpdateAction(btn.dataset.upd);
  });
  window.api.on.taskFinished(({ taskId }) => {
    delete state.activeDownloads[taskId];
    renderActiveWidget();
    refreshSidebar();
    refreshQueue();
  });
}

function applyTheme(mode) {
  const isLight = mode === 'light';
  document.documentElement.dataset.theme = isLight ? 'light' : 'dark';
  const logo = document.getElementById('brand-logo-img');
  if (logo) logo.src = isLight ? '../assets/logo-black.png' : '../assets/logo-white.png';
}

function applyStaticTranslations() {
  document.getElementById('btn-new-task').textContent = tr('newTask');
  document.getElementById('btn-dashboard-label').textContent = tr('dashboard');
  document.getElementById('btn-tasks-label').textContent = tr('tasksPage');
  document.getElementById('queue-panel-title').textContent = tr('upcomingQueue');
  document.getElementById('task-list-header').textContent = tr('task');
  document.getElementById('btn-settings').textContent = tr('settings');
  document.getElementById('btn-about').textContent = tr('aboutHelp');
  document.getElementById('console-title').textContent = tr('console');
  document.getElementById('btn-clear-console').textContent = tr('clear');
  document.getElementById('next-widget-label').textContent = tr('nextDownload');
  document.getElementById('active-widget-label').textContent = tr('downloadInProgress');
  document.getElementById('btn-new-task').title = L('Nuovo task');
  document.getElementById('btn-import-task').title = L('Importa task da file');
  document.getElementById('console-resize-handle').title = L('Trascina per ridimensionare');
}

(async function init() {
  initGlobalUI();
  state.settings = await window.api.settings.get();
  loadView();
  applyTheme(state.settings.themeMode);
  applyStaticTranslations();
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(tickCountdown, 1000);
  await refreshSidebar();
  await refreshQueue();
  renderEditor();
  setInterval(refreshSidebar, 30000); // keep "prossimo run" / badges fresh
  setInterval(refreshQueue, 30000);
  initUpdates();
})();
