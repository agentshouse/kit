import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PACKAGES = ['@agentshouse/skills', '@agentshouse/kit-wire', '@agentshouse/session-content'];

function pinned(name) {
  return JSON.parse(readFileSync('package.json', 'utf8')).dependencies[name];
}

const moved = PACKAGES.map((name) => {
  const answer = execFileSync('npm', ['view', `${name}@latest`, 'version', 'time', '--json', '--prefer-online'], { encoding: 'utf8' });
  const { version, time } = JSON.parse(answer);
  return { name, latest: version, newer: time[version] > time[pinned(name)] };
}).filter(({ newer }) => newer);
if (moved.length === 0) {
  process.stdout.write(`The Kit installs npm's latest ${PACKAGES.join(' and ')}\n`);
} else {
  execFileSync(
    'npm',
    [
      'install',
      '--package-lock-only',
      '--save-exact',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      ...moved.map(({ name, latest }) => `${name}@${latest}`),
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  process.stdout.write(`The Kit installs ${moved.map(({ name }) => `${name} ${pinned(name)}`).join(' and ')}\n`);
}
