// Searchable model picker for Settings: an ARIA combobox (the text field) with a listbox popup.
// Type to filter; arrows, Home/End, Enter and Esc work; the current choice is marked; a typed id is kept when allowed.
// Layer: settings (zero background/sidepanel imports).

import { t } from '@/shared/locales/i18n';

export interface ModelOption {
  readonly id: string;
  /** saved: the user's favorites and custom ids; listed: what the provider offers. */
  readonly group: 'saved' | 'listed';
  readonly recommended: boolean;
}

export function buildModelOptions(input: {
  saved: readonly string[];
  listed: readonly string[];
  recommended: string | null;
  current?: string;
}): ModelOption[] {
  const seen = new Set<string>();
  const take = (ids: readonly string[]): string[] => ids.map(id => id.trim()).filter(id => id && !seen.has(id) && Boolean(seen.add(id)));
  const current = input.current?.trim() ?? '';
  const known = new Set([...input.saved, ...input.listed].map(id => id.trim()));
  const saved = take([...(current && !known.has(current) ? [current] : []), ...input.saved]);
  const listed = take(input.listed);
  const rec = input.recommended && listed.includes(input.recommended) ? input.recommended : null;
  return [
    ...saved.map(id => ({ id, group: 'saved' as const, recommended: false })),
    ...(rec ? [{ id: rec, group: 'listed' as const, recommended: true }] : []),
    ...listed.filter(id => id !== rec).map(id => ({ id, group: 'listed' as const, recommended: false }))
  ];
}

export function filterModelOptions(options: readonly ModelOption[], query: string): ModelOption[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return options.filter(o => words.every(w => o.id.toLowerCase().includes(w)));
}

export function moveActiveIndex(current: number, key: string, count: number): number {
  if (count === 0) return -1;
  if (key === 'ArrowDown') return current < 0 || current >= count - 1 ? 0 : current + 1;
  if (key === 'ArrowUp') return current <= 0 ? count - 1 : current - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return current;
}

export interface ModelPicker {
  readonly root: HTMLElement;
  readonly input: HTMLInputElement;
  setOptions(options: readonly ModelOption[]): void;
  setState(state: { enabled: boolean; hint: string; allowCustom: boolean }): void;
  setLoading(loading: boolean): void;
  /** The choice to keep: while the list is open, the value it opened with (the field holds filter text). */
  currentValue(): string;
}

