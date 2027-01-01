import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

export function quoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function installShim(path: string, module: string, words = '"$@"'): Promise<void> {
  const main = fileURLToPath(new URL(`./${module}${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.new`, `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(main)} ${words}\n`, { mode: 0o755, flush: true });
  await rename(`${path}.new`, path);
}
