import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const rename = fs.promises.rename;
fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
  await rename(from, to);
  if (!String(to).endsWith('/read-only-step.json')) return;
  const cut = fs.existsSync(process.env.KIT_STEP_CUT!) ? Number(fs.readFileSync(process.env.KIT_STEP_CUT!, 'utf8')) : null;
  if (cut !== null && (JSON.parse(fs.readFileSync(String(to), 'utf8')) as { part: number }).part === cut) process.kill(process.pid, 'SIGKILL');
}) as typeof fs.promises.rename;
syncBuiltinESMExports();
