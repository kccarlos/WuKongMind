// Voice bench: the two keys of the paid trial.
import { withoutKeys } from './args';
import type { Keys } from './live-run';

const REMOVED = '[secret removed]';

/** Takes the keys out of `env`, so that no program started later inherits them, and returns a filter for all output. */
export function takeKeys(env: NodeJS.ProcessEnv): { readonly keys: Keys | undefined; readonly scrub: (text: string) => string } {
  const [gemini, anthropic] = [env.GEMINI_API_KEY?.trim(), env.ANTHROPIC_API_KEY?.trim()];
  const safe = withoutKeys(env);
  const secrets: string[] = [];
  for (const name of Object.keys(env)) {
    if (!(name in safe)) {
      secrets.push(env[name]?.trim() ?? '');
      delete env[name];
    }
  }
  // As written, and as it would stand in an address.
  const wanted = secrets.filter(secret => secret.length >= 8).flatMap(secret => [secret, encodeURIComponent(secret)]);
  return {
    keys: gemini && anthropic ? { gemini, anthropic } : undefined,
    scrub: text => wanted.reduce((clean, secret) => clean.replaceAll(secret, REMOVED), text)
  };
}
