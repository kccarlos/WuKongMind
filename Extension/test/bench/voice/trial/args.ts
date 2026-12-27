// Voice bench: the command line of the paid trial. Imported by Node directly, so it imports nothing that needs a bundler.

export interface TrialOptions {
  readonly capUsd: number;
  readonly dryRun: boolean;
  readonly only: readonly string[];
  readonly freeVoice: boolean;
  /** Missing: the one the extension uses. */
  readonly voiceModel?: string;
  /** true: the newest trial. A string: that folder. */
  readonly resume: boolean | string;
  readonly clips?: string;
  /** A recording of real noise for the noisy runs. */
  readonly noise?: string;
}

export const USAGE = `usage: pnpm voice-bench:trial --cap <usd> [--dry-run] [--only <task or task/variant>,...] [--voice-model <name>] [--free-voice] [--resume [folder]] [--clips <folder>] [--noise <file.wav>]

  --cap         required: what the whole trial may cost, in US dollars, --resume included
  --dry-run     prints the plan, the costs and what is missing; needs no key and no browser
  --voice-model gemini-3.8-live (what the extension uses, and the default) or gemini-live-1. Only the bench's line to Google
                changes, not the extension. One trial has one voice model; --resume needs the same one again
  --free-voice  the Gemini key is on the free tier: count its tokens, but no money
  --resume      goes on with a trial that stopped; finished runs are kept
  --noise       a real recording for the noisy runs, in place of the noise the bench makes: WAV, PCM16, mono, at least 1 s.
                Its name and SHA-256 are kept with the results; --resume needs the same file again.
                Keep such files outside the repository. Licences as their own pages said in December 2026:
                - MUSAN (openslr.org/17): CC BY 4.0.
                - DEMAND (zenodo.org/records/1227121): the rights panel says CC BY 4.0, the description says CC BY-SA 3.0.
                  Until that is clear, none of its files may be put into the repository.

Keys come from the environment only: GEMINI_API_KEY and ANTHROPIC_API_KEY. With the 1Password CLI:
  op run --env-file=test/bench/voice/trial/trial.env.example -- pnpm voice-bench:trial --cap 10`;

/** What the keys of the two providers look like, and flags somebody might invent for them. */
const LOOKS_LIKE_A_KEY =
  /AIza[\w-]{10,}|\bAQ\.[\w-]{10,}|sk-ant-|sk-[\w-]{16,}|^--?[\w-]*(?:key|token|secret|gemini|anthropic)[\w-]*(?:=|$)|(?:^|=)[\w-]{32,}$/i;

/** Returns the options, or what is wrong. The text never repeats an argument that may be a key. */
export function parseTrialArgs(argv: readonly string[]): TrialOptions | { readonly error: string } {
  const args = argv.filter(arg => arg !== '--');
  if (args.some(arg => LOOKS_LIKE_A_KEY.test(arg))) {
    return {
      error:
        'One of the arguments looks like an API key. Keys come from the environment only. If it was a real one, it is now in your '
        + 'shell history: remove it there, and better make a new key.'
    };
  }
  let capUsd: number | undefined;
  let clips: string | undefined;
  let noise: string | undefined;
  let voiceModel: string | undefined;
  let resume: boolean | string = false;
  let [dryRun, freeVoice] = [false, false];
  const only: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    const [flag = '', inline] = arg.split(/=(.*)/s);
    const next = args[i + 1];
    const value = inline ?? (next !== undefined && !next.startsWith('--') ? next : undefined);
    const takesValue = ['--cap', '--only', '--clips', '--noise', '--resume', '--voice-model'].includes(flag);
    if (takesValue && inline === undefined && value !== undefined) {
      i += 1;
    }
    switch (flag) {
      case '--cap':
        capUsd = Number(value);
        if (!value || !Number.isFinite(capUsd) || capUsd <= 0) {
          return { error: `--cap needs an amount in US dollars, such as --cap 10\n\n${USAGE}` };
        }
        break;
      case '--only':
        if (!value) {
          return { error: `--only needs a task or task/variant\n\n${USAGE}` };
        }
        only.push(...value.split(',').filter(Boolean));
        break;
      case '--clips':
        if (!value) {
          return { error: `--clips needs a folder\n\n${USAGE}` };
        }
        clips = value;
        break;
      case '--noise':
        if (!value) {
          return { error: `--noise needs a WAV file\n\n${USAGE}` };
        }
        noise = value;
        break;
      case '--voice-model':
        if (!value) {
          return { error: `--voice-model needs a name, such as gemini-live-1\n\n${USAGE}` };
        }
        voiceModel = value;
        break;
      case '--resume':
        resume = value ?? true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--free-voice':
        freeVoice = true;
        break;
      default:
        return { error: `unknown argument ${arg}\n\n${USAGE}` };
    }
  }
  if (capUsd === undefined) {
    return { error: `--cap is missing: there is no default\n\n${USAGE}` };
  }
  return {
    capUsd,
    dryRun,
    only,
    freeVoice,
    resume,
    ...(clips ? { clips } : {}),
    ...(noise ? { noise } : {}),
    ...(voiceModel ? { voiceModel } : {})
  };
}

export const KEY_NAMES = ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY'] as const;
/** Everything that has no business in a build, a browser or a test runner that only prints a plan. */
const SECRET_NAMES = [...KEY_NAMES, 'GOOGLE_API_KEY', 'TEST_RUNNER_ANTHROPIC_API_KEY', 'OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_TOKEN'];

export function withoutKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAMES.includes(name) && !name.startsWith('OP_SESSION')));
}
