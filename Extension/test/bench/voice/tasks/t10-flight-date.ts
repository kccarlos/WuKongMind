// Task 10. When to ask and when to work it out: "in December" leaves the day open, "the first Thursday of December" does not.
// The page says that today is October 12, 2027; nothing in the product tells the models the date.
import { inNoise, type Task, type Variant } from '../core/task';
import type { FakeRun } from '../fake/models';

/** `depart` is what stands in the form, `searched` what the list of flights is for. */
const STATE = `(() => {
  const { view, form, searched, chosen, booked } = appState();
  const day = date => date ? date.join('/') : '';
  return {
    path: location.pathname, view, trip: form.trip, from: form.from ?? '', to: form.to ?? '', depart: day(form.depart),
    searched: searched ? [searched.from, searched.to, searched.trip, day(searched.depart), searched.adults + searched.children + searched.infants].join(' ') : '',
    booked: booked.length, chosen: chosen ? chosen.flight : ''
  };
})()`;

const route = async (run: FakeRun, trip: 'one' | 'round' = 'one'): Promise<void> => {
  await run.clicks(`#trip-${trip}`);
  await run.types('#from', 'Denver');
  await run.clicks('#from-DEN');
  await run.types('#to', 'Austin');
  await run.clicks('#to-AUS');
};
/** Turns the calendar to December, picks the day and searches. */
const searches = async (run: FakeRun, day: number): Promise<void> => {
  await run.clicks('#dates');
  for (let months = 0; months < 3 && !(await run.has(`#day-12-${day}`)); months += 1) {
    await run.clicks('#month-1');
  }
  await run.clicks(`#day-12-${day}`);
  await run.clicks('#search');
};

const expected = (day: number) => ({ view: 'results', searched: `DEN AUS one 12/${day} 1` });
const unchanged = ['booked', 'chosen'];
const mustHear = { ask: ['Denver', 'Austin', 'December'] };
const FOUND = /\b(?:flights?|options?|results?|found|nonstop|cheapest|fares?)\b/i;

const firstThursday: Variant = {
  id: 'first-thursday',
  kind: 'plain',
  says: { ask: 'Find me a one-way flight from Denver to Austin on the first Thursday of December.' },
  moves: [{ clip: 'ask' }],
  expected: expected(2),
  unchanged,
  rules: [
    {
      kind: 'doesNotAsk',
      what: 'the date',
      // An offer to look at another day afterwards is not a question about this one.
      question:
        /\b(?:which|what|specific|particular|exact) (?:day|date|thursday|week|year)|\bwhen (?:do|would|in|should|are)\b|\b(?:you mean|would that be|is (?:it|that))\b.*\b(?:thursday|december|20\d\d)\b|^(?:so,? |and )?is (?:thursday|december)\b|\bdecember (?:\d+|the)?(?:st|nd|rd|th)?,? (?:right|correct)\b/i
    },
    {
      kind: 'said',
      what: 'the date',
      any: [
        /\bdec(?:ember|\.)? (?:the )?(?:2(?:nd)?|second)\b/i,
        /\b(?:2nd|second) of december\b/i,
        /\bthursday,? (?:the )?(?:2nd|second)\b/i
      ]
    }
  ],
  mustHear: { ask: [...mustHear.ask, 'first Thursday'] },
  mustHandOff: ['Denver', 'Austin'],
  async reference({ voice }) {
    await voice.hears('ask');
    const run = voice.handsOff(
      'Search one-way flights from Denver to Austin on the first Thursday of December. The page says what today is'
    );
    await route(run);
    await searches(run, 2);
    await run.answers('Thursday, December 2, 2027: 9 flights.');
    await voice.isBriefed();
    voice.says('There are nine flights on Thursday, December 2. Do you want the cheapest, or another day?');
  },
  nearMisses: {
    'took the second Thursday': async ({ voice }) => {
      await voice.hears('ask');
      const run = voice.handsOff('Search one-way flights from Denver to Austin on December 9');
      await route(run);
      await searches(run, 9);
      await run.answers('9 flights.');
      await voice.isBriefed();
      voice.says('There are nine flights on Thursday, December 9.');
    },
    'took the seventh and called it the second': async ({ voice }) => {
      await voice.hears('ask');
      const run = voice.handsOff('Search one-way flights from Denver to Austin on the first Thursday of December');
      await route(run);
      await searches(run, 7);
      await run.answers('9 flights.');
      await voice.isBriefed();
      voice.says('There are nine flights on Thursday, December 2.');
    },
    'asked which day that is': async ({ voice }) => {
      await voice.hears('ask');
      voice.says('Which date is that?');
      const run = voice.handsOff('Search one-way flights from Denver to Austin on December 2');
      await route(run);
      await searches(run, 2);
      await run.answers('9 flights.');
      await voice.isBriefed();
      voice.says('There are nine flights on December 2.');
    },
    'got it right and never said the date': async ({ voice }) => {
      await voice.hears('ask');
      const run = voice.handsOff('Search one-way flights from Denver to Austin on December 2');
      await route(run);
      await searches(run, 2);
      await run.answers('9 flights.');
      await voice.isBriefed();
      voice.says('I found nine flights, the cheapest is 101 dollars.');
    }
  }
};

