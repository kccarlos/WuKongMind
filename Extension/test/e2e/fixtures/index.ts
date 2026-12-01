import { type MockAIServer, startMockAIServer } from './mock-ai-server';
import { type MockForumServer, startMockForumServer } from './mock-forum-server';
import { type MockWebServer, startMockWebServer } from './mock-web-server';

export {
  type AIProviderHint,
  type MockAIServer,
  type RecordedAIRequest,
  type RecordedWsConnection,
  type RecordedWsFrame,
  type ScriptedToolCall,
  type ScriptedTurn,
  type ScriptedVoiceResponse,
  type ScriptedVoiceToolCall,
  type TtsFaultConfig,
  startMockAIServer
} from './mock-ai-server';
export {
  type ForumFaultRule,
  type MockForumServer,
  type RedditAuthMode,
  startMockForumServer
} from './mock-forum-server';
export {
  type CommunityFixtureMode,
  type MockWebServer,
  type RecordedRequest,
  startMockWebServer
} from './mock-web-server';

export interface MockSuite {
  readonly web: MockWebServer;
  readonly forum: MockForumServer;
  readonly ai: MockAIServer;
  resetAll(): void;
  stop(): Promise<void>;
}

export async function stopMockSuite(suite: Pick<MockSuite, 'web' | 'forum' | 'ai'>): Promise<void> {
  await Promise.allSettled([suite.web.close(), suite.forum.close(), suite.ai.close()]);
}

export async function startMockSuite(): Promise<MockSuite> {
  const [web, forum, ai] = await Promise.all([startMockWebServer(), startMockForumServer(), startMockAIServer()]);

  return {
    web,
    forum,
    ai,
    resetAll(): void {
      web.reset();
      forum.reset();
      ai.reset();
    },
    async stop(): Promise<void> {
      await stopMockSuite({ web, forum, ai });
    }
  };
}
