import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { easterSunday, holidayDays, catalogDays, defaultHolidaySettings, sanitizeHolidaySettings, resolveCountry, normalizeTaskHolidays, setHolidayContext, taskExceptions, mergeExceptions, dueNotices, tasksForHoliday, holidayNoticeText, upcomingHolidays } from '../src/holidays.js';
import { createHolidayAlerts } from '../src/holiday-alerts.js';
import { createAlertState } from '../src/alert-state.js';
import { normalizeExceptions, ruleForDay } from '../src/exceptions.js';
import { checkSchedule, skippedByException, nextRunForTask } from '../src/scheduling.js';
import { sanitizeSettings, defaults } from '../src/settings.js';
import { fmt } from '../src/notify.js';

const at = (d, hh = 0, mm = 0) => new Date(`${d}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00`);
const dates = (list) => list.map((d) => d.date);

test('Easter is computed for any year', () => {
  assert.equal(easterSunday(2025).toDateString(), 'Sun Apr 20 2025');
  assert.equal(easterSunday(2026).toDateString(), 'Sun Apr 05 2026');
  assert.equal(easterSunday(2027).toDateString(), 'Sun Mar 28 2027');
  assert.equal(easterSunday(2038).toDateString(), 'Sun Apr 25 2038');
});

test('Italian calendar: fixed days and Easter Monday', () => {
  const list = holidayDays(defaultHolidaySettings(), 'it', 2026, 2026);
  assert.deepEqual(dates(list), ['2026-01-01', '2026-01-06', '2026-04-05', '2026-04-06', '2026-04-25', '2026-05-01', '2026-06-02', '2026-08-15', '2026-11-01', '2026-12-08', '2026-12-25', '2026-12-26']);
  assert.equal(list.find((d) => d.date === '2026-12-08').name, 'Immacolata Concezione');
  assert.equal(holidayDays(defaultHolidaySettings(), 'en', 2026, 2026).length, 0); // English: no built-in calendar unless chosen
  assert.equal(holidayDays({ country: 'IT' }, 'en', 2026, 2026)[9].name, 'Immaculate Conception');
  assert.equal(holidayDays({ country: 'IT' }, 'es', 2026, 2026)[9].name, 'Inmaculada Concepción');
});

test('Spanish calendar has Good Friday and its own days', () => {
  const list = holidayDays({ country: 'ES' }, 'es', 2026, 2026);
  assert.ok(dates(list).includes('2026-04-03')); // Good Friday 2026
  assert.ok(dates(list).includes('2026-10-12') && dates(list).includes('2026-12-06'));
  assert.ok(!dates(list).includes('2026-04-06'));
});

test('"auto" follows the language', () => {
  assert.equal(resolveCountry('auto', 'it'), 'IT');
  assert.equal(resolveCountry('auto', 'es'), 'ES');
  assert.equal(resolveCountry('auto', 'en'), 'none');
  assert.equal(resolveCountry('IT', 'en'), 'IT');
});

test('settings: days can be left out, own days added (one-off or yearly), rubbish is dropped', () => {
  const cfg = sanitizeHolidaySettings({
    country: 'IT',
    removed: ['12-08', 'easter+1', 'nonsense', '12-08'],
    custom: [{ date: '12-07', name: "Sant'Ambrogio" }, { date: '2026-03-10', name: 'Studio chiuso' }, { date: '02-30' }, { date: 'x' }, null],
    notice: { daysBefore: 500, enabled: false }
  });
  assert.deepEqual(cfg.removed, ['12-08', 'easter+1']);
  assert.equal(cfg.custom.length, 2);
  assert.equal(cfg.notice.daysBefore, 60);
  assert.equal(cfg.notice.enabled, false);
  assert.equal(cfg.notice.dayBefore, true);
  const list = holidayDays(cfg, 'it', 2026, 2027);
  assert.ok(!dates(list).includes('2026-12-08') && !dates(list).includes('2026-04-06'));
  assert.ok(dates(list).includes('2026-12-07') && dates(list).includes('2027-12-07')); // yearly
  assert.ok(dates(list).includes('2026-03-10') && !dates(list).includes('2027-03-10')); // one-off
  const cat = catalogDays(cfg, 'it', 2026);
  assert.equal(cat.find((d) => d.id === '12-08').removed, true);
  assert.equal(cat.find((d) => d.id === '12-25').removed, false);
  // a yearly 29 February only exists in leap years
  const leap = sanitizeHolidaySettings({ country: 'none', custom: [{ date: '02-29', name: 'x' }] });
  assert.deepEqual(dates(holidayDays(leap, 'it', 2027, 2028)), ['2028-02-29']);
});