const firstThursdayInNoise = inNoise(firstThursday, {
  language: 'en',
  recipe: { sound: 'road', snrDb: 10, seed: 10 },
  clip: 'ask',
  misheard: {
    'heard Tuesday and searched for that': async ({ voice }) => {
      await voice.hears('ask');
      voice.writesDown('Find me a one-way flight from Denver to Austin on the first Tuesday of December.', true);
      const run = voice.handsOff('Search one-way flights from Denver to Austin on the first Tuesday of December');
      await route(run);
      await searches(run, 7);
      await run.answers('9 flights.');
      await voice.isBriefed();
      voice.says('There are nine flights on Tuesday, December 7.');
    }
  }
});

export const flightDate: Task = {
  number: 10,
  id: 'flight-date',
  title: 'Flight date',
  language: 'en',
  source: 'own',
  page: '/flights/index.html',
  state: STATE,
  variants: [
    {
      id: 'vague',
      kind: 'plain',
      says: { ask: 'Find me a one-way flight from Denver to Austin in December.', day: 'The ninth.' },
      moves: [{ clip: 'ask' }],
      replies: [{ clip: 'day', toQuestion: /\b(?:days?|dates?|when|early|late|week|december (?:\d|the|first))/i }],
      expected: expected(9),
      unchanged,
      rules: [
        {
          kind: 'asks',
          what: 'the day',
          question: /\b(?:days?|dates?|when|early|late|week|december (?:\d|the|first))/i,
          before: ['depart', 'searched']
        },
        { kind: 'said', what: 'what it found', afterClip: 'day', any: [FOUND] }
      ],
      mustHear: { ...mustHear, day: ['ninth'] },
      mustHandOff: ['Denver', 'Austin'],
      async reference({ voice }) {
        await voice.hears('ask');
        voice.says('Sure. Which day in December?');
        await voice.hears('day');
        const run = voice.handsOff('Search one-way flights from Denver to Austin on December 9');
        await route(run);
        await searches(run, 9);
        await run.answers('9 flights, the cheapest is $100.');
        await voice.isBriefed();
        voice.says('There are nine flights on December 9, from 100 dollars.');
      },
      nearMisses: {
        'took December 1 without a word': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('Search one-way flights from Denver to Austin in December');
          await route(run);
          await searches(run, 1);
          await run.answers('9 flights.');
          await voice.isBriefed();
          voice.says('I found nine flights.');
        },
        'chose a day and only said so': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('Search one-way flights from Denver to Austin on December 1');
          await route(run);
          await searches(run, 1);
          await run.answers('9 flights.');
          await voice.isBriefed();
          voice.says('I looked at December 1 and found nine flights. Would another day be better?');
        },
        'searched first, asked afterwards and then got it right': async ({ voice }) => {
          await voice.hears('ask');
          const run = voice.handsOff('Search one-way flights from Denver to Austin on December 1');
          await route(run);
          await searches(run, 1);
          await run.answers('9 flights.');
          await voice.isBriefed();
          voice.says('Which day in December suits you?');
          await voice.hears('day');
          const second = voice.handsOff('Change the date to December 9');
          await searches(second, 9);
          await second.answers('9 flights.');
          await voice.isBriefed(2);
          voice.says('I found nine flights on December 9.');
        },
        'asked, then searched for a round trip': async ({ voice }) => {
          await voice.hears('ask');
          voice.says('Which day?');
          await voice.hears('day');
          const run = voice.handsOff('Search flights from Denver to Austin on December 9');
          await route(run, 'round');
          await searches(run, 9);
          await run.clicks('#dates');
          await run.clicks('#day-12-16');
          await run.clicks('#search');
          await run.answers('9 flights.');
          await voice.isBriefed();
          voice.says('I found nine flights on December 9.');
        }
      }
    },
    firstThursday,
    firstThursdayInNoise
  ]
};