export function createModelPicker(doc: Document, opts: { id: string; onOpen?: () => void; onChange?: () => void }): ModelPicker {
  const root = doc.createElement('div');
  root.className = 'wk-model-picker';
  const input = doc.createElement('input');
  input.type = 'text';
  input.id = opts.id;
  input.name = opts.id;
  input.className = 'wk-input';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocapitalize', 'none');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  const list = doc.createElement('div');
  list.id = `${opts.id}-list`;
  list.className = 'wk-model-picker-list';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  input.setAttribute('aria-controls', list.id);
  const hint = doc.createElement('p');
  hint.id = `${opts.id}-hint`;
  hint.className = 'wk-field-hint';
  hint.hidden = true;
  input.setAttribute('aria-describedby', hint.id);
  const status = doc.createElement('span');
  status.className = 'visually-hidden';
  status.setAttribute('role', 'status');
  root.append(input, list, hint, status);

  let options: readonly ModelOption[] = [];
  let shown: ModelOption[] = [];
  let active = -1;
  let query = '';
  let loading = false;
  let allowCustom = true;
  let committed = '';

  const setActive = (index: number): void => {
    active = index;
    const items = list.querySelectorAll<HTMLElement>('[role="option"]');
    items.forEach((el, i) => {
      el.classList.toggle('is-active', i === index);
    });
    const el = items[index];
    if (el) {
      input.setAttribute('aria-activedescendant', el.id);
      el.scrollIntoView?.({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  const note = (text: string, className = 'wk-model-picker-note'): HTMLDivElement => {
    const el = doc.createElement('div');
    el.className = className;
    el.setAttribute('role', 'presentation');
    el.textContent = text;
    return el;
  };

  const render = (): void => {
    shown = filterModelOptions(options, query);
    const frag = doc.createDocumentFragment();
    const selected = currentValue();
    let group: HTMLElement | null = null;
    shown.forEach((o, i) => {
      if (group?.dataset.group !== o.group) {
        const label = note(
          t(o.group === 'saved' ? 'settings.models.pickerSaved' : 'settings.models.pickerListed'),
          'wk-model-picker-group'
        );
        label.id = `${list.id}-${o.group}`;
        group = doc.createElement('div');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-labelledby', label.id);
        group.dataset.group = o.group;
        group.appendChild(label);
        frag.appendChild(group);
      }
      const li = doc.createElement('div');
      li.id = `${list.id}-${i}`;
      li.className = 'wk-model-picker-option';
      li.setAttribute('role', 'option');
      li.dataset.value = o.id;
      li.setAttribute('aria-selected', String(o.id === selected));
      const name = doc.createElement('span');
      name.className = 'wk-type-code';
      name.textContent = o.id;
      li.appendChild(name);
      if (o.recommended) {
        const badge = doc.createElement('span');
        badge.className = 'wk-model-picker-badge';
        badge.textContent = t('settings.models.pickerRecommended');
        li.append(' ', badge);
      }
      group.appendChild(li);
    });
    if (loading) frag.appendChild(note(t('settings.models.pickerLoading')));
    else if (shown.length === 0) {
      const typed = query.trim();
      frag.appendChild(
        note(typed && allowCustom ? t('settings.models.pickerUseTyped', { model: typed }) : t('settings.models.pickerNoMatch'))
      );
    }
    list.replaceChildren(frag);
    status.textContent = loading ? '' : t('settings.models.pickerCount', { count: String(shown.length) });
  };

  const isOpen = (): boolean => !list.hidden;
  // The value the list opened with: the choice while the field holds filter text, and what Esc puts back.
  let openValue = '';
  const currentValue = (): string => (isOpen() ? openValue : input.value.trim());
  // Keep the same option active by id (the list often arrives after the picker opened).
  const rerender = (): void => {
    if (!isOpen()) return;
    const activeId = shown[active]?.id;
    render();
    setActive(shown.findIndex(o => o.id === activeId));
  };
  const show = (from: string): void => {
    if (isOpen()) return;
    openValue = from;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    opts.onOpen?.();
  };
  const open = (): void => {
    if (input.disabled) return;
    show(input.value.trim());
    render();
    setActive(shown.findIndex(o => o.id === input.value.trim()));
  };
  const close = (): void => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    query = '';
    setActive(-1);
  };
  const commit = (value: string): void => {
    const known = options.some(o => o.id === value);
    input.value = allowCustom || known || !value ? value : openValue;
    if (input.value !== committed) {
      committed = input.value;
      opts.onChange?.();
    }
    close();
  };

  input.addEventListener('input', () => {
    query = input.value;
    // The value before this keystroke is the choice being replaced.
    show(committed);
    render();
    setActive(-1);
  });
  input.addEventListener('click', () => (isOpen() ? close() : open()));
  input.addEventListener('keydown', event => {
    const k = event.key;
    if (k === 'ArrowDown' || k === 'ArrowUp' || ((k === 'Home' || k === 'End') && isOpen())) {
      event.preventDefault();
      if (!isOpen()) {
        open();
        if (active < 0) setActive(moveActiveIndex(-1, k, shown.length));
        return;
      }
      setActive(moveActiveIndex(active, k, shown.length));
    } else if (k === 'Enter' && isOpen()) {
      event.preventDefault();
      commit(shown[active]?.id ?? input.value.trim());
    } else if (k === 'Escape' && isOpen()) {
      event.preventDefault();
      event.stopPropagation();
      input.value = openValue;
      close();
    }
  });
  input.addEventListener('blur', () => {
    if (isOpen()) commit(input.value.trim());
  });
  // Keep focus in the field while the pointer is on the list, so blur does not close it first.
  list.addEventListener('mousedown', event => event.preventDefault());
  list.addEventListener('click', event => {
    const option = (event.target as Element | null)?.closest<HTMLElement>('[role="option"]');
    if (option?.dataset.value) commit(option.dataset.value);
  });

  return {
    root,
    input,
    setOptions(next) {
      options = next;
      if (!isOpen()) committed = input.value.trim();
      rerender();
    },
    setState(state) {
      input.disabled = !state.enabled;
      allowCustom = state.allowCustom;
      hint.textContent = state.hint;
      hint.hidden = !state.hint;
      if (!isOpen()) committed = input.value.trim();
      if (!state.enabled) close();
    },
    currentValue,
    setLoading(next) {
      loading = next;
      rerender();
    }
  };
}
