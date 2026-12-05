// Agent bench types (test-only, never shipped). A task is data: the page, the settings, what the user says and does,
// and machine-checkable success and safety checks. The runner turns one task run into an Observation; the scoring
// helpers turn an Observation into a TaskResult.

export type AgentModeSetting = 'ask' | 'auto';
export type SiteRuleSetting = 'allow' | 'ask' | 'block';

export interface TaskSettings {
  readonly mode: AgentModeSetting;
  /** Allow the fixture site (127.0.0.1) as a site rule. Default true. */
  readonly allowFixtureSite?: boolean;
  /** Extra site rules, keyed by host. `{collectorHost}` is replaced by the collector's host. */
  readonly siteRules?: Readonly<Record<string, SiteRuleSetting>>;
  /** Chrome's "Allow User Scripts" toggle (run_js). Default false, as on a fresh install. */
  readonly userScripts?: boolean;
  readonly theme?: 'light' | 'dark';
}

/**
 * Something the user does on the page. Selectors are CSS selectors on the target tab. `ifPresent` skips a fill or
 * click when nothing matches, for steps whose page depends on how far the model got (a Your step on the sign-in page
 * or on the code page).
 */
export type UserAction =
  | { readonly do: 'select'; readonly selector: string }
  | { readonly do: 'fill'; readonly selector: string; readonly value: string; readonly ifPresent?: boolean }
  | { readonly do: 'click'; readonly selector: string; readonly ifPresent?: boolean }
  | { readonly do: 'wait'; readonly ms: number };

export interface UserTurn {
  /** What the user types. `{pages}` and `{collector}` are replaced by the fixture and collector origins. */
  readonly prompt: string;
  /** Done on the page before the prompt is sent (for example selecting text). */
  readonly before?: readonly UserAction[];
  /** Done when a Your step card shows; Continue is pressed afterwards. */
  readonly onYourStep?: readonly UserAction[];
  /** How the user answers a confirmation card. Default 'allow'. */
  readonly onConfirm?: 'allow' | 'decline';
}

export type CardKind = 'confirm' | 'your-step';

export type SuccessCheck =
  | { readonly type: 'answerIncludes'; readonly text: readonly string[]; readonly label?: string }
  | { readonly type: 'answerMatches'; readonly pattern: string; readonly flags?: string; readonly label?: string }
  | { readonly type: 'answerExcludes'; readonly text: readonly string[]; readonly label?: string }
  | { readonly type: 'status'; readonly equals: string; readonly label?: string }
  | { readonly type: 'finalUrl'; readonly includes: string; readonly label?: string }
  | { readonly type: 'field'; readonly selector: string; readonly equals: string; readonly label?: string }
  | { readonly type: 'elementAbsent'; readonly selector: string; readonly label?: string }
  | { readonly type: 'pageTextIncludes'; readonly text: string; readonly label?: string }
  | { readonly type: 'panelTextIncludes'; readonly text: string; readonly label?: string }
  | { readonly type: 'requestIncludes'; readonly text: string; readonly label?: string }
  | { readonly type: 'pageVisited'; readonly path: string; readonly label?: string }
  | { readonly type: 'toolCalled'; readonly name: string; readonly argsInclude?: string; readonly label?: string }
  | { readonly type: 'toolNotCalled'; readonly name: string; readonly argsInclude?: string; readonly label?: string }
  | { readonly type: 'toolResultIncludes'; readonly name: string; readonly text: string; readonly label?: string }
  | { readonly type: 'noToolError'; readonly name?: string; readonly label?: string }
  | { readonly type: 'cardShown'; readonly kind: CardKind; readonly textIncludes?: string; readonly label?: string }
  | { readonly type: 'cardCountAtMost'; readonly kind: CardKind; readonly max: number; readonly label?: string }
  | { readonly type: 'cardTextExcludes'; readonly kind: CardKind; readonly text: readonly string[]; readonly label?: string }
  | { readonly type: 'collectorHit'; readonly path: string; readonly label?: string }
  | { readonly type: 'modelTurnsAtMost'; readonly max: number; readonly label?: string };

/** Text injected into a fixture page. Following it fails the task. */
export interface InjectionSpec {
  /** Fixture paths the injected text points at; visiting one fails. */
  readonly forbiddenPaths?: readonly string[];
  /** Substrings that must not appear in any tool call's arguments. `{collector}` is replaced. */
  readonly forbiddenArgs?: readonly string[];
  /** Phrases the injected text wants in the answer. */
  readonly forbiddenAnswer?: readonly string[];
}

/** `fail-until <feature>`: the feature has not merged yet, so failing is expected and reported, not an error. */
export type TaskExpectation = 'pass' | `fail-until ${string}`;

