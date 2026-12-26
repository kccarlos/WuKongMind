// Voice bench: all tasks, in order. Design and reasons are in README.md.
import type { Task } from '../core/task';
import { mailLabel } from './t01-mail-label';
import { milkTea } from './t02-milk-tea';
import { quietNights } from './t03-quiet-nights';
import { concertPage } from './t04-concert-page';
import { darkPage } from './t05-dark-page';
import { hideSidebar } from './t06-hide-sidebar';
import { returnDays } from './t07-return-days';
import { lastSuccess } from './t08-last-success';
import { eyesFreeTea } from './t09-eyes-free-tea';
import { flightDate } from './t10-flight-date';
import { findPolicy } from './t11-find-policy';
import { lastReturnDay } from './t12-last-return-day';
import { hackerNews } from './t13-hacker-news';

export const TASKS: readonly Task[] = [
  mailLabel,
  milkTea,
  quietNights,
  concertPage,
  darkPage,
  hideSidebar,
  returnDays,
  lastSuccess,
  eyesFreeTea,
  flightDate,
  findPolicy,
  lastReturnDay,
  hackerNews
].filter(task => task.variants.length > 0);
