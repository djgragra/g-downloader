// Red-calendar days ("date rosse"): public holidays on which a news agency sends its Sunday timetable.
// Electron-free and pure, so it can be tested.
//  - A calendar per country (Italy, Spain) computed from fixed dates and Easter, plus the user's own days
//    (one-off or every year) and the built-in days the user does not want.
//  - Each task chooses what it does on those days (`task.holidays`): nothing / follow another weekday (Sunday) / skip.
//    The result is a list of calendar exceptions (src/exceptions.js) built on the fly and NEVER saved with the task:
//    the exceptions the user wrote by hand always win on the same day.
//  - A notice is due some days before each holiday, once per channel (src/holiday-alerts.js sends it).
import { dayKey, parseDay } from './exceptions.js';

export const COUNTRIES = ['auto', 'IT', 'ES', 'none'];
export const MAX_CUSTOM_DAYS = 100;
export const MAX_REMOVED = 100;
export const HOLIDAY_MODES = ['off', 'treat', 'skip'];

// Easter Sunday of a year (Gregorian computus), as a local Date at midnight.
export function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

// [id, names [it, en, es]]; id is 'MM-DD' for a fixed day or 'easter±N' for a day that follows Easter.
const CALENDARS = {
  IT: [
    ['01-01', ['Capodanno', "New Year's Day", 'Año Nuevo']],
    ['01-06', ['Epifania', 'Epiphany', 'Epifanía']],
    ['easter+0', ['Pasqua', 'Easter Sunday', 'Domingo de Pascua']],
    ['easter+1', ["Lunedì dell'Angelo (Pasquetta)", 'Easter Monday', 'Lunes de Pascua']],
    ['04-25', ['Festa della Liberazione', 'Liberation Day', 'Día de la Liberación']],
    ['05-01', ['Festa dei lavoratori', 'Labour Day', 'Día del Trabajo']],
    ['06-02', ['Festa della Repubblica', 'Republic Day', 'Fiesta de la República']],
    ['08-15', ['Ferragosto', 'Assumption of Mary (Ferragosto)', 'Asunción (Ferragosto)']],
    ['11-01', ['Ognissanti', "All Saints' Day", 'Todos los Santos']],
    ['12-08', ['Immacolata Concezione', 'Immaculate Conception', 'Inmaculada Concepción']],
    ['12-25', ['Natale', 'Christmas Day', 'Navidad']],
    ['12-26', ['Santo Stefano', "St Stephen's Day", 'San Esteban']]
  ],
  ES: [
    ['01-01', ['Capodanno', "New Year's Day", 'Año Nuevo']],
    ['01-06', ['Epifania', 'Epiphany', 'Epifanía']],
    ['easter-2', ['Venerdì Santo', 'Good Friday', 'Viernes Santo']],
    ['05-01', ['Festa dei lavoratori', 'Labour Day', 'Día del Trabajo']],
    ['08-15', ['Assunzione', 'Assumption of Mary', 'Asunción de la Virgen']],
    ['10-12', ['Festa nazionale di Spagna', 'National Day of Spain', 'Fiesta Nacional de España']],
    ['11-01', ['Ognissanti', "All Saints' Day", 'Todos los Santos']],
    ['12-06', ['Giorno della Costituzione', 'Constitution Day', 'Día de la Constitución']],
    ['12-08', ['Immacolata Concezione', 'Immaculate Conception', 'Inmaculada Concepción']],
    ['12-25', ['Natale', 'Christmas Day', 'Navidad']]
  ]
};

const LANG_INDEX = { it: 0, en: 1, es: 2 };
const nameIn = (names, language) => names[LANG_INDEX[language] ?? 1];

// 'auto' follows the language of the app: Italian -> Italy, Spanish -> Spain, English -> no built-in calendar.
export function resolveCountry(country, language = 'it') {
  if (country === 'IT' || country === 'ES' || country === 'none') return country;
  return language === 'es' ? 'ES' : language === 'en' ? 'none' : 'IT';
}

