import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);
const PINNED_ACTION = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u;

interface Step {
  readonly uses?: string;
  readonly id?: string;
  readonly if?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
}

function publishing(): Step[] {
  const { jobs } = parse(readFileSync(new URL('publish.yml', WORKFLOWS), 'utf8')) as { jobs: { publish: { steps: Step[] } } };
  return jobs.publish.steps;
}

it('takes every action at one commit', () => {
  const workflows = readdirSync(WORKFLOWS).filter((name) => name.endsWith('.yml'));
  const steps = workflows.flatMap((name) => {
    const { jobs } = parse(readFileSync(new URL(name, WORKFLOWS), 'utf8')) as { jobs: Record<string, { steps?: Step[] }> };
    return Object.values(jobs).flatMap((job) => (job.steps ?? []).map((step) => ({ name, uses: step.uses })));
  });

  expect(workflows).toContain('publish.yml');
  expect(steps.flatMap(({ name, uses }) => (uses === undefined || PINNED_ACTION.test(uses) ? [] : [`${name}: ${uses}`]))).toEqual([]);
});

it('publishes from main alone, once every other job of its run is green', () => {
  const { jobs } = parse(readFileSync(new URL('publish.yml', WORKFLOWS), 'utf8')) as { jobs: Record<string, { if?: string; needs?: string[] }> };
  const { publish, ...checks } = jobs;

  expect(publish?.if).toBe("github.ref == 'refs/heads/main'");
  expect(publish?.needs?.toSorted()).toEqual(Object.keys(checks).toSorted());
});

it('keeps no credential in the checkout it publishes from', () => {
  expect(publishing()[0]?.with).toEqual({ 'persist-credentials': false });
});

it('takes every step that reaches a release or the registry only while main is at the commit it runs on', () => {
  const reaching = publishing().filter(({ run }) => /\bgh release\b|\bnpm (publish|view)\b/u.test(run ?? ''));

  expect(reaching).toHaveLength(3);
  for (const step of reaching) expect(step.if).toContain("steps.main.outputs.current == 'true'");
});

it('finds main at the commit it runs on, and ends well where main has moved on', () => {
  const folder = mkdtempSync(join(tmpdir(), 'workflow-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const origin = join(folder, 'origin');
  const git = (...args: string[]) => execFileSync('git', ['-C', origin, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', origin]);
  git('commit', '--quiet', '--allow-empty', '--message', 'first');
  const first = git('rev-parse', 'HEAD');
  const clone = join(folder, 'clone');
  execFileSync('git', ['clone', '--quiet', origin, clone]);
  const step = publishing().find(({ id }) => id === 'main')!;
  const found = (commit: string) => {
    const output = join(folder, 'output');
    writeFileSync(output, '');
    execFileSync('bash', ['-c', step.run!], { cwd: clone, env: { ...process.env, GITHUB_SHA: commit, GITHUB_OUTPUT: output } });
    return readFileSync(output, 'utf8');
  };

  expect(found(first)).toBe('current=true\n');
  git('commit', '--quiet', '--allow-empty', '--message', 'second');
  expect(found(first)).toBe('');
});
