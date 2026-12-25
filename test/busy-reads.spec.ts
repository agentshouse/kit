import { afterEach, expect, it, vi } from 'vitest';
import { readAgainWhileBusy } from '../src/mcp.ts';

const BUSY = 'house_overloaded: House is busy and changed nothing; call again in 5 s\n';
const PAUSED = 'reading_paused: reading is paused while writes still work; call again in 2 s\nretry_after_ms: 1500\n';

function answering(text: string, refused: boolean) {
  const result = { ...(refused ? { isError: true } : {}), content: [{ type: 'text', text }] };
  return async () => ({ status: 200, text: JSON.stringify({ jsonrpc: '2.0', id: '1', result }) });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  [BUSY, 5_000],
  [PAUSED, 1_500],
])('waits as long as a busy answer names before it reads again: %s', async (refusal, named) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const sent = vi.fn(answering('read', false)).mockImplementationOnce(answering(refusal, true));
  const read = readAgainWhileBusy(sent);

  await vi.advanceTimersByTimeAsync(named - 1);
  expect(sent).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);

  expect(sent).toHaveBeenCalledTimes(2);
  expect(await read).toBe('read');
});

it('reads again for a minute while the answer stays busy, and then says the refusal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const sent = vi.fn(answering(BUSY, true));
  let said: unknown;
  void readAgainWhileBusy(sent).catch((error: unknown) => {
    said = error;
  });

  await vi.advanceTimersByTimeAsync(55_000);
  expect(sent).toHaveBeenCalledTimes(12);
  expect(said).toBeUndefined();
  await vi.advanceTimersByTimeAsync(5_000);

  expect(sent).toHaveBeenCalledTimes(13);
  expect(said).toMatchObject({ message: expect.stringContaining('call again in 5 s') });
});

it('says at once a refusal that is not a busy one', async () => {
  const sent = vi.fn(answering('path_not_found: rooms/notebook/a.md does not exist\n', true));

  await expect(readAgainWhileBusy(sent)).rejects.toThrow('path_not_found');
  expect(sent).toHaveBeenCalledTimes(1);
});

it('gives up at the time its caller names', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const sent = vi.fn(answering(BUSY, true));
  let said: unknown;
  void readAgainWhileBusy(sent, Date.now() + 2_000).catch((error: unknown) => {
    said = error;
  });

  await vi.advanceTimersByTimeAsync(0);

  expect(said).toMatchObject({ message: expect.stringContaining('call again in 5 s') });
  expect(sent).toHaveBeenCalledTimes(1);
});

it('waits a little longer than a busy answer names, by chance', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0.999);
  const sent = vi.fn(answering('read', false)).mockImplementationOnce(answering(BUSY, true));
  const read = readAgainWhileBusy(sent);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_250);

  expect(sent).toHaveBeenCalledTimes(2);
  expect(await read).toBe('read');
});