// The built-in days of a calendar for one year: [{ id, date: 'YYYY-MM-DD', names: [it, en, es] }]
export function builtInDays(country, year) {
  const easter = easterSunday(year);
  const out = [];
  for (const [id, names] of CALENDARS[country] || []) {
    let date;
    const m = /^easter([+-]\d+)$/.exec(id);
    if (m) date = new Date(easter.getFullYear(), easter.getMonth(), easter.getDate() + Number(m[1]));
    else {
      const [mm, dd] = id.split('-').map(Number);
      date = new Date(year, mm - 1, dd);
    }
    out.push({ id, date: dayKey(date), names });
  }
  return out;
}

// What the settings say, checked (src/settings.js calls this). Anything unknown is dropped.
export function defaultHolidaySettings() {
  return { country: 'auto', removed: [], custom: [], notice: { enabled: true, daysBefore: 7, dayBefore: true } };
}

const CUSTOM_RE = /^(\d{4}-)?\d{2}-\d{2}$/;
export function sanitizeHolidaySettings(raw, base = defaultHolidaySettings()) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const b = base && typeof base === 'object' ? base : defaultHolidaySettings();
  const out = { country: COUNTRIES.includes(r.country) ? r.country : COUNTRIES.includes(b.country) ? b.country : 'auto', removed: [], custom: [], notice: {} };
  const removed = Array.isArray(r.removed) ? r.removed : Array.isArray(b.removed) ? b.removed : [];
  for (const id of removed) {
    const s = String(id ?? '').trim();
    if (/^(\d{2}-\d{2}|easter[+-]\d+)$/.test(s) && !out.removed.includes(s)) out.removed.push(s);
  }
  out.removed = out.removed.slice(0, MAX_REMOVED);
  const custom = Array.isArray(r.custom) ? r.custom : Array.isArray(b.custom) ? b.custom : [];
  for (const c of custom) {
    if (!c || typeof c !== 'object') continue;
    const date = String(c.date ?? '').trim();
    if (!CUSTOM_RE.test(date)) continue;
    const full = date.length === 5 ? `2024-${date}` : date; // a yearly day is checked on a leap year, so 02-29 is allowed
    if (!parseDay(full)) continue;
    const name = typeof c.name === 'string' ? c.name.trim().slice(0, 80) : '';
    const id = typeof c.id === 'string' && c.id ? c.id.slice(0, 40) : `c-${Math.random().toString(36).slice(2, 10)}`;
    if (!out.custom.some((x) => x.date === date && x.name === name)) out.custom.push({ id, date, name });
  }
  out.custom = out.custom.slice(0, MAX_CUSTOM_DAYS);
  const n = r.notice && typeof r.notice === 'object' ? r.notice : {};
  const bn = b.notice && typeof b.notice === 'object' ? b.notice : defaultHolidaySettings().notice;
  const days = Number(n.daysBefore);
  out.notice = {
    enabled: typeof n.enabled === 'boolean' ? n.enabled : bn.enabled !== false,
    daysBefore: Number.isFinite(days) ? Math.min(60, Math.max(1, Math.round(days))) : bn.daysBefore ?? 7,
    dayBefore: typeof n.dayBefore === 'boolean' ? n.dayBefore : bn.dayBefore !== false
  };
  return out;
}

