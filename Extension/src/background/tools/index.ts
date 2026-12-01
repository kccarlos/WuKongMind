// Registration helper and barrel exports for all 22 M3 Agent Tools.
// Layer: background (zero DOM globals, zero .then() chains).

import type { ToolRegistry } from '../tool-registry';
import type { WatchScheduler } from '../watch-scheduler';
import { type CapabilityToolsDeps, createCapabilityToolGroup } from './capability-tools';
import { createForumToolGroup, type ForumToolsDeps } from './forum-tools';
import { AgentHttpClient } from './http-client';
import { createInPageToolGroup, type InPageToolsDeps } from './in-page-tools';
import { createOutsidePageToolGroup, type OutsidePageToolsDeps } from './outside-page-tools';
import type { ChromeToolsApi } from './page-bridge-client';
import { RunJsBridge } from './run-js-bridge';
import { createWorkspaceToolGroup } from './workspace-tools';

export * from './capability-tools';
export * from './forum-tools';
export * from './http-client';
export * from './in-page-tools';
export * from './outside-page-tools';
export * from './page-bridge-client';
export * from './run-js-bridge';
export * from './workspace-tools';

export interface RegisterAllM3ToolsDeps {
  chrome?: ChromeToolsApi;
  watchScheduler: WatchScheduler;
  httpClient?: AgentHttpClient;
  runJsBridge?: RunJsBridge;
  fetchPageFacts?: ForumToolsDeps['fetchPageFacts'];
  countMatchingScripts?: OutsidePageToolsDeps['countMatchingScripts'];
  fullPageCaptureDelayMs?: InPageToolsDeps['fullPageCaptureDelayMs'];
  navigationTimeoutMs?: OutsidePageToolsDeps['navigationTimeoutMs'];
  notificationsApi?: CapabilityToolsDeps['notificationsApi'];
  runtimeApi?: CapabilityToolsDeps['runtimeApi'];
  now?: CapabilityToolsDeps['now'];
}

export interface RegisteredM3Tools {
  readonly httpClient: AgentHttpClient;
  readonly runJsBridge: RunJsBridge;
}

/** Registers all 22 M3 agent tools (F11 in-page, F12 outside-page & workspace, F13 forum, F14 capabilities) into ToolRegistry. */
export function registerAllM3Tools(registry: ToolRegistry, deps: RegisterAllM3ToolsDeps): RegisteredM3Tools {
  const httpClient = deps.httpClient ?? new AgentHttpClient();
  const runJsBridge = deps.runJsBridge ?? new RunJsBridge();

  registry.registerGroup(
    createInPageToolGroup({
      chrome: deps.chrome,
      httpClient,
      runJsBridge,
      fullPageCaptureDelayMs: deps.fullPageCaptureDelayMs
    })
  );

  registry.registerGroup(
    createOutsidePageToolGroup({
      chrome: deps.chrome,
      httpClient,
      countMatchingScripts: deps.countMatchingScripts,
      navigationTimeoutMs: deps.navigationTimeoutMs
    })
  );

  registry.registerGroup(createWorkspaceToolGroup());

  registry.registerGroup(
    createForumToolGroup({
      chrome: deps.chrome,
      fetchPageFacts: deps.fetchPageFacts
    })
  );

  registry.registerGroup(
    createCapabilityToolGroup({
      chrome: deps.chrome,
      watchScheduler: deps.watchScheduler,
      fetchPageFacts: deps.fetchPageFacts,
      notificationsApi: deps.notificationsApi,
      runtimeApi: deps.runtimeApi,
      now: deps.now
    })
  );

  return { httpClient, runJsBridge };
}
