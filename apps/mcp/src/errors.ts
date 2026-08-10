import { LatticeError } from '@lattice/core';
import { ZodError } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { UnauthenticatedError } from './auth.js';

/**
 * Domain errors to tool results.
 *
 * A lookup table and nothing else, exactly like `apps/server/src/errors.ts`. Nothing here
 * inspects a message and nothing here decides policy — `packages/core` classified the failure
 * already, and this turns that classification into something an agent can act on.
 *
 * A failed tool call returns `isError: true` rather than throwing a protocol error. The
 * distinction matters for agents: a protocol error is a fault in the conversation, while
 * `isError` is a result the model reads and can respond to. "State 'approved' is not in workflow
 * 'engineering'; valid states are todo, in_progress, ..." is a message an agent can recover from
 * on its own, so the structured `details` core supplies are included verbatim.
 */

export interface ToolErrorPayload {
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

export function toToolError(error: unknown): CallToolResult {
  const payload = classify(error);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function classify(error: unknown): ToolErrorPayload {
  if (error instanceof LatticeError) {
    return {
      error: error.code,
      message: error.message,
      ...(Object.keys(error.details).length > 0 ? { details: error.details } : {}),
    };
  }
  if (error instanceof UnauthenticatedError) {
    return { error: 'unauthenticated', message: error.message, details: error.details };
  }
  if (error instanceof ZodError) {
    return {
      error: 'validation',
      message: error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    };
  }
  return {
    error: 'internal',
    message: error instanceof Error ? error.message : String(error),
  };
}
