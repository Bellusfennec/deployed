import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeConfig } from '../src/config.mjs';
import { UX_EN, UX_RU } from '../web/i18n-ux.js';
import { createProjectFromPreset, describeCron, PROJECT_PRESETS } from '../web/ux-helpers.js';

describe('web UX helpers and i18n parity', () => {
  it('UX_EN and UX_RU have complete key parity', () => {
    const enKeys = Object.keys(UX_EN).sort();
    const ruKeys = Object.keys(UX_RU).sort();
    assert.deepEqual(enKeys.filter((k) => !ruKeys.includes(k)), [], 'Missing keys in UX_RU');
    assert.deepEqual(ruKeys.filter((k) => !enKeys.includes(k)), [], 'Missing keys in UX_EN');
  });

  it('describeCron translates common expressions in EN and RU and returns null for complex ones', () => {
    assert.equal(describeCron('*/5 * * * *', 'en'), 'Every 5 minutes');
    assert.equal(describeCron('*/5 * * * *', 'ru'), 'Каждые 5 мин');
    assert.equal(describeCron('0 3 * * *', 'en'), 'Daily at 03:00');
    assert.equal(describeCron('0 3 * * *', 'ru'), 'Каждый день в 03:00');
    assert.equal(describeCron('30 9 * * 1', 'en'), 'Mondays at 09:30');
    assert.equal(describeCron('0 0 1 * *', 'ru'), '1-го числа каждого месяца в 00:00');
    assert.equal(describeCron('0 */2 1-5 * 1,3', 'en'), null);
    assert.equal(describeCron('invalid', 'en'), null);
  });

  it('createProjectFromPreset produces valid config for every preset', () => {
    for (const preset of PROJECT_PRESETS) {
      const proj = createProjectFromPreset(preset.id, `demo-${preset.id}`);
      const cfg = normalizeConfig({ auth: false, projects: [proj] });
      assert.equal(cfg.projects.length, 1);
      assert.equal(cfg.projects[0].id, `demo-${preset.id}`);
    }
  });
});
