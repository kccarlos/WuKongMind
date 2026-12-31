// Voice bench: turns a "miss" file, exported by the iPhone app, into drafts of tasks. A miss is a turn that went wrong
// when somebody really used voice. The draft has their words and the page; what should have happened is left open, because
// only a person knows it. A draft is not a task: nothing plays or grades it. Whoever completes one writes a task file.
//
// The files hold somebody's own words and pages. They and their drafts stay in Extension/test-results/voice-misses/,
// which git ignores. Node runs cli.ts as it is, so this file imports nothing without its ending.

/** What can have gone wrong, as the app names it. */
export const CAUSES = ['misheard', 'no_reaction', 'wrong_action', 'slow', 'did_not_stop', 'wrong_answer', 'other'] as const;
export type Cause = (typeof CAUSES)[number];

export interface Draft {
  readonly status: 'draft';
  /** The turn it was made from. */
  readonly from: string;
  readonly at?: string;
  readonly build?: string;
  readonly cause: Cause | null;
  readonly page: { readonly url: string; readonly title: string };
  /** The user's words: what they corrected it to, else what was heard. */
  readonly says: string;
  /** What the voice model wrote down, when that was something else. */
  readonly misheardAs?: string;
  /** The recording next to the file, if there is one. */
  readonly audio?: string;
  /** What happened instead, for the person who completes it. */
  readonly happened: {
    readonly said: string;
    readonly calls: readonly string[];
    readonly agentSteps: readonly string[];
    readonly timing: Readonly<Record<string, number>>;
    readonly note?: string;
  };
  /** To fill in: the page at the end, what may not change, what has to be said. */
  readonly expected: null | Readonly<Record<string, unknown>>;
  readonly unchanged: null | readonly string[];
  readonly mustSay: null | readonly string[];
}

export interface MissFile {
  readonly drafts: readonly Draft[];
  /** Turns that nobody marked, by id. */
  readonly unmarked: readonly string[];
  /** Turns that cannot be used, and why. */
  readonly problems: readonly string[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
/** A name and how it ended, such as "browse_move (failed)". */
const step = ({ name, status, by }: Json): string =>
  `${text(name)} (${[text(status) || 'unknown', by === 'app' ? 'by the app' : ''].filter(Boolean).join(', ')})`;

/** Reads version 1 of the file. Fields it does not know are ignored. Throws when it is not such a file. */
export function readMisses(source: string): MissFile {
  let file: unknown;
  try {
    file = JSON.parse(source);
  } catch {
    throw new Error('this is not a JSON file');
  }
  if (!isObject(file) || file.version !== 1 || !Array.isArray(file.turns)) {
    throw new Error('this is not a miss file of version 1');
  }
  const drafts: Draft[] = [];
  const unmarked: string[] = [];
  const problems: string[] = [];
  file.turns.forEach((turn: unknown, i) => {
    const id = isObject(turn) ? text(turn.id) : '';
    if (!isObject(turn) || !id) {
      problems.push(`turn ${i + 1} has no id`);
      return;
    }
    const [heard, meant] = [text(turn.heard), text(turn.meant)];
    const cause = CAUSES.find(each => each === turn.cause) ?? (turn.cause ? 'other' : null);
    if (!cause && !meant) {
      unmarked.push(id);
      return;
    }
    const says = meant || heard;
    const page = isObject(turn.page) ? turn.page : {};
    if (!says) {
      problems.push(`turn ${id} has no words`);
      return;
    }
    const [note, at, build, audio] = [turn.note, turn.at, turn.build, turn.audio].map(text);
    const timing = Object.entries(isObject(turn.timing) ? turn.timing : {}).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number'
    );
    drafts.push({
      status: 'draft',
      from: id,
      ...(at ? { at } : {}),
      ...(build ? { build } : {}),
      cause,
      page: { url: text(page.url), title: text(page.title) },
      says,
      ...(meant && heard && meant !== heard ? { misheardAs: heard } : {}),
      // A file name and nothing else: it is looked for next to the miss file.
      ...(audio && /^[\w-]+\.wav$/.test(audio) ? { audio } : {}),
      happened: {
        said: text(turn.said),
        calls: objects(turn.calls).map(step),
        agentSteps: objects(turn.agentSteps).map(step),
        timing: Object.fromEntries(timing),
        ...(note ? { note } : {})
      },
      expected: null,
      unchanged: null,
      mustSay: null
    });
  });
  return { drafts, unmarked, problems };
}

/** What a person still has to fill in before a task can be written from it. */
export function openIn(draft: Draft): string[] {
  return (['expected', 'unchanged', 'mustSay'] as const).filter(field => draft[field] === null);
}