// The red days of a range of years, sorted: [{ id, date, name, custom }]. `settings` = settings.holidays, `language` = app language.
export function holidayDays(settings, language, fromYear, toYear) {
  const cfg = sanitizeHolidaySettings(settings);
  const country = resolveCountry(cfg.country, language);
  const out = [];
  for (let y = fromYear; y <= toYear; y++) {
    for (const d of builtInDays(country, y)) if (!cfg.removed.includes(d.id)) out.push({ id: d.id, date: d.date, name: nameIn(d.names, language), custom: false });
    for (const c of cfg.custom) {
      const date = c.date.length === 5 ? `${y}-${c.date}` : c.date;
      if (!date.startsWith(`${y}-`) || !parseDay(date)) continue; // 02-29 only in leap years
      out.push({ id: c.id, date, name: c.name, custom: true });
    }
  }
  // one line per date: the built-in name stays, a custom name is added to it
  const byDate = new Map();
  for (const d of out) {
    const have = byDate.get(d.date);
    if (!have) byDate.set(d.date, { ...d });
    else if (d.name && !have.name.includes(d.name)) have.name = have.name ? `${have.name} / ${d.name}` : d.name;
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// Every built-in day of the calendar for a year, also the ones the user left out: [{ id, date, name, removed }]
export function catalogDays(settings, language, year) {
  const cfg = sanitizeHolidaySettings(settings);
  return builtInDays(resolveCountry(cfg.country, language), year)
    .map((d) => ({ id: d.id, date: d.date, name: nameIn(d.names, language), removed: cfg.removed.includes(d.id) }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

// What a task does on red days, checked.
export function normalizeTaskHolidays(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const mode = HOLIDAY_MODES.includes(r.mode) ? r.mode : 'off';
  const treatAs = Number(r.treatAs);
  return { mode, treatAs: Number.isInteger(treatAs) && treatAs >= 0 && treatAs <= 6 ? treatAs : 0 };
}

// ---- the exceptions a task gets from the red calendar ----
// The settings of the red calendar are set once by the main process (and again whenever they change).
let ctx = { holidays: defaultHolidaySettings(), language: 'it' };
const cache = new Map();
export function setHolidayContext({ holidays, language }) {
  ctx = { holidays: sanitizeHolidaySettings(holidays), language: language || 'it' };
  cache.clear();
}
export const getHolidayContext = () => ctx;

// Calendar exceptions for a rule over the years around "now" (cached: the scheduler asks every few seconds).
export function holidayExceptionsFor(rule, now = new Date()) {
  const r = normalizeTaskHolidays(rule);
  if (r.mode === 'off') return [];
  const y = now.getFullYear();
  const key = `${r.mode}:${r.treatAs}:${y}`;
  let list = cache.get(key);
  if (!list) {
    list = holidayDays(ctx.holidays, ctx.language, y - 1, y + 2).map((d) => ({
      id: `hol-${d.date}`,
      from: d.date,
      to: d.date,
      mode: r.mode,
      ...(r.mode === 'treat' ? { treatAs: r.treatAs } : {}),
      note: d.name,
      auto: true
    }));
    if (cache.size > 40) cache.clear();
    cache.set(key, list);
  }
  return list;
}

// manual exceptions + those from the red calendar; a day the user wrote by hand is never overruled by the calendar
export function mergeExceptions(manual, rule, now = new Date()) {
  const own = Array.isArray(manual) ? manual : [];
  const auto = holidayExceptionsFor(rule, now);
  if (!auto.length) return own;
  const free = auto.filter((a) => !own.some((m) => a.from <= m.to && a.to >= m.from));
  return free.length ? [...own, ...free] : own;
}

// what the scheduler, the previews and the sidebar use instead of `task.exceptions`
export const taskExceptions = (task, now = new Date()) => mergeExceptions(task?.exceptions, task?.holidays, now);

// ---- notices ----
// Red days from today to today + daysBefore (a 'last' reminder on the day before is part of the same day).
export function upcomingHolidays(settings, language, now = new Date(), horizonDays = 60) {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + horizonDays);
  return holidayDays(settings, language, from.getFullYear(), to.getFullYear())
    .map((d) => {
      const date = parseDay(d.date);
      return { ...d, daysLeft: Math.round((date - from) / 86_400_000), weekday: date.getDay() };
    })
    .filter((d) => d.daysLeft >= 0 && d.daysLeft <= horizonDays);
}

// Which notices are due now: [{ key, holiday, stages: ['first'] | ['first','last'] | ['last'] }]. `isDone(key)` says if a stage was told.
// A holiday that falls on a Sunday has nothing to announce, unless a task skips holidays (`anySkip`).
export function dueNotices({ settings, language, now = new Date(), anySkip = false, isDone = () => false }) {
  const cfg = sanitizeHolidaySettings(settings);
  if (!cfg.notice.enabled) return [];
  const out = [];
  for (const h of upcomingHolidays(cfg, language, now, cfg.notice.daysBefore)) {
    if (h.weekday === 0 && !anySkip) continue;
    const stages = [];
    if (h.daysLeft <= cfg.notice.daysBefore && !isDone(`${h.date}:first`)) stages.push('first');
    if (cfg.notice.dayBefore && h.daysLeft <= 1 && h.daysLeft >= 0 && !isDone(`${h.date}:last`) && h.daysLeft < cfg.notice.daysBefore) stages.push('last');
    if (stages.length) out.push({ key: h.date, holiday: h, stages });
  }
  return out;
}

// The tasks a red day concerns: those with a rule (or a manual exception on that day) and those with a download that day and no rule.
// `occursOn(task, date)` tells whether the task has at least one run that day by its real weekday.
export function tasksForHoliday(tasks, holiday, occursOn) {
  const date = parseDay(holiday.date);
  const ruled = [];
  const ask = [];
  for (const t of tasks) {
    if (!t.enabled) continue;
    const manual = (t.exceptions || []).find((ex) => holiday.date >= ex.from && holiday.date <= ex.to);
    const rule = normalizeTaskHolidays(t.holidays);
    if (manual) ruled.push({ task: t, what: manual.mode === 'skip' ? 'skip' : 'treat', treatAs: manual.treatAs, manual: true });
    else if (rule.mode !== 'off') ruled.push({ task: t, what: rule.mode, treatAs: rule.treatAs, manual: false });
    else if (occursOn(t, date)) ask.push({ task: t });
  }
  return { ruled, ask };
}

const byCategory = (items) => {
  const m = new Map();
  for (const { task } of items) {
    const c = (task.category || '').trim();
    if (!m.has(c)) m.set(c, []);
    m.get(c).push(task.name);
  }
  return m;
};

// "Category: a, b, c" lines, at most `max` names in all
function listLines(items, t, max = 40) {
  let left = max;
  const lines = [];
  for (const [cat, names] of byCategory(items)) {
    const shown = names.slice(0, Math.max(0, left));
    left -= shown.length;
    if (!shown.length) break;
    lines.push(`- ${cat ? cat + ': ' : ''}${shown.join(', ')}`);
  }
  const total = items.length;
  if (total > max) lines.push(t('… e altri {n}', { n: total - max }));
  return lines;
}

// The text of the notice (subject + body), in the app's language through `t`.
export function holidayNoticeText(t, holiday, groups, { locale, weekdayName }) {
  const date = parseDay(holiday.date);
  const when = date.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const intro =
    holiday.daysLeft === 0
      ? t('Oggi è una data rossa: {name} ({when}).', { name: holiday.name || t('giorno festivo'), when })
      : holiday.daysLeft === 1
        ? t('Domani è una data rossa: {name} ({when}).', { name: holiday.name || t('giorno festivo'), when })
        : t('Tra {n} giorni è una data rossa: {name} ({when}).', { n: holiday.daysLeft, name: holiday.name || t('giorno festivo'), when });
  const parts = [intro];
  const skip = groups.ruled.filter((x) => x.what === 'skip');
  const treat = groups.ruled.filter((x) => x.what === 'treat');
  if (treat.length) {
    const days = [...new Set(treat.map((x) => x.treatAs))];
    parts.push('', t('Seguono gli orari di {weekday} (già impostato):', { weekday: days.map((d) => weekdayName(d)).join(' / ') }), ...listLines(treat, t));
  }
  if (skip.length) parts.push('', t('Non scaricano quel giorno (già impostato):'), ...listLines(skip, t));
  if (groups.ask.length) parts.push('', t('Hanno un download quel giorno e nessuna regola per le date rosse: chiedi alle agenzie cosa faranno.'), ...listLines(groups.ask, t));
  if (!groups.ruled.length && !groups.ask.length) parts.push('', t('Nessun task attivo ha un download previsto quel giorno.'));
  parts.push('', t('Per cambiare qualcosa: apri il task → "Date rosse" oppure "Eccezioni di calendario".'));
  return { subject: t('Data rossa: {name} ({date})', { name: holiday.name || t('giorno festivo'), date: holiday.date }), body: parts.join('\n') };
}
