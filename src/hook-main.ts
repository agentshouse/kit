#!/usr/bin/env node
import { request } from 'node:http';
import { text } from 'node:stream/consumers';

interface ClaudeEvent {
  hook_event_name?: unknown;
  hookEventName?: unknown;
  turn_id?: unknown;
  session_id: string;
  cwd: string;
  permission_mode: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
}

interface Answer {
  input?: Record<string, unknown>;
  allow?: boolean;
  told?: string;
}

function claudes(event: ClaudeEvent): boolean {
  return event.hook_event_name === 'PreToolUse' && event.hookEventName === undefined && event.turn_id === undefined;
}

function asked(socketPath: string, body: unknown): Promise<Answer> {
  return new Promise((resolve) => {
    const sent = request({ socketPath, path: '/session/call', method: 'POST', headers: { 'content-type': 'application/json' } }, (answer) => {
      text(answer).then((said) => resolve(answer.statusCode === 200 ? (JSON.parse(said) as Answer) : {}), () => resolve({}));
    });
    sent.on('error', () => resolve({}));
    sent.end(JSON.stringify(body));
  });
}

const event = JSON.parse(await text(process.stdin)) as ClaudeEvent;
if (process.env.HOUSE_BRIDGE === undefined && claudes(event)) {
  const { input, allow, told } = await asked(process.argv[2]!, {
    cli: 'claude',
    session: event.session_id,
    cwd: event.cwd,
    home: process.env.HOME,
    mode: event.permission_mode,
    project: process.env.CLAUDE_PROJECT_DIR ?? null,
    tool: event.tool_name,
    input: event.tool_input,
  });
  if (input !== undefined || told !== undefined) {
    const output = {
      hookEventName: 'PreToolUse',
      ...(allow === true ? { permissionDecision: 'allow' } : {}),
      ...(input === undefined ? {} : { updatedInput: input }),
      ...(told === undefined ? {} : { additionalContext: told }),
    };
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: output })}\n`);
  }
}
