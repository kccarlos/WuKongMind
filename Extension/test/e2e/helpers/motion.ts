import type { Page } from 'playwright/test';

/** Properties the keyframes that currently apply to `name` set, e.g. ['opacity'] (media rules that do not match are skipped). */
export const keyframeProperties = (page: Page, name: string): Promise<string[]> =>
  page.evaluate(wanted => {
    let found: string[] = [];
    const walk = (rules: CSSRuleList): void => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSKeyframesRule) {
          if (rule.name === wanted) {
            found = [...new Set(Array.from(rule.cssRules).flatMap(frame => Array.from((frame as CSSKeyframeRule).style)))];
          }
        } else if (rule instanceof CSSMediaRule) {
          if (matchMedia(rule.conditionText).matches) walk(rule.cssRules);
        } else if ('cssRules' in rule) {
          walk((rule as CSSGroupingRule).cssRules);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
    return found;
  }, name);
