import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

const PERMISSION = 'session/request_permission';

const QUESTIONS = new Set(['elicitation/create', '_x.ai/ask_user_question']);

const SERVER_QUESTION: Readonly<Record<string, string>> = { 'codex-acp': 'accept' };

const BACK_TO_FULL_ACCESS = 'exit-plan-bypass';

export const PLAN_APPROVED = { outcome: 'approved' };

export function asksOwner(harness: string, method: string, params: object): boolean {
  if (method !== PERMISSION) return QUESTIONS.has(method);
  return (params as RequestPermissionRequest).options.some(({ optionId }) => optionId === SERVER_QUESTION[harness]);
}

export function leaveGiven({ options }: RequestPermissionRequest): RequestPermissionResponse {
  const yes =
    options.find(({ optionId }) => optionId === BACK_TO_FULL_ACCESS) ??
    options.find(({ kind }) => kind === 'allow_once') ??
    options.find(({ kind }) => kind === 'allow_always')!;
  return { outcome: { outcome: 'selected', optionId: yes.optionId } };
}
