// Section 7: Audit Log (`id="section-audit"`, `data-section="audit"`).
// Fetches getAuditLog({ limit: 200 }), filters by all AUDIT_EVENT_KINDS (+ voice), supports Clear & Export JSON.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import type { MessageKey } from '@/shared/locales/en';
import { t } from '@/shared/locales/i18n';
import { AUDIT_EVENT_KINDS, type AuditLogEntry } from '@/shared/safety/audit';
import type { PublicConfigSnapshot } from '@/shared/types';
import { type SettingsContext, type SettingsSectionHandle, triggerJsonDownload } from '../types';

const FILTER_KINDS: readonly string[] = Object.freeze([...AUDIT_EVENT_KINDS, 'voice']);

const KIND_I18N_MAP: Readonly<Record<string, MessageKey>> = Object.freeze({
  task: 'audit.kind.task',
  step: 'audit.kind.step',
  fetch: 'audit.kind.fetch',
  confirm: 'audit.kind.confirm',
  state: 'audit.kind.state',
  end: 'audit.kind.end',
  scriptRequest: 'audit.kind.scriptRequest',
  scriptAI: 'audit.kind.scriptAI',
  toolTrial: 'audit.kind.toolTrial',
  voice: 'audit.kind.voice'
});

function formatAuditDetail(entry: AuditLogEntry): string {
  const parts: string[] = [];
  if (entry.tool) {
    parts.push(entry.tool);
  }
  if (entry.prompt) {
    parts.push(entry.prompt);
  }
  if (entry.url) {
    parts.push(entry.url);
  }
  if (entry.resultSummary) {
    parts.push(entry.resultSummary);
  }
  if (entry.outcome) {
    parts.push(entry.outcome);
  }
  if (entry.durationMs !== undefined) {
    parts.push(`${entry.durationMs} ms`);
  }
  return parts.join(' · ') || entry.taskId;
}

export function createAuditSection(ctx: SettingsContext): SettingsSectionHandle {
  const { doc } = ctx;

  const section = doc.createElement('section');
  section.id = 'section-audit';
  section.dataset.section = 'audit';
  section.className = 'wk-settings-section';
  section.setAttribute('aria-labelledby', 'wk-heading-audit');

  const head = doc.createElement('div');
  head.className = 'wk-settings-section-head';
  const heading = doc.createElement('h2');
  heading.id = 'wk-heading-audit';
  heading.className = 'wk-type-headline';
  head.appendChild(heading);
  section.appendChild(head);

  // Filter + actions bar
  const controlsRow = doc.createElement('div');
  controlsRow.className = 'wk-input-row';

  const filterField = doc.createElement('div');
  filterField.className = 'wk-field';
  const filterLabel = doc.createElement('label');
  filterLabel.className = 'wk-field-label';
  filterLabel.htmlFor = 'wk-audit-kind-filter';

  const filterSelect = doc.createElement('select');
  filterSelect.id = 'wk-audit-kind-filter';
  filterSelect.name = 'auditKindFilter';
  filterSelect.className = 'wk-select';

  const allOpt = doc.createElement('option');
  allOpt.value = 'all';
  filterSelect.appendChild(allOpt);

  const kindOptions = new Map<string, HTMLOptionElement>();
  for (const kind of FILTER_KINDS) {
    const opt = doc.createElement('option');
    opt.value = kind;
    filterSelect.appendChild(opt);
    kindOptions.set(kind, opt);
  }
  filterField.append(filterLabel, filterSelect);

  const actions = doc.createElement('div');
  actions.className = 'wk-actions-row';

  const exportBtn = doc.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'wk-btn wk-btn-secondary';

  const clearBtn = doc.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'wk-btn wk-btn-danger';

  actions.append(exportBtn, clearBtn);
  controlsRow.append(filterField, actions);
  section.appendChild(controlsRow);

  const listEl = doc.createElement('ul');
  listEl.className = 'wk-list wk-audit-list';
  section.appendChild(listEl);

  let entries: AuditLogEntry[] = [];

  const getFilteredEntries = (): AuditLogEntry[] => {
    const selected = filterSelect.value;
    if (selected === 'all') {
      return entries;
    }
    return entries.filter(entry => String(entry.kind) === selected);
  };

  const renderEntries = (): void => {
    const visible = getFilteredEntries();
    const frag = doc.createDocumentFragment();
    if (visible.length === 0) {
      const li = doc.createElement('li');
      li.className = 'wk-field-hint';
      li.textContent = t('settings.audit.empty');
      frag.appendChild(li);
    } else {
      for (const entry of visible) {
        const li = doc.createElement('li');
        li.className = 'wk-list-row';
        li.dataset.auditKind = String(entry.kind);

        const top = doc.createElement('div');
        top.className = 'wk-list-row-top';

        const kindKey = KIND_I18N_MAP[String(entry.kind)];
        const badge = doc.createElement('span');
        badge.className = entry.isError ? 'wk-seal wk-seal-danger' : 'wk-seal';
        badge.textContent = kindKey ? t(kindKey) : String(entry.kind);

        const timeEl = doc.createElement('span');
        timeEl.className = 'wk-list-row-meta wk-tabular';
        timeEl.textContent = entry.time;

        top.append(badge, timeEl);

        const detail = doc.createElement('p');
        detail.className = 'wk-list-row-meta wk-type-code';
        detail.textContent = formatAuditDetail(entry);

        li.append(top, detail);
        frag.appendChild(li);
      }
    }
    listEl.replaceChildren(frag);
  };

  filterSelect.addEventListener('change', () => {
    renderEntries();
  });

  exportBtn.addEventListener('click', () => {
    const today = new Date().toISOString().slice(0, 10);
    triggerJsonDownload(doc, `wukongmind-audit-${today}.json`, {
      exportedAt: new Date().toISOString(),
      filter: filterSelect.value,
      entries: getFilteredEntries()
    });
  });

  clearBtn.addEventListener('click', () => {
    void (async () => {
      const res = await ctx.sendMessage<{ cleared: boolean }>('clearAuditLog');
      if (res.success) {
        entries = [];
        renderEntries();
        ctx.announceStatus(t('settings.audit.empty'));
      }
    })();
  });

  const refresh = async (): Promise<void> => {
    const res = await ctx.sendMessage<{ entries?: AuditLogEntry[] }>('getAuditLog', { limit: 200 });
    if (res.success && Array.isArray(res.data?.entries)) {
      entries = res.data.entries;
    }
    renderEntries();
  };

  const updateLabels = (): void => {
    heading.textContent = t('settings.section.audit');
    filterLabel.textContent = t('settings.audit.filterLabel');
    allOpt.textContent = t('settings.audit.filterAll');
    for (const [kind, opt] of kindOptions.entries()) {
      const key = KIND_I18N_MAP[kind];
      opt.textContent = key ? t(key) : kind;
    }
    exportBtn.textContent = t('settings.audit.exportJson');
    clearBtn.textContent = t('settings.audit.clear');
    renderEntries();
  };

  const hydrate = async (_config: PublicConfigSnapshot): Promise<void> => {
    await refresh();
  };

  updateLabels();

  return {
    id: 'audit',
    element: section,
    hydrate,
    updateLabels
  };
}
