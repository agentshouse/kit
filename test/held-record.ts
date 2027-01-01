import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';

const rename = fs.promises.rename;

fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
  const records = dirname(String(to));
  if (String(from).startsWith(`${String(to)}.`) && records.endsWith('/local-copies/rooms') && String(to).endsWith('.json')) {
    const home = dirname(dirname(records));
    if (fs.existsSync(join(home, 'hold-record'))) {
      spawn('sleep', ['600'], { stdio: 'ignore' }).once('exit', () => fs.writeFileSync(join(home, 'processes-ended'), ''));
      fs.writeFileSync(join(home, 'record-held'), '');
    }
    // Twenty milliseconds goes on with the record as soon as the spec lets it.
    while (fs.existsSync(join(home, 'hold-record'))) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return rename(from, to);
}) as typeof fs.promises.rename;
syncBuiltinESMExports();
