import { createHash } from 'node:crypto';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hashed } from '../src/manifest.ts';
import { temporaryDirectory } from './kit.ts';

function answer(content: Buffer): { sha256: string; bytes: number } {
  return { sha256: createHash('sha256').update(content).digest('hex'), bytes: content.length };
}

it('gives the same answer for a small file, a large one and a link to either, and none where no file stands', async () => {
  const folder = await temporaryDirectory();
  for (const [name, content] of [['small.md', Buffer.from('Plant beans\n')], ['empty.md', Buffer.alloc(0)], ['large.bin', Buffer.alloc(3_000_000, 7)]] as const) {
    await writeFile(join(folder, name), content);
    await symlink(join(folder, name), join(folder, `link-${name}`));
    expect(await hashed(join(folder, name))).toEqual(answer(content));
    expect(await hashed(join(folder, `link-${name}`))).toEqual(answer(content));
  }
  await mkdir(join(folder, 'folder'));
  await symlink(join(folder, 'gone'), join(folder, 'dangling'));
  for (const name of ['gone', 'folder', 'dangling']) expect(await hashed(join(folder, name))).toBeNull();
});

it.skipIf(process.getuid!() === 0)('refuses a file it cannot read', async () => {
  const folder = await temporaryDirectory();
  await writeFile(join(folder, 'closed.md'), 'mine\n');
  await chmod(join(folder, 'closed.md'), 0o000);

  await expect(hashed(join(folder, 'closed.md'))).rejects.toMatchObject({ code: 'EACCES' });
});

it('lets timers run while it hashes many small files one after another', async () => {
  const folder = await temporaryDirectory();
  const file = join(folder, 'week.md');
  await writeFile(file, Buffer.alloc(500_000, 1));
  let ticked = 0;
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    ticked++;
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 1);

  const started = performance.now();
  while (performance.now() - started < 500) await hashed(file);
  clearInterval(timer);

  expect(ticked).toBeGreaterThan(10);
  expect(longest).toBeLessThan(250);
});

it('lets timers run between files that were all asked for at once', async () => {
  const folder = await temporaryDirectory();
  const file = join(folder, 'week.md');
  await writeFile(file, Buffer.alloc(900_000, 1));
  let longest = 0;
  let last = performance.now();
  const tick = () => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  };
  const timer = setInterval(tick, 1);

  await Promise.all(Array.from({ length: 600 }, () => hashed(file)));
  tick();
  clearInterval(timer);

  expect(longest).toBeLessThan(200);
});

it('finds no file below a path that is itself a file', async () => {
  const folder = await temporaryDirectory();
  await writeFile(join(folder, 'photos'), 'mine\n');

  expect(await hashed(join(folder, 'photos', 'a.jpg'))).toBeNull();
});
