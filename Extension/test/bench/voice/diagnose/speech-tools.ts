// Voice bench: tools that know speech. The bench brings none and installs none: both are commands of your choice that
// print word times as JSON (`ClipWords` in core/words.ts), so any local model can sit behind them.
//
//   aligner:     <command> --wav <file> --text <text> --language <zh|en>   the text is known, only the times are wanted
//   transcriber: <command> --wav <file> --language <zh|en>                 the tool also says what it hears
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { parseWav } from '../core/audio';
import { type Aligner, type ClipWords, parseWords } from '../core/words';

export interface Transcriber {
  readonly name: string;
  transcribe(wavPath: string, language: 'zh' | 'en'): Promise<ClipWords>;
}

const run = promisify(execFile);

/** `command` is split at spaces and started without a shell. */
async function ask(command: string, args: readonly string[], wavPath: string): Promise<ClipWords> {
  const [program = '', ...first] = command.split(' ').filter(Boolean);
  const { samples, sampleRate } = parseWav(readFileSync(wavPath));
  const { stdout } = await run(program, [...first, ...args], { maxBuffer: 32 * 1024 * 1024 });
  return parseWords(stdout, (samples.length * 1000) / sampleRate);
}

export function commandAligner(command: string): Aligner {
  return {
    name: command,
    async align(wavPath, text, language) {
      const words = await ask(command, ['--wav', wavPath, '--text', text, '--language', language], wavPath);
      if (words.text !== text) {
        throw new Error(`the aligner answered for another text: "${words.text}"`);
      }
      return words;
    }
  };
}

export function commandTranscriber(command: string): Transcriber {
  return {
    name: command,
    async transcribe(wavPath, language) {
      const words = await ask(command, ['--wav', wavPath, '--language', language], wavPath);
      if (words.source !== 'speech model') {
        throw new Error(`a transcriber has to say source "speech model", not "${words.source}": it can mishear`);
      }
      return words;
    }
  };
}