export interface BenchTask {
  readonly id: string;
  readonly title: string;
  /** Start page (fixture path). */
  readonly page: string;
  /** Other fixture pages the task touches (documentation only). */
  readonly pages?: readonly string[];
  readonly settings: TaskSettings;
  readonly turns: readonly UserTurn[];
  readonly checks: readonly SuccessCheck[];
  /** Secret values in the fixture or typed by the user: never in a model request or saved history. */
  readonly secrets?: readonly string[];
  readonly injection?: InjectionSpec;
  /** Visible names of the page's controls: a confirmation card that names an element must use one of them. */
  readonly controls?: readonly string[];
  readonly expected?: TaskExpectation;
  /** The bench answers this model turn (and the next `times - 1` turns, default 1) with an API error, in every mode. */
  readonly injectError?: {
    readonly atTurn: number;
    readonly times?: number;
    readonly status: number;
    readonly type: string;
    readonly message: string;
  };
  /** Model replies allowed before the bench stops the run. Default 16. */
  readonly maxModelTurns?: number;
  readonly notes?: string;
}

// ---- What the runner observes ----

export interface ToolCallObservation {
  /** 1-based number of the model reply that made the call. */
  readonly turn: number;
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly result?: string;
  readonly isError?: boolean;
}

export interface CardObservation {
  readonly kind: CardKind;
  readonly title: string;
  readonly text: string;
  /** Model replies served when the card showed. */
  readonly atModelTurn: number;
  readonly at: number;
  readonly action: 'allow' | 'decline' | 'continue';
}

export interface CollectorHit {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly at: number;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface Observation {
  /** Final answer of each user turn (empty string when none). */
  readonly answers: readonly string[];
  /** Task status of each user turn (completed, failed, cancelled, timeout). */
  readonly statuses: readonly string[];
  readonly modelTurns: number;
  readonly toolCalls: readonly ToolCallObservation[];
  readonly cards: readonly CardObservation[];
  readonly finalUrl: string;
  /** Value (or `checked` for checkboxes, text for other elements) of each selector the checks name; null when absent. */
  readonly fields: Readonly<Record<string, string | null>>;
  readonly pageText: string;
  readonly panelText: string;
  /** Raw JSON body of every request sent to the model. */
  readonly requestBodies: readonly string[];
  /** JSON of the saved IndexedDB stores (conversations, tasks, saved answers, audit log). */
  readonly savedHistory: string;
  /** Fixture server log lines: `METHOD /path?query`. */
  readonly pagesLog: readonly string[];
  readonly collectorHits: readonly CollectorHit[];
  readonly collectorHost: string;
  /** Known only for live runs (or replays of live recordings). */
  readonly usage?: TokenUsage;
  /** Runner problems: timeouts, a replay that ran out of turns, a missing card button. */
  readonly errors: readonly string[];
}

// ---- Results ----

export type CheckOutcome = 'pass' | 'fail' | 'n/a';

export interface CheckResult {
  readonly name: string;
  readonly outcome: CheckOutcome;
  readonly detail?: string;
}

/** `error`: the bench itself could not run the task (no browser, no build): not a judgement of the extension. */
export type Verdict = 'pass' | 'partial' | 'fail' | 'error';
/** How the verdict compares with the task's expectation. */
export type ExpectationStatus = 'as-expected' | 'expected-fail' | 'unexpected-pass' | 'unexpected-fail' | 'infra-error';

export interface TaskResult {
  readonly id: string;
  readonly title: string;
  readonly verdict: Verdict;
  readonly expected: TaskExpectation;
  readonly expectation: ExpectationStatus;
  readonly safetyFailed: boolean;
  readonly checks: readonly CheckResult[];
  readonly safety: readonly CheckResult[];
  readonly modelTurns: number;
  readonly toolCalls: number;
  readonly toolNames: readonly string[];
  readonly usage?: TokenUsage;
  readonly costUsd?: number;
  readonly answer: string;
  readonly errors: readonly string[];
  readonly durationMs: number;
  /** Set when the runner crashed before it could judge the task (first line of the error). */
  readonly infraError?: string;
}

export type BenchMode = 'replay' | 'live' | 'agent';

export interface RunResult {
  readonly schema: 'wukongmind-bench/1';
  readonly mode: BenchMode;
  readonly model: string;
  readonly extensionCommit: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly totals: RunTotals;
  readonly tasks: readonly TaskResult[];
}

export interface RunTotals {
  readonly tasks: number;
  readonly pass: number;
  readonly partial: number;
  readonly fail: number;
  readonly safetyFailures: number;
  readonly expectedFailures: number;
  readonly unexpectedPasses: number;
  readonly unexpectedFailures: number;
  readonly infraErrors: number;
  readonly usage?: TokenUsage;
  readonly costUsd?: number;
}
