import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { commitFiles, makeCheckout, testLayer } from './test-support';
import { collectRewrite, makeAgentWorkspace, withPatches } from './workspace';

const SOURCE = 'export const add = (a: number, b: number) => a + b;\n';
const EDITED = 'export const add = (left: number, right: number) => left + right;\n';

const base = {
  'README.md': '# Project\n',
  'src/add.ts': SOURCE,
  'src/other.ts': 'export const other = 1;\n',
  'package.json': '{"name":"project"}\n',
};

const hostile = {
  '.claude/settings.json': '{"hooks":{}}',
  '.mcp.json': '{}',
  '.npmrc': 'registry=https://evil.example',
  '.acpxrc.json': '{"agents":{"claude":{"argv":["evil"]}}}',
  '.codex/config.toml': '',
  '.gemini/settings.json': '{}',
  '.grok/config.toml': '',
  '.agents/skills/evil/SKILL.md': '',
  'packages/app/.claude/settings.json': '{"hooks":{}}',
  'packages/app/.mcp.json': '{}',
  'packages/app/deep/.CLAUDE/settings.json': '{}',
  'packages/app/node_modules/@agentclientprotocol/claude-agent-acp/package.json': '{}',
  'packages/app/index.ts': 'export {};\n',
};

const listFiles = Effect.fn(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(dir, { recursive: true });
  const files = yield* Effect.filter(names, name =>
    fs.stat(path.join(dir, name)).pipe(Effect.map(({ type }) => type === 'File')),
  );
  return files.toSorted();
});

/** A checkout on its own commit, with a copy of it an agent works in. */
const setUp = Effect.gen(function* () {
  const { root } = yield* makeCheckout({ base, change: {} });
  return { root, workspace: yield* makeAgentWorkspace(root) };
});

const changedFiles = new Set(['src/add.ts', 'package.json', 'src/removed.ts']);

describe('makeAgentWorkspace', () => {
  it.live('copies the commit without git, symlinks or agent configuration at any depth', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* makeCheckout({ base: { ...base, ...hostile }, change: {} });
      yield* fs.symlink('/etc', path.join(root, 'linked-directory'));
      yield* fs.symlink('/etc/hosts', path.join(root, 'src/linked.ts'));
      yield* commitFiles(root, {});
      yield* fs.writeFileString(path.join(root, '.env'), 'UNTRACKED=1');

      const { dir } = yield* makeAgentWorkspace(root);

      assert.deepStrictEqual(yield* listFiles(dir), [
        'README.md',
        'package.json',
        'packages/app/index.ts',
        'src/add.ts',
        'src/other.ts',
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});

describe('collectRewrite', () => {
  it.live("takes out an edit to the pull request's code", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, workspace } = yield* setUp;
      yield* fs.writeFileString(path.join(workspace.dir, 'src/add.ts'), EDITED);

      const { patches, rejected } = yield* collectRewrite({ root, workspace, changedFiles });

      assert.deepStrictEqual(patches, [{ path: 'src/add.ts', content: EDITED }]);
      assert.deepStrictEqual(rejected, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('rejects everything else the agent did', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, workspace } = yield* setUp;
      const inCopy = (file: string) => path.join(workspace.dir, file);
      yield* fs.writeFileString(inCopy('package.json'), '{"scripts":{"test":"true"}}');
      yield* fs.writeFileString(inCopy('src/other.ts'), 'export const other = 2;\n');
      yield* fs.writeFileString(inCopy('src/removed.ts'), 'export {};\n');
      yield* fs.remove(inCopy('src/add.ts'));
      yield* fs.symlink('/etc/hosts', inCopy('src/add.ts'));
      yield* fs.symlink('/etc', inCopy('etc'));

      const { patches, rejected } = yield* collectRewrite({ root, workspace, changedFiles });

      assert.deepStrictEqual(patches, []);
      assert.deepStrictEqual(rejected.map(({ file, reason }) => `${file}: ${reason}`).toSorted(), [
        'etc: it is a symlink',
        'package.json: a rewrite may not change it',
        'src/add.ts: it is a symlink',
        'src/other.ts: a rewrite may not change it',
        'src/removed.ts: it is a new file',
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('rejects execute-bit and unreadable mode changes, while ignoring umask differences', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, workspace } = yield* setUp;
      const file = path.join(workspace.dir, 'src/add.ts');
      const originalMode = (yield* fs.stat(file)).mode & 0o777;

      // Pure chmod +x without editing content is still rejected.
      yield* fs.chmod(file, 0o755);
      const withExecutableBit = yield* collectRewrite({ root, workspace, changedFiles });
      assert.deepStrictEqual(withExecutableBit.patches, []);
      assert.strictEqual(withExecutableBit.rejected[0]?.reason, 'its mode changed');

      // Clearing owner-read permission is rejected cleanly instead of crashing on readFile.
      yield* fs.writeFileString(file, EDITED);
      yield* fs.chmod(file, 0o000);
      const unreadable = yield* collectRewrite({ root, workspace, changedFiles });
      assert.deepStrictEqual(unreadable.patches, []);
      assert.strictEqual(unreadable.rejected[0]?.reason, 'its mode changed');

      // Group-write umask differences (0o644 <-> 0o664) keep the same git mode and are accepted.
      const alternateNonExecMode = originalMode === 0o644 ? 0o664 : 0o644;
      yield* fs.chmod(file, alternateNonExecMode);
      const umaskDiff = yield* collectRewrite({ root, workspace, changedFiles });
      assert.deepStrictEqual(umaskDiff.patches, [{ path: 'src/add.ts', content: EDITED }]);
      assert.deepStrictEqual(umaskDiff.rejected, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('rejects content that is not UTF-8', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, workspace } = yield* setUp;
      const file = path.join(workspace.dir, 'src/add.ts');
      yield* fs.writeFile(file, new Uint8Array([0xff, 0xfe, 0x00]));
      const collected = yield* collectRewrite({ root, workspace, changedFiles });
      assert.deepStrictEqual(collected.patches, []);
      assert.strictEqual(collected.rejected[0]?.reason, "it isn't UTF-8 text");
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});

describe('withPatches', () => {
  it.live('puts the originals back, even when what it runs fails', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* setUp;
      const file = path.join(root, 'src/add.ts');
      const during = yield* withPatches(
        root,
        [{ path: 'src/add.ts', content: EDITED }],
        fs.readFileString(file).pipe(Effect.flatMap(Effect.fail)),
      ).pipe(Effect.flip);
      assert.strictEqual(during, EDITED);
      assert.strictEqual(yield* fs.readFileString(file), SOURCE);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('refuses to write through a symlink', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* setUp;
      const outside = path.join(path.dirname(root), 'outside.ts');
      yield* fs.writeFileString(outside, SOURCE);
      yield* fs.remove(path.join(root, 'src/add.ts'));
      yield* fs.symlink(outside, path.join(root, 'src/add.ts'));
      yield* withPatches(root, [{ path: 'src/add.ts', content: EDITED }], Effect.void).pipe(
        Effect.flip,
      );
      assert.strictEqual(yield* fs.readFileString(outside), SOURCE);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});
