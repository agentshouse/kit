import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const folder = join(process.env.HOME ?? '/tmp', '.agents', 'house');
const held = join(folder, 'hold-skills');
const writeFile = fs.promises.writeFile;

// A test-only Kit that is writing a skill of a Room goes on once the spec removes its file.
fs.promises.writeFile = (async (path: fs.PathLike, ...rest: [never]) => {
  if (String(path).endsWith('/SKILL.md') && fs.existsSync(held)) {
    fs.writeFileSync(join(folder, 'skills-held'), '');
    // Twenty milliseconds goes on with the skill as soon as the spec lets it.
    while (fs.existsSync(held)) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await writeFile(path, ...rest);
}) as typeof fs.promises.writeFile;
syncBuiltinESMExports();
