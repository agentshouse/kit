import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { onTestFinished } from 'vitest';

interface Asked {
  model?: string;
  tools?: { name?: string; function?: { name: string } }[];
}

type Event = Record<string, unknown> & { type?: string };

function streamed(response: ServerResponse, events: Event[], end = ''): void {
  const lines = events.map((event) => `${event.type === undefined ? '' : `event: ${event.type}\n`}data: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' }).end(lines.join('') + end);
}

function messages(response: ServerResponse, model: unknown, tool: string | undefined, command: string): void {
  const [block, delta] =
    tool === undefined
      ? [{ type: 'text', text: '' }, { type: 'text_delta', text: 'done' }]
      : [{ type: 'tool_use', id: 'toolu_1', name: tool, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'Run it' }) }];
  streamed(response, [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool === undefined ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]);
}

function responses(response: ServerResponse, model: unknown, tool: string | undefined, command: string): void {
  const item =
    tool === undefined
      ? { type: 'message', id: 'item_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }
      : { type: 'function_call', id: 'item_1', call_id: 'call_1', name: tool, arguments: JSON.stringify({ cmd: command }), status: 'completed' };
  const answer = { id: 'resp_1', object: 'response', model };
  const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
  streamed(response, [
    { type: 'response.created', response: { ...answer, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...answer, status: 'completed', output: [item], usage } },
  ]);
}

function completions(response: ServerResponse, model: unknown, tool: string | undefined, command: string): void {
  const chunk = (delta: unknown, finish_reason: string | null): Event => ({ id: 'chat_1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] });
  const call = { index: 0, id: 'call_1', type: 'function', function: { name: tool, arguments: JSON.stringify({ command, description: 'Run it' }) } };
  streamed(
    response,
    [chunk(tool === undefined ? { role: 'assistant', content: 'done' } : { role: 'assistant', tool_calls: [call] }, null), chunk({}, tool === undefined ? 'stop' : 'tool_calls')],
    'data: [DONE]\n\n',
  );
}

const FORMS = [
  { path: '/v1/messages', shell: 'Bash', answer: messages },
  { path: '/v1/responses', shell: 'exec_command', answer: responses },
  { path: '/v1/chat/completions', shell: 'run_terminal_command', answer: completions },
];

export async function startProvider(command: string | null): Promise<string> {
  let pending = command;
  const server = createServer(async (request, response) => {
    const form = FORMS.find(({ path }) => new URL(request.url!, 'http://provider').pathname === path);
    if (form === undefined) {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    const { model, tools = [] } = (await json(request)) as Asked;
    const offered = pending !== null && tools.some((tool) => (tool.name ?? tool.function?.name) === form.shell);
    form.answer(response, model, offered ? form.shell : undefined, pending ?? '');
    if (offered) pending = null;
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  onTestFinished(() => new Promise<void>((closed) => {
    server.close(() => closed());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