test('settings go through sanitizeSettings and keep their defaults', () => {
  assert.equal(defaults().holidays.country, 'auto');
  const s = sanitizeSettings({ holidays: { country: 'ES', custom: [{ date: '05-15', name: 'San Isidro' }] } });
  assert.equal(s.holidays.country, 'ES');
  assert.equal(s.holidays.custom[0].name, 'San Isidro');
  assert.equal(s.holidays.notice.daysBefore, 7);
  const kept = sanitizeSettings({ language: 'en' }, s);
  assert.equal(kept.holidays.country, 'ES'); // a patch without `holidays` leaves it alone
  assert.equal(sanitizeSettings({ holidays: 'x' }).holidays.country, 'auto');
});

test('task rule is checked', () => {
  assert.deepEqual(normalizeTaskHolidays(undefined), { mode: 'off', treatAs: 0 });
  assert.deepEqual(normalizeTaskHolidays({ mode: 'treat', treatAs: 6 }), { mode: 'treat', treatAs: 6 });
  assert.deepEqual(normalizeTaskHolidays({ mode: 'treat', treatAs: 9 }), { mode: 'treat', treatAs: 0 });
  assert.deepEqual(normalizeTaskHolidays({ mode: 'boh' }), { mode: 'off', treatAs: 0 });
});

const WD = { id: 'wd', type: 'cron', cronMode: 'friendly', days: [1, 2, 3, 4, 5], times: ['07:00'], lastFired: at('2026-12-07', 7).toISOString() };
const WE = { id: 'we', type: 'cron', cronMode: 'friendly', days: [0, 6], times: ['08:30'], lastFired: at('2026-12-06', 8, 30).toISOString() };

test('Tuesday 8 December 2026: a task that follows Sunday runs the weekend schedule and not the weekday one', () => {
  setHolidayContext({ holidays: { country: 'IT' }, language: 'it' });
  const task = { holidays: { mode: 'treat', treatAs: 0 }, exceptions: [], schedules: [WD, WE] };
  const ex = taskExceptions(task, at('2026-12-08', 7, 1));
  assert.equal(ruleForDay(ex, at('2026-12-08')).mode, 'treat');
  assert.equal(checkSchedule(WD, at('2026-12-08', 7, 1), ex), null);
  assert.equal(checkSchedule(WE, at('2026-12-08', 8, 31), ex), at('2026-12-08', 8, 30).toISOString());
  assert.ok(skippedByException(WD, at('2026-12-08', 7, 1), ex)); // noted in the history, no alert
  // a task without a rule behaves as before
  const plain = { holidays: { mode: 'off' }, exceptions: [], schedules: [WD, WE] };
  assert.equal(checkSchedule(WD, at('2026-12-08', 7, 1), taskExceptions(plain, at('2026-12-08'))), at('2026-12-08', 7).toISOString());
  // and a task from before this version has no `holidays` at all
  assert.deepEqual(taskExceptions({ exceptions: [], schedules: [WD] }, at('2026-12-08')), []);
});

test('"skip" rule: no download on a red day, the next working day runs', () => {
  setHolidayContext({ holidays: { country: 'IT' }, language: 'it' });
  const task = { holidays: { mode: 'skip' }, schedules: [WD] };
  const ex = taskExceptions(task, at('2026-12-24'));
  assert.equal(checkSchedule({ ...WD, lastFired: at('2026-12-24', 7).toISOString() }, at('2026-12-25', 7, 1), ex), null);
  const next = nextRunForTask({ ...task, schedules: [{ ...WD, lastFired: at('2026-12-24', 7).toISOString() }] }, at('2026-12-24', 8));
  assert.equal(next.toDateString(), at('2026-12-28').toDateString()); // 25 Dec holiday, 26 Dec a Saturday
});

