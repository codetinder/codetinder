import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  PROJECT_TEST_HELPER_PATH,
  renderWorkspaceTestHelper,
  type WorkspacePackageManager,
} from '@codetinder/core';
import { afterEach, describe, expect, it } from 'vitest';

describe('renderWorkspaceTestHelper', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const makeFixture = ({
    manager = 'pnpm',
    rootManifest = { private: true, scripts: { test: 'vitest run' } },
  }: {
    readonly manager?: WorkspacePackageManager;
    readonly rootManifest?: Readonly<Record<string, unknown>>;
  } = {}) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'codetinder-helper-'));
    tempDirs.push(sandbox);
    const repoRoot = join(sandbox, 'repo');
    const binDir = join(sandbox, 'bin');
    const logPath = join(sandbox, 'calls.log');
    mkdirSync(binDir, { recursive: true });

    const manifests: Readonly<Record<string, unknown>> = {
      'package.json': rootManifest,
      'packages/alpha/package.json': { name: '@demo/alpha', scripts: { test: 'vitest run' } },
      'packages/alpha/src/cjs/package.json': { type: 'commonjs' },
      'packages/beta/package.json': { name: '@demo/beta', scripts: { test: '   ' } },
      'packages/gamma/package.json': { name: '@demo/gamma', scripts: { test: 'node --test' } },
      '../outside/package.json': { name: 'outside', scripts: { test: 'vitest run' } },
    };
    for (const [relativePath, content] of Object.entries(manifests)) {
      const target = join(repoRoot, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(content));
    }
    mkdirSync(join(repoRoot, 'packages/corrupt/src'), { recursive: true });
    writeFileSync(join(repoRoot, 'packages/corrupt/package.json'), '{invalid');

    const helperPath = join(repoRoot, PROJECT_TEST_HELPER_PATH);
    mkdirSync(dirname(helperPath), { recursive: true });
    writeFileSync(helperPath, renderWorkspaceTestHelper(manager));

    const shimPath = join(binDir, manager);
    writeFileSync(
      shimPath,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const failOn = process.env.FAIL_PACKAGE;
if (failOn && process.argv.includes(failOn)) process.exit(2);
`,
    );
    chmodSync(shimPath, 0o755);

    const run = (env: Readonly<Record<string, string>> = {}) => {
      writeFileSync(logPath, '');
      const outcome = spawnSync(process.execPath, [PROJECT_TEST_HELPER_PATH], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
          ...env,
        },
      });
      const calls = readFileSync(logPath, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as string[]);
      return { status: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr, calls };
    };

    return { sandbox, repoRoot, run };
  };

  it('runs only the touched workspace packages once, in order first met', () => {
    const { run } = makeFixture();
    const single = run({
      CODETINDER_TARGET_FILE: 'packages/alpha/src/index.ts',
      CODETINDER_TARGET_FILES: JSON.stringify(['packages/alpha/src/index.ts']),
    });
    expect(single.status).toBe(0);
    expect(single.calls).toEqual([['--filter', '@demo/alpha', 'test']]);

    const multi = run({
      CODETINDER_TARGET_FILES: JSON.stringify([
        'packages/gamma/src/a.ts',
        'packages/alpha/src/cjs/helper.js',
        'packages/gamma/src/b.ts',
        'packages/alpha/src/$(echo nope); "quoted".ts',
      ]),
    });
    expect(multi.status).toBe(0);
    expect(multi.calls).toEqual([
      ['--filter', '@demo/gamma', 'test'],
      ['--filter', '@demo/alpha', 'test'],
    ]);
  });

  it('supports newline-delimited lists and skips packages without a test script', () => {
    const { run } = makeFixture();
    const skippedOnly = run({
      CODETINDER_TARGET_FILES: 'packages/beta/src/index.ts\n',
    });
    expect(skippedOnly.status).toBe(0);
    expect(skippedOnly.calls).toEqual([]);
    expect(skippedOnly.stdout).toContain('No tests to run: @demo/beta has no test script.');

    const mixed = run({
      CODETINDER_TARGET_FILES: 'packages/beta/src/a.ts\r\npackages/alpha/src/b.ts\n',
    });
    expect(mixed.status).toBe(0);
    expect(mixed.calls).toEqual([['--filter', '@demo/alpha', 'test']]);
  });

  it('propagates a failing package exit code without running later packages', () => {
    const { run } = makeFixture();
    const failed = run({
      FAIL_PACKAGE: '@demo/alpha',
      CODETINDER_TARGET_FILES: JSON.stringify([
        'packages/alpha/src/a.ts',
        'packages/gamma/src/b.ts',
      ]),
    });
    expect(failed.status).toBe(2);
    expect(failed.calls).toEqual([['--filter', '@demo/alpha', 'test']]);
  });

  it('falls back to the full test command when no target files are given', () => {
    const { run } = makeFixture();
    expect(run().calls).toEqual([['test']]);
    expect(run({ CODETINDER_TARGET_FILES: '[]' }).calls).toEqual([['test']]);
  });

  it('runs the full test command for root files when root has a test script, even without a name', () => {
    const { run } = makeFixture();
    const rootOnly = run({ CODETINDER_TARGET_FILES: JSON.stringify(['scripts/build.mjs']) });
    expect(rootOnly.status).toBe(0);
    expect(rootOnly.calls).toEqual([['test']]);

    const rootAndPackage = run({
      CODETINDER_TARGET_FILES: JSON.stringify(['scripts/build.mjs', 'packages/alpha/src/index.ts']),
    });
    expect(rootAndPackage.status).toBe(0);
    expect(rootAndPackage.calls).toEqual([['test']]);

    const corruptManifest = run({
      CODETINDER_TARGET_FILES: JSON.stringify(['packages/corrupt/src/index.ts']),
    });
    expect(corruptManifest.status).toBe(0);
    expect(corruptManifest.calls).toEqual([['test']]);
  });

  it('skips root files cleanly when root package.json has no test script, still testing touched packages', () => {
    const { run } = makeFixture({ rootManifest: { private: true } });
    const rootOnly = run({
      CODETINDER_TARGET_FILE: 'scripts/build.mjs',
      CODETINDER_TARGET_FILES: JSON.stringify(['scripts/build.mjs']),
    });
    expect(rootOnly.status).toBe(0);
    expect(rootOnly.calls).toEqual([]);
    expect(rootOnly.stdout).toContain('1 file(s) outside workspace packages');

    const rootAndPackage = run({
      CODETINDER_TARGET_FILES: JSON.stringify(['scripts/build.mjs', 'packages/alpha/src/index.ts']),
    });
    expect(rootAndPackage.status).toBe(0);
    expect(rootAndPackage.calls).toEqual([['--filter', '@demo/alpha', 'test']]);
  });

  it('ignores paths outside the repository and rejects invalid JSON shapes', () => {
    const { sandbox, run } = makeFixture();
    const outside = run({
      CODETINDER_TARGET_FILES: JSON.stringify([
        '../outside/index.ts',
        join(sandbox, 'outside/index.ts'),
        'packages/../../outside/a.ts',
        '',
      ]),
    });
    expect(outside.status).toBe(0);
    expect(outside.calls).toEqual([]);
    expect(outside.stdout).toContain('no workspace package holds the target file(s)');

    const badObject = run({ CODETINDER_TARGET_FILES: '{"file":"a.ts"}' });
    expect(badObject.status).not.toBe(0);
    expect(badObject.stderr).toContain('CODETINDER_TARGET_FILES must be a JSON array of paths');
  });

  it('uses the right workspace filter syntax for npm and yarn', () => {
    const npm = makeFixture({ manager: 'npm' });
    expect(npm.run({ CODETINDER_TARGET_FILE: 'packages/alpha/src/index.ts' }).calls).toEqual([
      ['--workspace', '@demo/alpha', 'test'],
    ]);
    expect(npm.run().calls).toEqual([['test']]);

    const yarn = makeFixture({ manager: 'yarn' });
    expect(yarn.run({ CODETINDER_TARGET_FILE: 'packages/alpha/src/index.ts' }).calls).toEqual([
      ['workspace', '@demo/alpha', 'test'],
    ]);
    expect(yarn.run().calls).toEqual([['test']]);
  });
});
