// The notice before a red day: "Thursday 8 December is a red day; these tasks follow the Sunday timetable, these have a download
// and no rule: ask the agencies". It goes out ONCE per channel (desktop, Telegram, email) some days before and once more the day
// before; each channel is marked only after the message was delivered, so a failure is tried again at the next check.
// The in-app banner (see `banner`) is drawn from the same data. Electron-free: the channels, the tasks and the clock are injected.
import { dueNotices, holidayNoticeText, tasksForHoliday, upcomingHolidays, normalizeTaskHolidays, sanitizeHolidaySettings } from './holidays.js';
import { upcomingOccurrencesForSchedule } from './scheduling.js';
import { alertPrefix, fmt, maskSecrets, RETRY_DELAYS, sendEmail, sendTelegram, sendWithRetry, withPrefix } from './notify.js';

// Does the task have a run on that local day, by its real weekdays (the manual exceptions count, the red calendar does not)?
export function occursOnDay(task, date) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  const before = new Date(start.getTime() - 1);
  return (task.schedules || []).some((s) => s.enabled !== false && upcomingOccurrencesForSchedule(s, before, 3, task.exceptions || []).some((d) => d >= start && d < end));
}

export function createHolidayAlerts({ getSettings, getTasks, state, t = fmt, log = () => {}, deps = {}, delays = RETRY_DELAYS, sleep, desktop = null, locale = () => undefined, occursOn = occursOnDay }) {
  const tg = deps.sendTelegram || sendTelegram;
  const mail = deps.sendEmail || sendEmail;
  const weekdayName = (d) => new Date(2024, 0, 7 + d).toLocaleDateString(locale(), { weekday: 'long' });
  const retry = (fn, name) =>
    sendWithRetry(fn, { delays, sleep, onFail: (n, err) => log(`${name}: ${t('tentativo {n} non riuscito: {message}', { n, message: maskSecrets(err.message, getSettings()) })}`, 'warn') });

  function textFor(holiday, now) {
    const tasks = getTasks();
    const groups = tasksForHoliday(tasks, holiday, occursOn);
    return holidayNoticeText(t, holiday, groups, { locale: locale(), weekdayName, now });
  }

  const anySkip = () => getTasks().some((x) => x.enabled && normalizeTaskHolidays(x.holidays).mode === 'skip');

  // sends what is due; returns [{ date, sent: [channels], failed: [channels] }]
  async function check(now = new Date()) {
    const s = getSettings();
    const due = dueNotices({
      settings: s.holidays,
      language: s.language,
      now,
      anySkip: anySkip(),
      // a stage is done when every channel that is switched on has been told
      isDone: (stage) => {
        const n = s.notifications || {};
        const channels = [n.desktop !== false && desktop ? 'desktop' : null, n.telegram?.enabled ? 'telegram' : null, n.email?.enabled ? 'email' : null].filter(Boolean);
        return channels.every((c) => state.isNoticeTold(stage, c));
      }
    });
    const out = [];
    for (const item of due) {
      const { holiday, stages } = item;
      const stage = stages[0];
      const key = `${holiday.date}:${stage}`;
      const x = textFor(holiday, now);
      const prefix = alertPrefix(s);
      const full = withPrefix(x.body, prefix);
      const n = s.notifications || {};
      const sent = [];
      const failed = [];
      const mark = (c) => stages.forEach((st) => state.markNoticeTold(`${holiday.date}:${st}`, c));
      if (n.desktop !== false && desktop && !state.isNoticeTold(key, 'desktop')) {
        try {
          desktop({ title: x.subject, body: x.body.split('\n').slice(0, 4).join('\n') });
          mark('desktop');
          sent.push('desktop');
        } catch (err) {
          failed.push('desktop');
        }
      }
      if (n.telegram?.enabled && !state.isNoticeTold(key, 'telegram')) {
        const r = await retry(() => tg(getSettings().notifications.telegram, full, { t, prefix }), 'Telegram');
        if (r.ok) (mark('telegram'), sent.push('telegram'));
        else (failed.push('telegram'), log(`Telegram: ${t('avviso della data rossa non inviato: {message}', { message: maskSecrets(r.error, getSettings()) })}`, 'warn'));
      }
      if (n.email?.enabled && !state.isNoticeTold(key, 'email')) {
        const r = await retry(() => mail(getSettings().notifications.email, withPrefix(x.subject, prefix), full, { t }), 'Email');
        if (r.ok) (mark('email'), sent.push('email'));
        else (failed.push('email'), log(`Email: ${t('avviso della data rossa non inviato: {message}', { message: maskSecrets(r.error, getSettings()) })}`, 'warn'));
      }
      out.push({ date: holiday.date, stage, sent, failed });
    }
    return out;
  }

  // For the banner in the app and the settings page: the red days coming up with the tasks they concern.
  function upcoming(now = new Date(), horizonDays = 60) {
    const s = getSettings();
    const tasks = getTasks();
    return upcomingHolidays(s.holidays, s.language, now, horizonDays).map((h) => {
      const g = tasksForHoliday(tasks, h, occursOn);
      return { ...h, ruled: g.ruled.length, ask: g.ask.length, dismissed: state.isNoticeTold(`${h.date}:banner`, 'app') };
    });
  }

  // the banner: the nearest red day inside the notice window that was not dismissed (and is not a Sunday with nothing to say)
  function banner(now = new Date()) {
    const s = getSettings();
    const cfg = sanitizeHolidaySettings(s.holidays);
    if (!cfg.notice.enabled) return null;
    const list = upcoming(now, cfg.notice.daysBefore).filter((h) => !h.dismissed && (h.weekday !== 0 || anySkip()));
    const h = list[0];
    if (!h) return null;
    const x = textFor(h, now);
    return { date: h.date, name: h.name, daysLeft: h.daysLeft, title: x.subject, body: x.body, ruled: h.ruled, ask: h.ask };
  }

  // "Send a test notice": the next red day, to every channel that is on, without marking anything as told.
  async function test(now = new Date()) {
    const s = getSettings();
    const h = upcomingHolidays(s.holidays, s.language, now, 400)[0];
    if (!h) return { ok: false, error: 'none' };
    const x = textFor(h, now);
    const prefix = alertPrefix(s);
    const n = s.notifications || {};
    const results = {};
    if (n.telegram?.enabled) results.telegram = await retry(() => tg(getSettings().notifications.telegram, withPrefix(`${t('PROVA')} — ${x.body}`, prefix), { t, prefix }), 'Telegram');
    if (n.email?.enabled) results.email = await retry(() => mail(getSettings().notifications.email, withPrefix(`${t('PROVA')} — ${x.subject}`, prefix), withPrefix(x.body, prefix), { t }), 'Email');
    if (n.desktop !== false && desktop) {
      desktop({ title: `${t('PROVA')} — ${x.subject}`, body: x.body.split('\n').slice(0, 4).join('\n') });
      results.desktop = { ok: true };
    }
    return { ok: true, date: h.date, results };
  }

  return { check, upcoming, banner, test, dismiss: (date) => state.markNoticeTold(`${date}:banner`, 'app') };
}
