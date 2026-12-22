import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaults, sanitizeSettings } from '../src/settings.js';

test('the "stays in the tray" box is on by default and can be switched off', () => {
  assert.equal(defaults().closeHint, true);
  assert.equal(sanitizeSettings({ closeHint: false }, defaults()).closeHint, false);
  assert.equal(sanitizeSettings({}, defaults()).closeHint, true);
  assert.equal(sanitizeSettings({ closeHint: 'no' }, defaults()).closeHint, true); // not a boolean: the default stays
});
