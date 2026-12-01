// F12 Workspace Agent Tools: file_read, file_write, file_list.
// Backed by WorkspaceStore (IndexedDB `workspaceFiles`).
// Layer: background (zero DOM globals, zero .then() chains).

import { formatGroupedInteger } from '@/shared/tools/page-feedback';
import { getBuiltInToolDefinition, stableSerializeToolValue } from '@/shared/tools/tool-definitions';
import type { ToolDefinition } from '@/shared/types';
import type { ToolGroupRegistration, ToolHandler } from '../tool-registry';
import { hasInvalidUtf8Content } from './run-js-bridge';

const FILE_WRITE_MAX_ARG_BYTES = 10 * 1024 * 1024;

function requireBuiltInDefinition(name: string): ToolDefinition {
  const def = getBuiltInToolDefinition(name);
  if (!def) {
    throw new Error(`Missing built-in tool definition for '${name}'.`);
  }
  return def;
}

export function createWorkspaceToolGroup(): ToolGroupRegistration {
  const fileReadHandler: ToolHandler = {
    name: 'file_read',
    group: 'workspace',
    surface: 'text',
    definition: requireBuiltInDefinition('file_read'),
    async execute(args, ctx) {
      const path = typeof args.path === 'string' ? args.path : '';
      const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.trunc(args.offset)) : 0;
      const maxRead = Math.max(500, ctx.limits.browserAgentTruncationLimit);
      const requestedLength =
        typeof args.length === 'number' && Number.isFinite(args.length) ? Math.max(1, Math.trunc(args.length)) : maxRead;
      const length = Math.min(requestedLength, maxRead);

      const read = await ctx.workspace.readFile(path, { offset, length });
      const endOffset = read.offset + read.content.length;

      let content: string;
      if (read.offset === 0 && !read.truncated) {
        content = `${read.path} (${formatGroupedInteger(read.totalLength)} characters)\n\n${read.content}`;
      } else {
        const moreHint = read.truncated ? `; more: call again with offset ${endOffset}` : '';
        content = `${read.path} (partial: ${formatGroupedInteger(read.content.length)} of ${formatGroupedInteger(read.totalLength)} characters, offset ${read.offset}..${endOffset}${moreHint})\n\n${read.content}`;
      }

      return {
        content,
        summary: read.path,
        isRanged: true
      };
    }
  };

  const fileWriteHandler: ToolHandler = {
    name: 'file_write',
    group: 'workspace',
    surface: 'text',
    definition: requireBuiltInDefinition('file_write'),
    maxArgumentBytes: FILE_WRITE_MAX_ARG_BYTES,
    async execute(args, ctx) {
      const path = typeof args.path === 'string' ? args.path : '';
      const content = typeof args.content === 'string' ? args.content : '';
      const mode = args.mode === 'append' ? 'append' : 'overwrite';

      if (hasInvalidUtf8Content(content)) {
        return {
          content: "Error: Invalid arguments for 'file_write': workspace files must contain valid UTF-8 text without NUL bytes.",
          summary: 'Invalid UTF-8 content',
          isError: true
        };
      }

      const written = await ctx.workspace.writeFile(path, content, { mode });
      const payload = {
        bytes_written: written.bytesWritten,
        path: written.path,
        size: written.size
      };

      return {
        content: stableSerializeToolValue(payload),
        summary: written.path
      };
    }
  };

  const fileListHandler: ToolHandler = {
    name: 'file_list',
    group: 'workspace',
    surface: 'text',
    definition: requireBuiltInDefinition('file_list'),
    async execute(args, ctx) {
      const prefix = typeof args.path === 'string' ? args.path : undefined;
      const recursive = args.recursive === true;

      const entries = await ctx.workspace.listFiles(prefix, { recursive });
      const rows = entries.map(entry => ({
        modified: new Date(entry.updatedAt).toISOString(),
        path: entry.path,
        size: entry.size,
        type: entry.type
      }));

      return {
        content: stableSerializeToolValue(rows),
        summary: `${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}`
      };
    }
  };

  return {
    id: 'workspace',
    handlers: [fileReadHandler, fileWriteHandler, fileListHandler]
  };
}
