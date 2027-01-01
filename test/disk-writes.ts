import { appendFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const required = createRequire(import.meta.url);
const files = required('node:fs') as typeof import('node:fs');
const promises = required('node:fs/promises') as typeof import('node:fs/promises');
const log = process.env.KIT_DISK_WRITES!;
const named = new WeakMap<FileHandle, string>();

function noted(entry: Record<string, unknown>): void {
  appendFileSync(log, `${JSON.stringify(entry)}\n`);
}

const { open, writeFile, rename } = promises;
const { createWriteStream, writeFileSync, renameSync } = files;

function placed(path: unknown, options: unknown): void {
  noted({ wrote: path });
  if ((options as { flush?: boolean } | undefined)?.flush === true) noted({ synced: path });
}

promises.open = (async (...args: Parameters<typeof open>) => {
  const handle = await open(...args);
  named.set(handle, String(args[0]));
  return handle;
}) as typeof open;

promises.writeFile = (async (...args: Parameters<typeof writeFile>) => {
  await writeFile(...args);
  if (typeof args[0] === 'string') placed(args[0], args[2]);
}) as typeof writeFile;

promises.rename = (async (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
  await rename(from, to);
  noted({ renamed: String(from), to: String(to) });
}) as typeof rename;

files.writeFileSync = ((...args: Parameters<typeof writeFileSync>) => {
  writeFileSync(...args);
  if (typeof args[0] === 'string' && args[0] !== log) placed(args[0], args[2]);
}) as typeof writeFileSync;

files.renameSync = ((from: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => {
  renameSync(from, to);
  noted({ renamed: String(from), to: String(to) });
}) as typeof renameSync;

files.createWriteStream = ((...args: Parameters<typeof createWriteStream>) => {
  noted({ wrote: String(args[0]) });
  return createWriteStream(...args);
}) as typeof createWriteStream;

const probe = await open(process.execPath, 'r');
const handles = Object.getPrototypeOf(probe) as FileHandle;
await probe.close();
const { writeFile: handleWrite, sync } = handles;

handles.writeFile = async function (this: FileHandle, ...args: Parameters<FileHandle['writeFile']>) {
  await handleWrite.apply(this, args);
  noted({ wrote: named.get(this) });
};

handles.sync = async function (this: FileHandle) {
  await sync.apply(this);
  noted({ synced: named.get(this) });
};

syncBuiltinESMExports();
