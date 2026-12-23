import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { socketDirectory } from '../src/home.ts';

const rename = fs.renameSync;
fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
  if (basename(String(to)) === 'current') fs.writeFileSync(join(dirname(String(to)), 'turned.json'), JSON.stringify(fs.readdirSync(socketDirectory())));
  rename(from, to);
}) as typeof fs.renameSync;
syncBuiltinESMExports();
