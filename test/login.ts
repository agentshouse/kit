import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { House } from './double.ts';
import { accountOf, runKit } from './kit.ts';

export const LOGIN = '0199d0a1-6b2c-7e3f-8a4b-5c6d7e8f9a0b';

export const SHOWN_CODE = '073026';

const REJECTED = { status: 400, body: { error: { code: 'kit_login_rejected', retryable: false } } };

const UNDECLARED = { status: 422, body: { error: { code: 'kit_declaration_invalid', retryable: false } } };

const ENDED = { status: 400, body: { error: { code: 'kit_login_ended', retryable: false } } };

const START_FIELDS = ['act', 'environment_id', 'rooms', 'code_challenge', 'shows_code'];

const POLL_FIELDS = ['login', 'code_verifier'];

const ENTERED_NAME = 'Work laptop';

function undeclared(body: unknown, fields: string[]): boolean {
  return Object.keys(body as object).some((field) => !fields.includes(field));
}

export const REDEEMED = { credential: 'ahk_code_credential', environment: 'environment-one' };

export function redeems(house: House, answer: Record<string, string> = REDEEMED): void {
  house.route('POST', '/kit/token', () => ({ body: answer }));
}

export function loginLink(house: House): string {
  return `${house.origin}/kit/ahk_login_one`;
}

export function loginLine(house: House): string {
  return `Open this link in a browser where you are signed in to House, and enter ${SHOWN_CODE}: ${loginLink(house)}\n`;
}

export interface Served {
  waiting?: boolean;
  busy?: number;
  gone?: string;
}

export function serveLogin(
  house: House,
  environment: string,
  credential: string,
  { waiting = false, busy = 0, gone }: Served = {},
) {
  let refusals = busy;
  let challenge = '';
  let act = '';
  let entered: string | null = waiting ? null : ENTERED_NAME;
  let ended = false;
  let spent = false;
  const settled: { act: string; environment: string; name?: string }[] = [];
  house.route('POST', '/kit', ({ body }) => {
    if (undeclared(body, START_FIELDS)) return UNDECLARED;
    if (refusals-- > 0) return { status: 503, body: { error: { code: 'kit_environment_unavailable', retryable: true } } };
    if (gone !== undefined && (body as { environment_id?: string }).environment_id === gone) {
      return { status: 404, body: { error: { code: 'kit_environment_not_found', retryable: false } } };
    }
    act = (body as { act: string }).act;
    challenge = (body as { code_challenge: string }).code_challenge;
    const { shows_code: shown } = body as { shows_code?: boolean };
    return { body: { start_url: loginLink(house), login: LOGIN, ...(shown === true ? { code: SHOWN_CODE } : {}) } };
  });
  house.route('POST', '/kit/token', ({ body }) => {
    if (undeclared(body, POLL_FIELDS)) return UNDECLARED;
    const { login, code_verifier } = body as { login: string; code_verifier: string };
    const proved = createHash('sha256').update(code_verifier).digest('base64url') === challenge;
    if (login !== LOGIN || !proved || ended) return REJECTED;
    if (spent) return ENDED;
    if (entered === null) return { status: 400, body: { error: { code: 'kit_login_pending', retryable: true } } };
    ended = true;
    settled.push(act === 'new_environment' ? { act, environment, name: entered } : { act, environment });
    return { body: { credential, environment } };
  });
  return {
    settled,
    confirm: (name = ENTERED_NAME) => {
      entered = name;
    },
    end: () => {
      ended = true;
    },
    spend: () => {
      spent = true;
    },
  };
}

export async function opener(home: string, fails = false): Promise<{ path: string; opened: () => Promise<string | undefined> }> {
  const bin = join(home, 'opener');
  await mkdir(bin);
  const log = join(home, 'opened');
  await writeFile(join(bin, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${fails ? 'exit 1\n' : ''}`);
  await chmod(join(bin, 'xdg-open'), 0o755);
  return { path: `${bin}:${process.env.PATH}`, opened: () => readFile(log, 'utf8').catch(() => undefined) };
}

export async function logIn(house: House, home: string, environment: Record<string, string> = {}, argv: string[] = []) {
  house.requests.length = 0;
  const login = runKit(['login', '--house', house.origin, ...argv], { HOME: accountOf(home), ...environment });
  const exit = await login.exited;
  const started = house.requests.find((request) => request.path === '/kit');
  return { started: started?.body as Record<string, unknown>, exit, login };
}
