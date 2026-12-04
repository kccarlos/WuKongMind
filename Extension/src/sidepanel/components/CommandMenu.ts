// `/` command menu (and the `@` tab menu, same widget): a listbox popover over the composer with the page's suggestions and common actions.
// Typing filters, ArrowUp/ArrowDown move, Enter runs the item like a click, Esc closes (native popover).
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { SuggestionChip } from './SuggestionRow';

export interface CommandMenuOptions<T extends { readonly label: string } = SuggestionChip> {
  readonly getItems: () => readonly T[] | Promise<readonly T[]>;
  readonly onRun: (item: T) => void;
  /** The text after the trigger, or null to keep the menu closed. Default: `/query` at the start of the composer. */
  readonly match?: (value: string) => string | null;
  /** Prefix of the element id and data-testids: `command` (default) or `tab`. */
  readonly name?: string;
  readonly label?: () => string;
  readonly describe?: (item: T) => string;
}

export function mountCommandMenu<T extends { readonly label: string } = SuggestionChip>(
  input: HTMLTextAreaElement,
  options: CommandMenuOptions<T>
): { updateLabels(): void } {
  const name = options.name ?? 'command';
  const label = options.label ?? (() => t('sidepanel.commandMenu.label'));
  const match = options.match ?? ((value: string) => (value.startsWith('/') ? value.slice(1) : null));
  const doc = input.ownerDocument;
  const menu = doc.createElement('div');
  menu.id = `${name}-menu`;
  menu.className = 'wk-popover wk-command-menu';
  menu.popover = 'auto';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', label());
  menu.setAttribute('data-testid', `${name}-menu`);
  input.after(menu);

  let items: readonly T[] = [];
  let active = 0;

  const isOpen = (): boolean => menu.matches(':popover-open');

  const setActive = (next: number): void => {
    active = (next + items.length) % items.length;
    menu.querySelectorAll('[role="option"]').forEach((option, idx) => {
      option.setAttribute('aria-selected', String(idx === active));
    });
    input.setAttribute('aria-activedescendant', `${name}-menu-item-${active}`);
  };

  const run = (chip: T | undefined): void => {
    menu.hidePopover();
    if (chip) options.onRun(chip);
  };

  const onInput = async (): Promise<void> => {
    const typed = input.value;
    const query = match(typed)?.trim().toLowerCase() ?? null;
    const found = query === null ? [] : await options.getItems();
    if (input.value !== typed) return; // a newer keystroke owns the menu
    items = query === null ? [] : found.filter(chip => chip.label.toLowerCase().includes(query));
    if (items.length === 0) {
      if (isOpen()) menu.hidePopover();
      return;
    }
    menu.replaceChildren(
      ...items.map((chip, idx) => {
        const option = doc.createElement('div');
        option.id = `${name}-menu-item-${idx}`;
        option.className = 'wk-command-menu-item';
        option.setAttribute('role', 'option');
        option.setAttribute('data-testid', `${name}-menu-item`);
        option.textContent = chip.label;
        option.title = options.describe?.(chip) ?? '';
        // Keep focus in the composer so typing keeps filtering.
        option.addEventListener('pointerdown', event => event.preventDefault());
        option.addEventListener('click', () => run(chip));
        return option;
      })
    );
    if (!isOpen()) menu.showPopover();
    setActive(0);
  };

  // Capture phase: runs before the composer's own Enter/ArrowUp handling, which skips prevented events.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!isOpen() || event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(active + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      run(items[active]);
    }
  };

  menu.addEventListener('toggle', () => {
    if (isOpen()) {
      input.setAttribute('aria-controls', menu.id);
    } else {
      input.removeAttribute('aria-controls');
      input.removeAttribute('aria-activedescendant');
    }
  });
  input.addEventListener('input', () => void onInput());
  input.addEventListener('keydown', onKeyDown, { capture: true });

  return {
    updateLabels() {
      menu.setAttribute('aria-label', label());
    }
  };
}
