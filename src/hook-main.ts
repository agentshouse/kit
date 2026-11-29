#!/usr/bin/env node
import { request } from 'node:http';
import { text } from 'node:stream/consumers';

type Cli = 'claude' | 'codex' | 'grok';

interface PreToolEvent {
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

function cliOf(event: PreToolEvent): Cli | null {
  if (event.hook_event_name !== 'PreToolUse') return null;
  if (event.hookEventName === 'pre_tool_use') return 'grok';
  if (event.hookEventName !== undefined) return null;
  return event.turn_id === undefined ? 'claude' : 'codex';
}

function allows(cli: Cli, { input, allow }: Answer): boolean {
  return cli === 'codex' ? input !== undefined : cli === 'claude' && allow === true;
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

const event = JSON.parse(await text(process.stdin)) as PreToolEvent;
const cli = cliOf(event);
if (cli !== null) {
  const answer = await asked(process.env.HOUSE_BRIDGE ?? process.argv[2]!, {
    cli,
    session: event.session_id,
    cwd: event.cwd,
    home: process.env.HOME,
    mode: event.permission_mode,
    project: cli === 'claude' ? (process.env.CLAUDE_PROJECT_DIR ?? null) : null,
    tool: event.tool_name,
    input: event.tool_input,
  });
  const { input, told } = answer;
  if (input !== undefined || told !== undefined) {
    const output = {
      hookEventName: 'PreToolUse',
      ...(allows(cli, answer) ? { permissionDecision: 'allow' } : {}),
      ...(input === undefined ? {} : { updatedInput: input }),
      ...(told === undefined ? {} : { additionalContext: told }),
    };
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: output })}\n`);
  }
}
