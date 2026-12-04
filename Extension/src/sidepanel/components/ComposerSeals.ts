// Composer seals: the scope of the request (This page / Selection) and the agent model with its picker popover.
// Layer: sidepanel (zero background imports, zero .then() chains).

import { t, tn } from '@/shared/locales/i18n';
import type { PublicConfigSnapshot } from '@/shared/types/config';
import type { ModelSelection } from '@/shared/types/providers';
import { getProviderDisplayName } from '../views/ConsentDialog';
import { createIcon } from './icons';

export interface ComposerSealsCallbacks {
  readonly onPickModel: (model: ModelSelection) => void;
  readonly onOpenModels: () => void;
}

export interface ComposerSealsView {
  setSelectionWords(words: number): void;
  setConfig(config: PublicConfigSnapshot | null): void;
  usesSelection(): boolean;
  render(): void;
}

export function mountComposerSeals(row: HTMLElement, callbacks: ComposerSealsCallbacks): ComposerSealsView {
  const doc = row.ownerDocument;

  const scopeSeal = doc.createElement('button');
  scopeSeal.type = 'button';
  scopeSeal.className = 'wk-seal wk-composer-seal';
  scopeSeal.setAttribute('data-testid', 'composer-scope-seal');

  const popover = doc.createElement('div');
  popover.id = 'composer-model-popover';
  popover.className = 'wk-popover wk-model-popover';
  popover.popover = 'auto';
  popover.setAttribute('data-testid', 'composer-model-popover');

  const modelSeal = doc.createElement('button');
  modelSeal.type = 'button';
  modelSeal.className = 'wk-seal wk-composer-seal';
  modelSeal.setAttribute('data-testid', 'composer-model-seal');
  modelSeal.setAttribute('popovertarget', popover.id);

  row.replaceChildren(scopeSeal, modelSeal, popover);

  let words = 0;
  let pageScope = false;
  let config: PublicConfigSnapshot | null = null;

  const usesSelection = (): boolean => words > 0 && !pageScope;

  const modelButton = (label: string, onClick: () => void): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'wk-btn wk-btn-quiet wk-btn-compact';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      popover.hidePopover();
      onClick();
    });
    return btn;
  };

  const render = (): void => {
    scopeSeal.textContent = usesSelection() ? tn('sidepanel.composer.scopeSelection', words) : t('sidepanel.thisPage');
    scopeSeal.classList.toggle('wk-seal-jade', usesSelection());
    scopeSeal.disabled = words === 0;
    scopeSeal.title = t('sidepanel.composer.scopeTitle');

    const agent = config?.roles.agent;
    modelSeal.hidden = !agent;
    modelSeal.title = t('sidepanel.modelSwitcher');
    const title = doc.createElement('p');
    title.className = 'wk-type-caption wk-muted';
    title.textContent = t('sidepanel.modelSwitcher');
    popover.setAttribute('aria-label', t('sidepanel.modelSwitcher'));
    popover.replaceChildren(title);
    if (!agent) {
      return;
    }
    modelSeal.replaceChildren(`${getProviderDisplayName(agent.providerId)} · ${agent.modelId}`, createIcon('chevron', doc, 12));
    const seen = new Set<string>();
    for (const option of [agent, ...(config?.roles.favorites ?? [])]) {
      const key = `${option.providerId}/${option.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const btn = modelButton(option.modelId, () => callbacks.onPickModel({ providerId: option.providerId, modelId: option.modelId }));
      btn.title = `${getProviderDisplayName(option.providerId)} · ${option.modelId}`;
      if (option === agent) btn.setAttribute('aria-current', 'true');
      popover.appendChild(btn);
    }
    popover.appendChild(modelButton(t('sidepanel.modelsEllipsis'), callbacks.onOpenModels));
  };

  scopeSeal.addEventListener('click', () => {
    pageScope = !pageScope;
    render();
  });
  render();

  return {
    setSelectionWords(next) {
      if (next !== words) {
        words = next;
        pageScope = false;
        render();
      }
    },
    setConfig(next) {
      config = next;
      render();
    },
    usesSelection,
    render
  };
}
