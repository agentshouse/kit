import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const rename = fs.promises.rename;
fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
  if (/\/set-aside\//.test(String(to)) && !String(to).includes('/local-copies/')) throw Object.assign(new Error(`EACCES: permission denied, rename '${String(from)}' -> '${String(to)}'`), { code: 'EACCES', syscall: 'rename' });
  return rename(from, to);
}) as typeof fs.promises.rename;
syncBuiltinESMExports();