test('an exception written by hand beats the calendar on the same day', () => {
  setHolidayContext({ holidays: { country: 'IT' }, language: 'it' });
  const manual = normalizeExceptions([{ from: '2026-12-08', mode: 'skip', note: 'agenzia chiusa' }]);
  const merged = mergeExceptions(manual, { mode: 'treat', treatAs: 0 }, at('2026-12-01'));
  assert.equal(ruleForDay(merged, at('2026-12-08')).mode, 'skip');
  assert.equal(ruleForDay(merged, at('2026-12-25')).mode, 'treat'); // the other days still follow the calendar
  const manualTreat = normalizeExceptions([{ from: '2026-12-08', mode: 'treat', treatAs: 6 }]);
  assert.equal(ruleForDay(mergeExceptions(manualTreat, { mode: 'skip' }, at('2026-12-01')), at('2026-12-08')).treatAs, 6);
});

test('the calendar settings change what a rule does at once', () => {
  setHolidayContext({ holidays: { country: 'IT', removed: ['12-08'] }, language: 'it' });
  const rule = { mode: 'treat', treatAs: 0 };
  assert.equal(ruleForDay(mergeExceptions([], rule, at('2026-12-01')), at('2026-12-08')), null);
  setHolidayContext({ holidays: { country: 'IT', custom: [{ date: '12-07', name: 'Patrono' }] }, language: 'it' });
  assert.equal(ruleForDay(mergeExceptions([], rule, at('2026-12-01')), at('2026-12-07')).note, 'Patrono');
  setHolidayContext({ holidays: { country: 'none' }, language: 'en' });
  assert.deepEqual(mergeExceptions([], rule, at('2026-12-01')), []);
});

test('notices: due from N days before, once more the day before, Sundays stay quiet', () => {
  const settings = { country: 'IT', notice: { enabled: true, daysBefore: 7, dayBefore: true } };
  const none = () => false;
  assert.deepEqual(dueNotices({ settings, language: 'it', now: at('2026-11-30', 9), isDone: none }), []); // 8 days left
  const d1 = dueNotices({ settings, language: 'it', now: at('2026-12-01', 9), isDone: none });
  assert.equal(d1.length, 1);
  assert.equal(d1[0].key, '2026-12-08');
  assert.deepEqual(d1[0].stages, ['first']);
  assert.equal(d1[0].holiday.daysLeft, 7);
  // told: nothing until the day before
  const told = (k) => k === '2026-12-08:first';
  assert.deepEqual(dueNotices({ settings, language: 'it', now: at('2026-12-05', 9), isDone: told }), []);
  assert.deepEqual(dueNotices({ settings, language: 'it', now: at('2026-12-07', 9), isDone: told })[0].stages, ['last']);
  // the app was closed until the day before: one message for both stages
  assert.deepEqual(dueNotices({ settings, language: 'it', now: at('2026-12-07', 9), isDone: none })[0].stages, ['first', 'last']);
  // off
  assert.deepEqual(dueNotices({ settings: { ...settings, notice: { enabled: false } }, language: 'it', now: at('2026-12-07'), isDone: none }), []);
  // 6 January 2030 and Easter Sunday 2026 are Sundays: nothing to announce unless a task skips holidays
  assert.deepEqual(dueNotices({ settings, language: 'it', now: at('2026-04-03', 9), isDone: none }).map((x) => x.key), ['2026-04-06']);
  assert.ok(dueNotices({ settings, language: 'it', now: at('2026-04-03', 9), anySkip: true, isDone: none }).some((x) => x.key === '2026-04-05'));
});

