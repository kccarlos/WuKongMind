// Optional instructions for one model role (Settings → Models): a collapsed disclosure that shows a one-line preview when
// set and opens to a textarea with a counter and Clear. Saves into roles.instructions; mounted once per role.
// Layer: settings (zero background/sidepanel imports, zero .then() chains).

import { getLocale, t } from '@/shared/locales/i18n';
import { MAX_ROLE_INSTRUCTIONS_LENGTH } from '@/shared/role-instructions';
import type { ModelRole, PublicConfigSnapshot } from '@/shared/types';
import type { SettingsContext } from '../types';

export interface RoleInstructionsField {
  readonly element: HTMLElement;
  hydrate(config: PublicConfigSnapshot): void;
  updateLabels(): void;
}

export function mountRoleInstructionsField(ctx: SettingsContext, parent: HTMLElement, role: ModelRole): RoleInstructionsField {
  const { doc } = ctx;
  const id = `wk-${role}-instructions`;

  const root = doc.createElement('div');
  root.className = 'wk-role-instructions';
  root.dataset.testid = 'role-instructions';
  root.dataset.role = role;

  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.id = `${id}-toggle`;
  toggle.className = 'wk-role-instructions-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', `${id}-panel`);
  const title = doc.createElement('span');
  title.className = 'wk-role-instructions-title';
  const preview = doc.createElement('span');
  preview.className = 'wk-role-instructions-preview';
  preview.dataset.testid = 'role-instructions-preview';
  toggle.append(title, preview);

  const panel = doc.createElement('div');
  panel.id = `${id}-panel`;
  panel.className = 'wk-field wk-role-instructions-panel';
  panel.hidden = true;
  const label = doc.createElement('label');
  label.className = 'wk-field-label';
  label.htmlFor = id;
  const textarea = doc.createElement('textarea');
  textarea.id = id;
  textarea.name = id;
  textarea.className = 'wk-textarea';
  textarea.maxLength = MAX_ROLE_INSTRUCTIONS_LENGTH;
  textarea.setAttribute('aria-describedby', `${id}-hint ${id}-counter`);
  const foot = doc.createElement('div');
  foot.className = 'wk-role-instructions-foot';
  const hint = doc.createElement('span');
  hint.id = `${id}-hint`;
  hint.className = 'wk-field-hint';
  const counter = doc.createElement('span');
  counter.id = `${id}-counter`;
  counter.className = 'wk-field-hint wk-role-instructions-counter';
  counter.dataset.testid = 'role-instructions-counter';
  const clearBtn = doc.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'wk-btn wk-btn-quiet wk-btn-sm';
  foot.append(hint, counter, clearBtn);
  panel.append(label, textarea, foot);
  root.append(toggle, panel);
  parent.appendChild(root);

  let saved = '';

  const render = (): void => {
    const set = saved.trim().length > 0;
    title.textContent = t(set ? 'settings.models.instructions.edit' : 'settings.models.instructions.add');
    preview.textContent = set ? (saved.trim().split('\n')[0] ?? '') : '';
    preview.hidden = !set;
    const fmt = new Intl.NumberFormat(getLocale());
    counter.textContent = t('settings.models.instructions.counter', {
      count: fmt.format(textarea.value.length),
      max: fmt.format(MAX_ROLE_INSTRUCTIONS_LENGTH)
    });
    clearBtn.disabled = textarea.value.length === 0;
  };

  const setExpanded = (expanded: boolean): void => {
    toggle.setAttribute('aria-expanded', String(expanded));
    panel.hidden = !expanded;
    (expanded ? textarea : toggle).focus();
  };

  const save = async (value: string): Promise<void> => {
    if (value === saved) return;
    const current = ctx.getConfig().roles.instructions ?? {};
    const res = await ctx.sendMessage<PublicConfigSnapshot>('updateSyncConfig', {
      roles: { instructions: { ...current, [role]: value } }
    });
    if (res.success && res.data) {
      ctx.setConfig(res.data);
      saved = res.data.roles.instructions?.[role] ?? '';
      ctx.announceStatus(t(saved ? 'settings.models.instructions.saved' : 'settings.models.instructions.cleared'));
    } else {
      ctx.announceAlert(t('settings.models.instructions.notSaved'));
    }
    render();
  };

  toggle.addEventListener('click', () => setExpanded(toggle.getAttribute('aria-expanded') !== 'true'));
  textarea.addEventListener('input', render);
  textarea.addEventListener('change', () => void save(textarea.value));
  textarea.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setExpanded(false);
    }
  });
  clearBtn.addEventListener('click', () => {
    textarea.value = '';
    textarea.focus();
    void save('');
  });

  const updateLabels = (): void => {
    label.textContent = t(`settings.models.instructions.label.${role}`);
    hint.textContent = t('settings.models.instructions.hint');
    clearBtn.textContent = t('settings.models.instructions.clear');
    render();
  };
  updateLabels();

  return {
    element: root,
    hydrate(config) {
      saved = config.roles.instructions?.[role] ?? '';
      if (doc.activeElement !== textarea) {
        textarea.value = saved;
      }
      render();
    },
    updateLabels
  };
}
