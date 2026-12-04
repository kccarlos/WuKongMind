// The plain words of an Ask card ("Type “Ada” into “Full name”"), shared by the side panel and the background, which
// uses the English words for the audit log. Element names and typed values come from the page or the model, so they
// are cleaned here: no control, bidi or zero-width characters, cut by code points.

import { t } from '@/shared/locales/i18n';
import type { SupportedLocale } from '@/shared/locales/i18n';
import type { ConfirmationAction } from '@/shared/types/agent';

export { cleanLabelText } from './clean-label-text';

const ROLES: ReadonlySet<string> = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'focus']);

export interface ActionPart {
  readonly text: string;
  /** Page- or model-supplied text: shown isolated (<bdi>) so right-to-left text cannot reorder the words around it. */
  readonly isolated: boolean;
}

export function actionParts(action: ConfirmationAction, locale?: SupportedLocale): ActionPart[] {
  const named = action.name
    ? t('confirm.target.named', { name: action.name }, locale)
    : action.verb === 'press_key' && !action.role
      ? ''
      : t(`confirm.role.${ROLES.has(action.role ?? '') ? action.role : 'element'}`, undefined, locale);
  const key = action.verb === 'press_key' && named ? 'confirm.do.press_key_on' : `confirm.do.${action.verb}`;
  const template = t(key, { target: '\uE000', value: '\uE001' }, locale);
  return template
    .split(/([\uE000\uE001])/)
    .filter(Boolean)
    .map(piece =>
      piece === '\uE000'
        ? { text: named, isolated: true }
        : piece === '\uE001'
          ? { text: action.value ?? '', isolated: true }
          : { text: piece, isolated: false }
    );
}

export const actionTitle = (action: ConfirmationAction, locale?: SupportedLocale): string =>
  actionParts(action, locale)
    .map(part => part.text)
    .join('');
