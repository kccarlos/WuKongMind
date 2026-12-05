// Stands in for `meriyah` in the background-core build (vite.config.ts): loads js-parser.js on first parse.
// A load failure throws like a parse error, which the site-learning checks treat as unparseable (they fail closed).
// Layer: background (zero DOM, zero .then() chains).

import type { JsParserApi } from './js-parser';
import { JS_PARSER_SCRIPT, loadInstalledScript } from './installed-scripts';

export const parseScript: JsParserApi['parseScript'] = (...args) => loadInstalledScript<JsParserApi>(JS_PARSER_SCRIPT).parseScript(...args);
export const parseModule: JsParserApi['parseModule'] = (...args) => loadInstalledScript<JsParserApi>(JS_PARSER_SCRIPT).parseModule(...args);
