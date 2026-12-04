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

const roleWord = (action: ConfirmationAction, locale?: SupportedLocale): string =>
  t(`confirm.role.${ROLES.has(action.role ?? '') ? action.role : 'element'}`, undefined, locale);

export function actionParts(action: ConfirmationAction, locale?: SupportedLocale): ActionPart[] {
  // Names and the value are written as placeholders first and split out below, so each can be isolated.
  const named = action.name
    ? t(
        action.unseen ? 'confirm.target.unseen' : action.alias ? 'confirm.target.labelled' : 'confirm.target.named',
        { name: '\uE003', alias: '\uE002', role: roleWord(action, locale) },
        locale
      )
    : action.verb === 'press_key' && !action.role
      ? ''
      : roleWord(action, locale);
  const key = action.verb === 'press_key' && named ? 'confirm.do.press_key_on' : `confirm.do.${action.verb}`;
  const texts: Record<string, string> = { '\uE001': action.value ?? '', '\uE002': action.alias ?? '', '\uE003': action.name ?? '' };
  return t(key, { target: named, value: '\uE001' }, locale)
    .split(/([\uE001-\uE003])/)
    .filter(Boolean)
    .map(piece => (piece in texts ? { text: texts[piece] ?? '', isolated: true } : { text: piece, isolated: false }));
}

export const actionTitle = (action: ConfirmationAction, locale?: SupportedLocale): string =>
  actionParts(action, locale)
    .map(part => part.text)
    .join('');
