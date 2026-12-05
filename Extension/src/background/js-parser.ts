// On-demand service-worker script (see installed-scripts.ts): the JavaScript parser site learning checks learned
// scripts with. It is about a fifth of the background code and only a site-learning verification needs it.
// Layer: background (zero DOM, zero .then() chains).

import { parseModule, parseScript } from 'meriyah';
import { JS_PARSER_SCRIPT } from './installed-scripts';

export interface JsParserApi {
  readonly parseModule: typeof parseModule;
  readonly parseScript: typeof parseScript;
}

(globalThis as Record<string, unknown>)[JS_PARSER_SCRIPT.global] = { parseModule, parseScript } satisfies JsParserApi;
