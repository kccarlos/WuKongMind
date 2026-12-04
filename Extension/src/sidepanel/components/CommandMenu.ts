// `/` command menu: a listbox popover over the composer with the page's suggestions and common actions.
// Typing filters, ArrowUp/ArrowDown move, Enter runs the item like a click, Esc closes (native popover).
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t } from '@/shared/locales/i18n';
import type { SuggestionChip } from './SuggestionRow';

export interface CommandMenuOptions {
  readonly getItems: () => readonly SuggestionChip[];
  readonly onRun: (chip: SuggestionChip) => void;
}

export function mountCommandMenu(input: HTMLTextAreaElement, options: CommandMenuOptions): { updateLabels(): void } {
  const doc = input.ownerDocument;
  const menu = doc.createElement('div');
  menu.id = 'command-menu';
  menu.className = 'wk-popover wk-command-menu';
  menu.popover = 'auto';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', t('sidepanel.commandMenu.label'));
  menu.setAttribute('data-testid', 'command-menu');
  input.after(menu);

  let items: readonly SuggestionChip[] = [];
  let active = 0;

  const isOpen = (): boolean => menu.matches(':popover-open');

  const setActive = (next: number): void => {
    active = (next + items.length) % items.length;
    menu.querySelectorAll('[role="option"]').forEach((option, idx) => {
      option.setAttribute('aria-selected', String(idx === active));
    });
    input.setAttribute('aria-activedescendant', `command-menu-item-${active}`);
  };

  const run = (chip: SuggestionChip | undefined): void => {
    menu.hidePopover();
    if (chip) options.onRun(chip);
  };

  const onInput = (): void => {
    const query = input.value.startsWith('/') ? input.value.slice(1).trim().toLowerCase() : null;
    items = query === null ? [] : options.getItems().filter(chip => chip.label.toLowerCase().includes(query));
    if (items.length === 0) {
      if (isOpen()) menu.hidePopover();
      return;
    }
    menu.replaceChildren(
      ...items.map((chip, idx) => {
        const option = doc.createElement('div');
        option.id = `command-menu-item-${idx}`;
        option.className = 'wk-command-menu-item';
        option.setAttribute('role', 'option');
        option.setAttribute('data-testid', 'command-menu-item');
        option.textContent = chip.label;
        option.title = chip.prompt;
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
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', onKeyDown, { capture: true });

  return {
    updateLabels() {
      menu.setAttribute('aria-label', t('sidepanel.commandMenu.label'));
    }
  };
}
