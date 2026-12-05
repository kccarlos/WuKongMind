// Section 8: Sync & Backup (`id="section-sync-export"`, `data-section="sync-export"`).
// Discloses chrome.storage.sync non-secret behavior, exports dual-schema JSON (secrets OFF by default),
// and validates/imports JSON immediately on file change without mutating state on failure.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import type { BackupPayload } from '@/services/storage/backup';
import { HISTORY_RETENTION_OPTIONS, normalizeHistoryRetentionDays } from '@/services/storage/conversation-retention';
import { t, tn } from '@/shared/locales/i18n';
import type { PublicConfigSnapshot } from '@/shared/types';
import { type SettingsContext, type SettingsSectionHandle, triggerJsonDownload } from '../types';

export function createSyncExportSection(ctx: SettingsContext): SettingsSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-sync-export';
  section.dataset.section = 'sync-export';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-sync-export');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-sync-export';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  const noticeEl = doc.createElement('p');
  noticeEl.className = 'wk-banner wk-banner-info';
  section.appendChild(noticeEl);

  // History retention: how long History keeps conversations that are not kept.
  const retentionField = doc.createElement('div');
  retentionField.className = 'wk-field';
  const retentionLabel = doc.createElement('label');
  retentionLabel.className = 'wk-field-label';
  retentionLabel.htmlFor = 'wk-history-retention';
  const retentionSelect = doc.createElement('select');
  retentionSelect.id = 'wk-history-retention';
  retentionSelect.name = 'historyRetentionDays';
  retentionSelect.className = 'wk-select';
  retentionSelect.dataset.testid = 'history-retention-select';
  retentionSelect.setAttribute('aria-describedby', 'wk-history-retention-hint');
  const retentionOptions = HISTORY_RETENTION_OPTIONS.map(days => {
    const option = doc.createElement('option');
    option.value = String(days);
    return option;
  });
  retentionSelect.append(...retentionOptions);
  const retentionHint = doc.createElement('p');
  retentionHint.id = 'wk-history-retention-hint';
  retentionHint.className = 'wk-field-hint';
  // A shorter limit that would delete conversations now asks first; Cancel puts the previous value back.
  const retentionConfirm = doc.createElement('div');
  retentionConfirm.className = 'wk-banner wk-banner-warning';
  retentionConfirm.dataset.testid = 'history-retention-confirm';
  // A labelled group, not an alert: focus moves to "Delete now", which reads the question.
  retentionConfirm.setAttribute('role', 'group');
  retentionConfirm.setAttribute('aria-labelledby', 'wk-history-retention-confirm-text');
  retentionConfirm.hidden = true;
  const retentionConfirmText = doc.createElement('p');
  retentionConfirmText.id = 'wk-history-retention-confirm-text';
  const retentionConfirmActions = doc.createElement('div');
  retentionConfirmActions.className = 'wk-actions-row';
  const retentionDeleteBtn = doc.createElement('button');
  retentionDeleteBtn.type = 'button';
  retentionDeleteBtn.className = 'wk-btn wk-btn-danger';
  retentionDeleteBtn.dataset.testid = 'history-retention-delete';
  const retentionCancelBtn = doc.createElement('button');
  retentionCancelBtn.type = 'button';
  retentionCancelBtn.className = 'wk-btn wk-btn-quiet';
  retentionCancelBtn.dataset.testid = 'history-retention-cancel';
  retentionConfirmActions.append(retentionDeleteBtn, retentionCancelBtn);
  retentionConfirm.append(retentionConfirmText, retentionConfirmActions);
  retentionField.append(retentionLabel, retentionSelect, retentionHint, retentionConfirm);
  section.appendChild(retentionField);

  let savedRetentionDays = 0;
  let pendingRetentionDays: number | null = null;
  // Each choice gets a number; a preview that answers after a newer choice is dropped.
  let retentionChoiceSeq = 0;
  // Per device: stored locally, not synced and not in backups.
  const saveRetention = async (days: number): Promise<void> => {
    retentionChoiceSeq += 1;
    retentionConfirm.hidden = true;
    pendingRetentionDays = null;
    savedRetentionDays = days;
    await ctx.sendMessage('setHistoryRetention', { days });
  };
  retentionSelect.addEventListener('change', () => {
    void (async () => {
      const seq = ++retentionChoiceSeq;
      const days = normalizeHistoryRetentionDays(Number(retentionSelect.value));
      const shorter = days !== 0 && (savedRetentionDays === 0 || days < savedRetentionDays);
      if (!shorter) {
        await saveRetention(days);
        return;
      }
      // Unknown (failed or dropped preview) is not zero: save without asking only on a known count of 0.
      let count: number | null = null;
      try {
        const res = await ctx.sendMessage<{ count: number }>('previewHistoryRetention', { days });
        count = res.success && typeof res.data?.count === 'number' ? res.data.count : null;
      } catch {
        count = null;
      }
      if (seq !== retentionChoiceSeq) {
        return;
      }
      if (count === 0) {
        await saveRetention(days);
        return;
      }
      pendingRetentionDays = days;
      retentionConfirmText.textContent =
        count === null
          ? t('settings.sync.historyRetentionConfirmUnknown', { days })
          : tn('settings.sync.historyRetentionConfirm', count, { days });
      retentionConfirm.hidden = false;
      retentionDeleteBtn.focus();
    })();
  });
  retentionDeleteBtn.addEventListener('click', () => {
    if (pendingRetentionDays !== null) {
      void saveRetention(pendingRetentionDays);
      retentionSelect.focus();
    }
  });
  const cancelRetention = (): void => {
    retentionChoiceSeq += 1;
    pendingRetentionDays = null;
    retentionConfirm.hidden = true;
    retentionSelect.value = String(savedRetentionDays);
    retentionSelect.focus();
  };
  retentionCancelBtn.addEventListener('click', cancelRetention);
  retentionConfirm.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelRetention();
    }
  });

  // Include secrets opt-in checkbox (DEFAULT unchecked = false)
  const secretsRow = doc.createElement('div');
  secretsRow.className = 'wk-checkbox-row';
  const includeSecretsCheckbox = doc.createElement('input');
  includeSecretsCheckbox.type = 'checkbox';
  includeSecretsCheckbox.id = 'wk-backup-include-secrets';
  includeSecretsCheckbox.name = 'includeSecrets';
  includeSecretsCheckbox.checked = false;
  const includeSecretsLabel = doc.createElement('label');
  includeSecretsLabel.className = 'wk-field-label';
  includeSecretsLabel.htmlFor = 'wk-backup-include-secrets';
  secretsRow.append(includeSecretsCheckbox, includeSecretsLabel);
  section.appendChild(secretsRow);

  // Export JSON button
  const exportActions = doc.createElement('div');
  exportActions.className = 'wk-actions-row';
  const exportBtn = doc.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'wk-btn wk-btn-secondary';
  exportBtn.setAttribute('data-testid', 'export-json-btn');
  exportActions.appendChild(exportBtn);
  section.appendChild(exportActions);

  // Import JSON file input
  const importField = doc.createElement('div');
  importField.className = 'wk-field';
  const importLabel = doc.createElement('label');
  importLabel.className = 'wk-field-label';
  importLabel.htmlFor = 'wk-import-json-input';
  const importInput = doc.createElement('input');
  importInput.type = 'file';
  importInput.id = 'wk-import-json-input';
  importInput.name = 'importBackupFile';
  importInput.className = 'wk-file-input';
  importInput.accept = '.json,application/json';
  importInput.setAttribute('data-testid', 'import-json-input');
  importField.append(importLabel, importInput);
  section.appendChild(importField);

  // Status & Error feedback
  const statusEl = doc.createElement('p');
  statusEl.className = 'wk-inline-status';
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.hidden = true;

  const errorEl = doc.createElement('p');
  errorEl.className = 'wk-field-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.dataset.tone = 'error';
  errorEl.hidden = true;

  section.append(statusEl, errorEl);

  const showStatus = (message: string): void => {
    errorEl.hidden = true;
    errorEl.textContent = '';
    statusEl.dataset.state = 'success';
    statusEl.textContent = message;
    statusEl.hidden = false;
    ctx.announceStatus(message);
  };

  const showError = (message: string): void => {
    statusEl.hidden = true;
    statusEl.textContent = '';
    errorEl.textContent = message;
    errorEl.hidden = false;
    ctx.announceAlert(message);
  };

  exportBtn.addEventListener('click', () => {
    void (async () => {
      exportBtn.disabled = true;
      try {
        const res = await ctx.sendMessage<BackupPayload>('exportBackup', {
          includeSecrets: includeSecretsCheckbox.checked
        });
        if (!res.success || !res.data) {
          showError(res.success ? t('error.unknown') : res.error);
          return;
        }
        const dateTag = new Date().toISOString().slice(0, 10);
        triggerJsonDownload(doc, `wukongmind-backup-${dateTag}.json`, res.data);
        showStatus(t('settings.sync.exportSuccess'));
      } finally {
        exportBtn.disabled = false;
      }
    })();
  });

  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    if (!file) {
      return;
    }

    errorEl.hidden = true;
    errorEl.textContent = '';
    statusEl.hidden = true;
    statusEl.textContent = '';

    void (async () => {
      try {
        const rawText = await file.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (parseErr: unknown) {
          const detail = parseErr instanceof Error ? parseErr.message : 'Invalid JSON';
          showError(`${t('settings.sync.importError')} (${detail})`);
          return;
        }

        const res = await ctx.sendMessage('importBackup', {
          payload: parsed,
          options: {
            mode: 'replace',
            importSecrets: false
          }
        });
        if (!res.success) {
          showError(`${t('settings.sync.importError')} ${res.error}`);
          return;
        }

        await ctx.reloadAll();
        showStatus(t('settings.sync.importSuccess'));
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        showError(`${t('settings.sync.importError')} ${detail}`);
      } finally {
        // Always clear file input so re-selecting the same file fires change again.
        importInput.value = '';
      }
    })();
  });

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.syncExport');
    noticeEl.textContent = t('settings.sync.notice');
    includeSecretsLabel.textContent = t('settings.sync.includeSecrets');
    exportBtn.textContent = t('settings.sync.exportJson');
    importLabel.textContent = t('settings.sync.importJson');
    retentionLabel.textContent = t('settings.sync.historyRetention');
    retentionHint.textContent = t('settings.sync.historyRetentionHint');
    retentionDeleteBtn.textContent = t('settings.sync.historyRetentionDeleteNow');
    retentionCancelBtn.textContent = t('common.cancel');
    for (const option of retentionOptions) {
      option.textContent =
        option.value === '0' ? t('settings.sync.historyRetentionForever') : t(`settings.sync.historyRetention${option.value}`);
    }
  };

  const hydrate = (_config: PublicConfigSnapshot): void => {
    void (async () => {
      const res = await ctx.sendMessage<{ days: number }>('getHistoryRetention');
      savedRetentionDays = normalizeHistoryRetentionDays(res.success ? res.data?.days : undefined);
      retentionSelect.value = String(savedRetentionDays);
    })();
  };

  updateLabels();

  return {
    id: 'sync-export',
    element: section,
    hydrate,
    updateLabels
  };
}
