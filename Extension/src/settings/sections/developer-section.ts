// Section 10: Developer Mode (`id="section-developer"`, `data-section="developer"`).
// Covers toggle-developer-mode (`wk_sync_general.developerMode`) and saveFailedTasksForFeedback (`wk_sync_safety`).
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { PublicConfigSnapshot } from '@/shared/types';
import type { SettingsContext, SettingsSectionHandle } from '../types';

export interface DeveloperSectionHandle extends SettingsSectionHandle {
  readDeveloperPatches(): { readonly developerMode: boolean; readonly saveFailedTasksForFeedback: boolean };
}

export function createDeveloperSection(ctx: SettingsContext): DeveloperSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-developer';
  section.dataset.section = 'developer';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-developer');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-developer';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  const list = doc.createElement('div');
  list.className = 'wk-settings-fieldset';

  // Developer mode toggle
  const devRow = doc.createElement('div');
  devRow.className = 'wk-switch-row';
  const devCopy = doc.createElement('div');
  devCopy.className = 'wk-switch-copy';
  const devLabel = doc.createElement('label');
  devLabel.className = 'wk-field-label';
  devLabel.htmlFor = 'wk-developer-mode-toggle';
  const devDesc = doc.createElement('p');
  devDesc.className = 'wk-field-hint';
  devCopy.append(devLabel, devDesc);

  const devSwitch = doc.createElement('input');
  devSwitch.type = 'checkbox';
  devSwitch.id = 'wk-developer-mode-toggle';
  devSwitch.name = 'developerMode';
  devSwitch.className = 'wk-switch';
  devSwitch.setAttribute('role', 'switch');
  devSwitch.setAttribute('data-testid', 'toggle-developer-mode');
  devSwitch.checked = false;
  devRow.append(devCopy, devSwitch);

  // Save failed tasks for feedback toggle
  const failedRow = doc.createElement('div');
  failedRow.className = 'wk-switch-row';
  const failedCopy = doc.createElement('div');
  failedCopy.className = 'wk-switch-copy';
  const failedLabel = doc.createElement('label');
  failedLabel.className = 'wk-field-label';
  failedLabel.htmlFor = 'wk-developer-failed-tasks';
  failedCopy.appendChild(failedLabel);

  const failedSwitch = doc.createElement('input');
  failedSwitch.type = 'checkbox';
  failedSwitch.id = 'wk-developer-failed-tasks';
  failedSwitch.name = 'saveFailedTasksForFeedback';
  failedSwitch.className = 'wk-switch';
  failedSwitch.setAttribute('role', 'switch');
  failedSwitch.checked = false;
  failedRow.append(failedCopy, failedSwitch);

  list.append(devRow, failedRow);
  section.appendChild(list);

  devSwitch.addEventListener('change', () => {
    void (async () => {
      const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', {
        general: { developerMode: devSwitch.checked }
      });
      if (res.success && res.data) {
        ctx.setConfig(res.data);
      }
    })();
  });

  failedSwitch.addEventListener('change', () => {
    void (async () => {
      const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', {
        safety: { saveFailedTasksForFeedback: failedSwitch.checked }
      });
      if (res.success && res.data) {
        ctx.setConfig(res.data);
      }
    })();
  });

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.developer');
    devLabel.textContent = t('settings.developer.mode');
    devDesc.textContent = t('settings.developer.modeDescription');
    failedLabel.textContent = t('settings.developer.saveFailedTasks');
  };

  const hydrate = (config: PublicConfigSnapshot): void => {
    devSwitch.checked = config.general.developerMode;
    failedSwitch.checked = config.safety.saveFailedTasksForFeedback;
  };

  updateLabels();

  return {
    id: 'developer',
    element: section,
    hydrate,
    updateLabels,
    readDeveloperPatches: () => ({
      developerMode: devSwitch.checked,
      saveFailedTasksForFeedback: failedSwitch.checked
    })
  };
}
