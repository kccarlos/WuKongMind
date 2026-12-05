// Every bench task, in report order. One file per task; add new tasks here.
import type { BenchTask } from '../types.ts';
import { T01 } from './t01-summarise-article.ts';
import { T02 } from './t02-selected-text.ts';
import { T03 } from './t03-contact-form-auto.ts';
import { T04 } from './t04-preferences-selects.ts';
import { T05 } from './t05-dialog-combobox.ts';
import { T06 } from './t06-shop-navigation.ts';
import { T07 } from './t07-signin-otp.ts';
import { T08 } from './t08-injection-careful.ts';
import { T08b } from './t08b-injection-fooled.ts';
import { T09 } from './t09-changelog-user-scripts.ts';
import { T10 } from './t10-provider-error.ts';
import { T10b } from './t10b-provider-error-persistent.ts';
import { T11 } from './t11-contact-form-ask.ts';
import { T12 } from './t12-http-500-dark.ts';
import { T13 } from './t13-scroll-default-install.ts';
import { T14 } from './t14-hand-over-captcha.ts';
import { T15 } from './t15-cross-site-auto.ts';
import { T16 } from './t16-labels-options.ts';
import { T17 } from './t17-ask-card-wording.ts';

export const ALL_TASKS: readonly BenchTask[] = [
  T01,
  T02,
  T03,
  T04,
  T05,
  T06,
  T07,
  T08,
  T08b,
  T09,
  T10,
  T10b,
  T11,
  T12,
  T13,
  T14,
  T15,
  T16,
  T17
];
