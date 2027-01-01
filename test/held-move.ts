import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';

const rename = fs.promises.rename;

// A test-only Kit that has ended its processes for a workspace move goes on with the move once the spec removes its file.
fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
  await rename(from, to);
  if (!String(to).endsWith('/workspace-move.json')) return;
  // Twenty milliseconds goes on with the move as soon as the spec lets it.
  while (fs.existsSync(join(dirname(String(to)), 'hold-move'))) await new Promise((resolve) => setTimeout(resolve, 20));
}) as typeof fs.promises.rename;
syncBuiltinESMExports();