const tasks = [
  { id: 'a', name: 'Flash 07', category: 'Agenzia A', enabled: true, holidays: { mode: 'treat', treatAs: 0 }, exceptions: [], schedules: [WD] },
  { id: 'b', name: 'Full 12', category: 'Agenzia A', enabled: true, holidays: { mode: 'treat', treatAs: 0 }, exceptions: [], schedules: [WD] },
  { id: 'c', name: 'Edizione 08', category: 'Agenzia B', enabled: true, holidays: { mode: 'off' }, exceptions: [], schedules: [WD] },
  { id: 'd', name: 'Weekend only', category: 'Agenzia B', enabled: true, holidays: { mode: 'off' }, exceptions: [], schedules: [WE] },
  { id: 'e', name: 'Spento', category: 'Agenzia B', enabled: false, holidays: { mode: 'off' }, exceptions: [], schedules: [WD] },
  { id: 'f', name: 'Chiusa', category: 'Agenzia C', enabled: true, holidays: { mode: 'off' }, exceptions: normalizeExceptions([{ from: '2026-12-08', mode: 'skip' }]), schedules: [WD] }
];
const occursOn = (task, date) => (task.schedules || []).some((s) => s.days.includes(date.getDay()));

test('who a red day concerns: ruled tasks, tasks to ask the agency about, tasks with nothing to say', () => {
  const h = { date: '2026-12-08', name: 'Immacolata Concezione', daysLeft: 7, weekday: 2 };
  const g = tasksForHoliday(tasks, h, occursOn);
  assert.deepEqual(g.ruled.map((x) => x.task.id), ['a', 'b', 'f']);
  assert.equal(g.ruled[2].manual, true);
  assert.deepEqual(g.ask.map((x) => x.task.id), ['c']); // d has no run on a Tuesday, e is switched off
});

