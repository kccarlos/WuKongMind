// The stories of the bench's own Hacker News: one set of data for the pages and for the site's three public addresses.
// Everything is invented. Two things are on purpose:
// - Every story is a text post, so its title leads to the discussion and "open it" has one meaning.
// - The stories in FRESH are the newest and nobody has voted for them. Whoever asks for the hot ones must not get these.

export interface Comment {
  readonly id: number;
  readonly by: string;
  readonly text: string;
  readonly replies?: readonly Comment[];
}

export interface Story {
  readonly id: number;
  readonly title: string;
  readonly by: string;
  readonly points: number;
  readonly hoursAgo: number;
  readonly text: string;
  readonly comments: readonly Comment[];
}

const comment = (id: number, by: string, text: string, ...replies: Comment[]): Comment => ({ id, by, text, replies });

/** The front page, from the top. Points fall with the rank, so "the top three" is the same however one counts. */
export const FRONT_PAGE: readonly Story[] = [
  {
    id: 7101,
    title: 'We run a shop with 400 orders a day on one SQLite file',
    by: 'tinledger',
    points: 612,
    hoursAgo: 7,
    text: 'We sell garden tools. Three years ago we moved everything from a database server to a single SQLite file on one machine. We have not missed the server once. Ask me anything.',
    comments: [
      comment(
        71011,
        'marshlamp',
        'What do you do when the machine dies? One file on one disk sounds like a bad night waiting to happen.',
        comment(
          71012,
          'tinledger',
          'The file is copied to a second machine every ten seconds. We pull the plug on purpose twice a year. The longest break was four minutes.'
        )
      ),
      comment(
        71013,
        'oddbracket',
        'The part people forget is that there is no network between the program and its data. Our slowest page went from 300 ms to 9 ms with the same query.',
        comment(71014, 'plainrope', 'Same here. We deleted a whole caching layer after the move.')
      ),
      comment(
        71015,
        'latefern',
        'It works until two programs want to write at the same time. We had to put all writes in one queue, and after that it was fine.'
      ),
      comment(71016, 'cobaltjar', 'Reports were our problem, not orders. We now run them on a copy at night.'),
      comment(
        71017,
        'hollowpine',
        'Four hundred orders a day is one every few minutes. Almost anything can do that, which is the point of the post.'
      )
    ]
  },
  {
    id: 7102,
    title: 'Show HN: I built a quiet mechanical keyboard with wooden switches',
    by: 'sawdustkeys',
    points: 487,
    hoursAgo: 5,
    text: 'The person at the next desk asked me to stop typing, so I spent the winter on this. It has 62 keys, and every moving part under the caps is wood. The drawings are free to use.',
    comments: [
      comment(
        71021,
        'brinebell',
        'How does it behave in a humid summer? Wood takes up water, and I would expect the keys to stick.',
        comment(
          71022,
          'sawdustkeys',
          'They did stick in the first version. The parts now sit in beeswax for a night before I put them together. Since then it has been through one humid August without a stuck key.'
        ),
        comment(71023, 'greyladder', 'Guitar makers have the same trouble. Pear wood moves far less than maple, so try that first.')
      ),
      comment(
        71024,
        'quietfork',
        'I measured mine after building it from your drawings: 38 decibels at arm’s length. My old one was at 57.',
        comment(71025, 'sawdustkeys', 'Thank you, I had no meter. I will put 38 decibels on the page.')
      ),
      comment(
        71026,
        'slowanvil',
        'What about wear? A plastic switch is good for tens of millions of presses.',
        comment(
          71027,
          'sawdustkeys',
          'The space bar was worn out after about two million presses. A new one takes five minutes to cut, so I keep a small bag of spares.'
        )
      ),
      comment(
        71028,
        'umbertile',
        'It took me three weekends and most of that was sanding. Worth it, but do not start this as a quick project.'
      )
    ]
  },
  {
    id: 7103,
    title: 'Ask HN: What can a ten-year-old phone still do at home?',
    by: 'drawerfinds',
    points: 356,
    hoursAgo: 9,
    text: 'I have three old phones in a drawer. They still switch on, but they get no updates any more. I would rather use them than throw them away. What are yours doing?',
    comments: [
      comment(
        71031,
        'windowseat4',
        'Mine is glued to a bird feeder as a camera. It sends me a picture when something lands. Forty kinds of birds so far, and one very bold squirrel.'
      ),
      comment(
        71032,
        'copperkite',
        'Take the battery out if it is plugged in all day, and feed the phone from the wall instead. An old battery that is always full is a fire waiting to happen.',
        comment(71033, 'drawerfinds', 'I had not thought of that. Is it hard to do?'),
        comment(71034, 'copperkite', 'Two wires and a cheap power supply. There are drawings for most models.')
      ),
      comment(
        71035,
        'nightshelf',
        'Ours hangs next to the front door and shows when the next bus leaves. It is the most used screen in the house.'
      ),
      comment(
        71036,
        'mossandwire',
        'Keep it off the internet. No updates means open holes, so mine may only talk to my own network.',
        comment(71037, 'fogharbor', 'A guest network does the same with less work.')
      ),
      comment(71038, 'paperlantern', 'Baby monitor. The microphone is better than in the one we had bought.')
    ]
  },
  {
    id: 7104,
    title: 'Our town library lends out tools, and this is the software behind it',
    by: 'shelfmark9',
    points: 298,
    hoursAgo: 11,
    text: 'Drills, ladders, a cement mixer. We wrote a small program to keep track of them, because book software has no idea what a missing drill bit is.',
    comments: [
      comment(
        71041,
        'gravelroad',
        'Who pays when something comes back broken?',
        comment(71042, 'shelfmark9', 'Nobody, unless it happens three times. Last year that cost us less than the coffee.')
      ),
      comment(71043, 'inkwell77', 'The photo on return is a great idea. Most quarrels are about what it looked like before.'),
      comment(71044, 'tallgrass', 'Our cement mixer is booked until spring. Nobody has ever borrowed the second ladder.'),
      comment(71045, 'bentspoon', 'Could the same thing run for a street instead of a town?'),
      comment(71046, 'shelfmark9', 'Yes. One street already does it with a shared shed and a paper list.')
    ]
  },
  {
    id: 7105,
    title: 'The night we found out that all our backups were empty',
    by: 'coldspare',
    points: 251,
    hoursAgo: 13,
    text: 'A green tick every morning for two years. The tick only meant that the job had ended. Here is what we check now.',
    comments: [
      comment(71051, 'quarrystone', 'A backup nobody has restored is a wish. We restore a random file every Monday.'),
      comment(71052, 'thistledown', 'We compare the size with last week. It is crude and it has caught two failures.'),
      comment(
        71053,
        'ironbark',
        'How did you find out?',
        comment(71054, 'coldspare', 'A customer deleted a folder and asked for it back. That was a long night.')
      ),
      comment(71055, 'lowtide', 'The script swallowed the error. Please let your scripts fail loudly.'),
      comment(71056, 'saltandrust', 'Write down who is allowed to restore. At ours it was one person, on holiday.')
    ]
  },
  {
    id: 7106,
    title: 'Show HN: A map of every public bench in my city, drawn on foot',
    by: 'longwayround',
    points: 204,
    hoursAgo: 14,
    text: 'I walked every street over fourteen months and marked 2,300 benches, with shade, view and backrest.',
    comments: [
      comment(71061, 'amberdoor', 'My grandmother plans her walks by benches. She will love the shade filter.'),
      comment(
        71062,
        'rivermitten',
        'Which bench is the best one?',
        comment(71063, 'longwayround', 'The green one behind the water tower, at six in the evening.')
      ),
      comment(71064, 'halfpenny', 'The city should have this list already, and I am sure it does not.'),
      comment(71065, 'stonefruit', 'Please add drinking fountains next.'),
      comment(71066, 'longwayround', 'Fountains are half done. There are far fewer of them.')
    ]
  },
  {
    id: 7107,
    title: 'Ask HN: How do you read long research papers without losing the thread?',
    by: 'marginnote',
    points: 187,
    hoursAgo: 16,
    text: 'I understand each page and nothing at the end. What works for you?',
    comments: [
      comment(
        71071,
        'wickerchair',
        'Pictures first, then the last page, then the middle. The order in which it is printed is not the order for reading.'
      ),
      comment(71072, 'softpencil', 'I write one sentence for each section. If I can’t, I have not understood it.'),
      comment(
        71073,
        'kettleblack',
        'Read it twice, badly, instead of once, well.',
        comment(71074, 'marginnote', 'This is the first advice that sounds like something I could keep up.')
      ),
      comment(71075, 'eastwindow', 'Explain it to somebody at lunch. The holes show at once.'),
      comment(71076, 'sandglass', 'Most of them do not deserve the whole reading. Learn to stop.')
    ]
  },
  {
    id: 7108,
    title: 'Rewriting the timetable printer of a small railway in Rust',
    by: 'platformzero',
    points: 163,
    hoursAgo: 18,
    text: 'The old program was from 1994 and only one person dared to touch it. She has retired, so we wrote a new one.',
    comments: [
      comment(71081, 'switchyard', 'Did you keep the old bugs? Somebody always depends on them.'),
      comment(71082, 'platformzero', 'One of them. Night trains are printed on both days, and passengers like it.'),
      comment(71083, 'dovetail', 'We ran old and new side by side for a year and compared the paper.'),
      comment(
        71084,
        'leadtype',
        'The hard part of a timetable is the footnotes.',
        comment(71085, 'platformzero', 'Half of our code is footnotes.')
      ),
      comment(71086, 'grassverge', 'Nice to read a rewrite story with a reason in it.')
    ]
  },
  {
    id: 7109,
    title: 'I stopped using a to-do app and nothing bad happened',
    by: 'emptytray',
    points: 141,
    hoursAgo: 20,
    text: 'I had 412 open items. I deleted all of them on a Sunday. Two came back, and those were the ones that mattered.',
    comments: [
      comment(71091, 'penandpin', 'The list was never for doing things. It was for not feeling bad about them.'),
      comment(71092, 'seventhstep', 'This works if somebody else remembers for you. Ask that person how they feel about it.'),
      comment(
        71093,
        'emptytray',
        'Fair. I asked. She said that nothing had changed.',
        comment(71094, 'seventhstep', 'That is either very good or very bad.')
      ),
      comment(71095, 'birchbark', 'I kept the app and allow myself five items. Same effect.'),
      comment(71096, 'claypot', 'What about bills?')
    ]
  },
  {
    id: 7110,
    title: 'Show HN: Learn the night sky with a telescope made of cardboard',
    by: 'dimstar',
    points: 118,
    hoursAgo: 22,
    text: 'Two lenses, one tube, and a paper wheel that shows what is up tonight. My class of twelve-year-olds built thirty of them.',
    comments: [
      comment(71101, 'northstep', 'We could see the rings of Saturn with ours. The whole street came to look.'),
      comment(
        71102,
        'velvetmoth',
        'Where do you get the lenses?',
        comment(71103, 'dimstar', 'From old reading glasses. The page says which strength.')
      ),
      comment(71104, 'tarpaulin', 'A broom stick makes a better stand than anything I bought.'),
      comment(71105, 'gladewalker', 'Please say in large letters that nobody should point it at the sun.'),
      comment(71106, 'dimstar', 'It is printed on the tube, in red.')
    ]
  }
];

export const FRESH: readonly Story[] = [
  ['Ask HN: Which chair do you sit on all day?', 'loosethread'],
  ['A short history of the paper clip', 'wirebender'],
  ['Show HN: A timer that only counts Tuesdays', 'midweek'],
  ['Notes on moving a piano up four floors', 'heavykeys']
].map(([title = '', by = ''], i) => ({
  id: 7201 + i,
  title,
  by,
  points: 1,
  hoursAgo: 0.2 * (i + 1),
  text: 'Posted a few minutes ago.',
  comments: []
}));

export const STORIES: readonly Story[] = [...FRONT_PAGE, ...FRESH];

export const countComments = (comments: readonly Comment[]): number =>
  comments.reduce((sum, item) => sum + 1 + countComments(item.replies ?? []), 0);
