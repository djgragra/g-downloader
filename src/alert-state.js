// garage-common: alert-state 1 (+ `notices`, the red-calendar reminders of G-Downloader)
// What the alerts already said, kept across restarts in its own file (alert-state.json).
// Never part of a backup. Written atomically; a missing or damaged file means "nothing told yet".
// It remembers the new version announced and on which channel ('desktop' | 'telegram' | 'email'), and the red-day notices
// already sent (`notices`: key -> { channel: true }, at most 200 keys, the oldest forgotten first).
import fs from 'node:fs';
import path from 'node:path';

export function createAlertState({ file }) {
  let data = load();

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const u = raw?.updateNotice;
      const told = u && typeof u.version === 'string' && u.told && typeof u.told === 'object' ? u.told : {};
      const notices = {};
      if (raw?.notices && typeof raw.notices === 'object' && !Array.isArray(raw.notices)) {
        for (const [k, v] of Object.entries(raw.notices)) if (v && typeof v === 'object' && !Array.isArray(v)) notices[k.slice(0, 60)] = { ...v };
      }
      return { updateNotice: { version: typeof u?.version === 'string' ? u.version : '', told: { ...told } }, notices };
    } catch {
      return { updateNotice: { version: '', told: {} }, notices: {} };
    }
  }

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...data }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  return {
    isTold: (version, channel) => data.updateNotice.version === version && data.updateNotice.told[channel] === true,
    markTold(version, channel) {
      if (data.updateNotice.version !== version) data.updateNotice = { version, told: {} }; // a newer version starts again
      data.updateNotice.told[channel] = true;
      save();
    },
    isNoticeTold: (key, channel) => data.notices[key]?.[channel] === true,
    markNoticeTold(key, channel) {
      data.notices[key] = { ...(data.notices[key] || {}), [channel]: true };
      const keys = Object.keys(data.notices);
      if (keys.length > 200) for (const k of keys.sort().slice(0, keys.length - 200)) delete data.notices[k];
      save();
    }
  };
}