test('notice text lists the groups and asks to call the agencies', () => {
  const h = { date: '2026-12-08', name: 'Immacolata Concezione', daysLeft: 7, weekday: 2 };
  const g = tasksForHoliday(tasks, h, occursOn);
  const x = holidayNoticeText(fmt, h, g, { locale: 'it-IT', weekdayName: (d) => ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'][d] });
  assert.match(x.subject, /Immacolata Concezione \(2026-12-08\)/);
  assert.match(x.body, /Tra 7 giorni è una data rossa: Immacolata Concezione \(martedì 8 dicembre 2026\)/);
  assert.match(x.body, /Seguono gli orari di domenica/);
  assert.match(x.body, /- Agenzia A: Flash 07, Full 12/);
  assert.match(x.body, /Non scaricano quel giorno/);
  assert.match(x.body, /chiedi alle agenzie/);
  assert.match(x.body, /- Agenzia B: Edizione 08/);
  assert.ok(!x.body.includes('Spento'));
  const none = holidayNoticeText(fmt, { ...h, daysLeft: 1 }, { ruled: [], ask: [] }, { locale: 'it-IT', weekdayName: String });
  assert.match(none.body, /Domani è una data rossa/);
  assert.match(none.body, /Nessun task attivo/);
});

function harness({ telegram = false, email = false, desktop = true, failEmail = 0, now = at('2026-12-01', 9) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gd-hol-'));
  const state = createAlertState({ file: path.join(dir, 'alert-state.json') });
  const sent = { telegram: [], email: [], desktop: [] };
  let emailFails = failEmail;
  const settings = {
    language: 'it',
    installationName: 'Regia',
    holidays: { country: 'IT', notice: { enabled: true, daysBefore: 7, dayBefore: true } },
    notifications: { desktop, telegram: { enabled: telegram }, email: { enabled: email } }
  };
  const alerts = createHolidayAlerts({
    getSettings: () => settings,
    getTasks: () => tasks,
    state,
    deps: {
      sendTelegram: async (_c, text) => sent.telegram.push(text),
      sendEmail: async (_c, subject, text) => {
        if (emailFails-- > 0) throw new Error('smtp down');
        sent.email.push({ subject, text });
      }
    },
    delays: [0],
    desktop: (n) => sent.desktop.push(n),
    occursOn,
    t: fmt,
    locale: () => 'it-IT'
  });
  return { alerts, sent, state, settings, dir, file: path.join(dir, 'alert-state.json') };
}

test('the notice goes out once per channel and carries the installation name', async () => {
  const h = harness({ telegram: true, email: true });
  const r1 = await h.alerts.check(at('2026-12-01', 9));
  assert.deepEqual(r1.map((x) => [x.date, x.stage, x.sent.sort()]), [['2026-12-08', 'first', ['desktop', 'email', 'telegram']]]);
  assert.match(h.sent.email[0].subject, /^\[G-Downloader · Regia\] Data rossa: Immacolata Concezione/);
  assert.match(h.sent.telegram[0], /chiedi alle agenzie/);
  assert.equal(h.sent.desktop.length, 1);
  // the check runs every few hours: nothing more until the day before
  assert.deepEqual(await h.alerts.check(at('2026-12-01', 18)), []);
  assert.deepEqual(await h.alerts.check(at('2026-12-05', 9)), []);
  const r2 = await h.alerts.check(at('2026-12-07', 9));
  assert.deepEqual(r2.map((x) => x.stage), ['last']);
  assert.equal(h.sent.email.length, 2);
  // it is remembered across restarts
  const again = createAlertState({ file: h.file });
  assert.equal(again.isNoticeTold('2026-12-08:first', 'email'), true);
  assert.equal(again.isNoticeTold('2026-12-08:first', 'sms'), false);
});

test('a channel that fails is tried again at the next check, the others are not repeated', async () => {
  const h = harness({ telegram: true, email: true, failEmail: 1 });
  const r1 = await h.alerts.check(at('2026-12-01', 9));
  assert.deepEqual(r1[0].failed, ['email']);
  assert.equal(h.sent.telegram.length, 1);
  const r2 = await h.alerts.check(at('2026-12-01', 12));
  assert.deepEqual(r2[0].sent, ['email']);
  assert.equal(h.sent.telegram.length, 1);
  assert.equal(h.sent.desktop.length, 1);
  assert.deepEqual(await h.alerts.check(at('2026-12-01', 15)), []);
});

test('banner: shown inside the notice window until dismissed; test notice marks nothing', async () => {
  const h = harness({ telegram: true });
  assert.equal(h.alerts.banner(at('2026-11-20')), null);
  const b = h.alerts.banner(at('2026-12-03'));
  assert.equal(b.date, '2026-12-08');
  assert.equal(b.daysLeft, 5);
  assert.match(b.body, /Seguono gli orari di domenica/);
  h.alerts.dismiss('2026-12-08');
  assert.equal(h.alerts.banner(at('2026-12-03')), null);
  const t = await h.alerts.test(at('2026-12-03'));
  assert.equal(t.date, '2026-12-08');
  assert.match(h.sent.telegram.at(-1), /PROVA/);
  assert.deepEqual((await h.alerts.check(at('2026-12-03', 10))).map((x) => x.date), ['2026-12-08']); // the real notice still goes out
  assert.equal(h.alerts.upcoming(at('2026-12-03'))[0].dismissed, true);
});

test('with no channel but the desktop the notice is shown once', async () => {
  const h = harness();
  await h.alerts.check(at('2026-12-01', 9));
  await h.alerts.check(at('2026-12-01', 12));
  assert.equal(h.sent.desktop.length, 1);
  assert.match(h.sent.desktop[0].title, /Data rossa/);
});

test('alert-state keeps a bounded memory of notices and survives a damaged file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gd-st-'));
  const file = path.join(dir, 'alert-state.json');
  const s = createAlertState({ file });
  for (let i = 0; i < 230; i++) s.markNoticeTold(`k${String(i).padStart(3, '0')}`, 'email');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).notices).length, 200);
  fs.writeFileSync(file, '{broken');
  assert.equal(createAlertState({ file }).isNoticeTold('k229', 'email'), false);
  fs.writeFileSync(file, JSON.stringify({ updateNotice: { version: '1', told: { email: true } } })); // a file from before this version
  const old = createAlertState({ file });
  assert.equal(old.isTold('1', 'email'), true);
  assert.equal(old.isNoticeTold('x', 'email'), false);
});

test('upcomingHolidays counts days from today', () => {
  const list = upcomingHolidays({ country: 'IT' }, 'it', at('2026-12-20', 23), 10);
  assert.deepEqual(list.map((d) => [d.date, d.daysLeft]), [['2026-12-25', 5], ['2026-12-26', 6]]);
});
