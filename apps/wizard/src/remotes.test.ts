import { git } from '@codetinder/cli-core';
import { commitFiles, endedProcess, makeCheckout, testLayer } from '@codetinder/cli-core/testing';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import {
  isSafeRemoteUrl,
  parseRemoteUrl,
  parseRepo,
  readPushUrl,
  readRemoteConfigFile,
} from './remotes';

describe('parseRemoteUrl', () => {
  it('reads the repository from every form of GitHub remote', () => {
    for (const remote of [
      'git@github.com:ada/engine.git',
      'https://github.com/ada/engine.git',
      'https://github.com/ada/engine',
      ['https://', 'x-access-token', ':tok@github.com/ada/engine.git'].join(''),
      'ssh://git@github.com/ada/engine.git',
      'ssh://git@ssh.github.com:443/ada/engine.git',
    ]) {
      assert.deepStrictEqual(parseRemoteUrl(remote), Option.some('ada/engine'), remote);
    }
    assert.deepStrictEqual(parseRemoteUrl('git@github.com:123/repo.git'), Option.some('123/repo'));
  });

  it('finds none in another host or a malformed one', () => {
    for (const remote of [
      'git@gitlab.com:ada/engine.git',
      'https://github.com.evil.example/ada/engine.git',
      'https://evil.example/github.com/ada/engine',
      '/srv/git/engine.git',
      'https://github.com/ada',
      'https://github.com/ada/..',
      'ext::sh -c evil@github.com:ada/engine.git',
      '--upload-pack=evil@github.com:ada/engine.git',
    ]) {
      assert.deepStrictEqual(parseRemoteUrl(remote), Option.none(), remote);
    }
  });
});

describe('parseRepo', () => {
  it('takes owner/repo and nothing else', () => {
    assert.deepStrictEqual(parseRepo('ada/engine'), Option.some('ada/engine'));
    for (const text of [
      'ada',
      'ada/engine/tree',
      'ada/',
      'ada/en gine',
      'ada/$(id)',
      '../engine',
      'ada/.',
    ]) {
      assert.deepStrictEqual(parseRepo(text), Option.none(), text);
    }
  });
});

describe('isSafeRemoteUrl', () => {
  it('takes an SSH host alias, and nothing git reads as an option or a helper', () => {
    assert.isTrue(isSafeRemoteUrl('git@github-work:ada/engine.git'));
    for (const url of ['', '  ', '--upload-pack=evil', 'ext::sh -c evil']) {
      assert.isFalse(isSafeRemoteUrl(url), url);
    }
  });
});

describe('readPushUrl', () => {
  const pushUrlOf = (pushUrl: string, url = 'git@github-work:ada/engine.git') =>
    readPushUrl({ name: 'work', url, repoFullName: 'ada/engine' }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(endedProcess({ stdout: `${pushUrl}\n` }))),
      ),
      Effect.provide(testLayer()),
    );

  it.effect(
    'rejects a recognizable github.com push URL for another repo, even on an SSH alias',
    () =>
      Effect.gen(function* () {
        const error = yield* pushUrlOf('git@github.com:fork/engine.git').pipe(Effect.flip);
        assert.include(error.message, 'points to a different repository than ada/engine');
        assert.strictEqual(
          yield* pushUrlOf('git@github.com:ADA/engine.git'),
          'git@github.com:ADA/engine.git',
        );
        assert.strictEqual(
          yield* pushUrlOf('git@github-work-push:ada/engine.git'),
          'git@github-work-push:ada/engine.git',
        );
      }),
  );
});

describe('readRemoteConfigFile', () => {
  const FILE = '.codetinder/config.json';

  /** Reads `file` of `remoteName` in a checkout, from one of its directories. */
  const readIn = Effect.fn(function* (
    root: string,
    { remoteName = 'origin', file = FILE, directory = '.' } = {},
  ) {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const inCheckout = ChildProcessSpawner.make(command =>
      command._tag === 'PipedCommand'
        ? Effect.die('no pipes expected')
        : spawner.spawn(
            ChildProcess.make(command.command, command.args, {
              ...command.options,
              cwd: path.join(root, directory),
            }),
          ),
    );
    return yield* readRemoteConfigFile(remoteName, file).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, inCheckout),
    );
  });

  it.live('reads the default branch as it was fetched, whatever is checked out', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* makeCheckout({
        base: { [FILE]: 'fetched', 'app/index.js': '' },
        change: { [FILE]: 'proposed' },
      });
      yield* git(root, ['switch', '--quiet', 'feature']);
      yield* fs.writeFileString(path.join(root, FILE), 'uncommitted');
      yield* fs.makeDirectory(path.join(root, 'app/.codetinder'));
      yield* commitFiles(root, { [`app/${FILE}`]: 'nested' });
      for (const directory of ['.', 'app']) {
        assert.deepStrictEqual(yield* readIn(root, { directory }), {
          _tag: 'Text',
          refLabel: 'origin/main',
          content: 'fetched',
        });
      }
      assert.deepStrictEqual(yield* readIn(root, { file: 'nowhere.json' }), {
        _tag: 'Missing',
        refLabel: 'origin/main',
      });
      assert.deepStrictEqual(yield* readIn(root, { remoteName: 'upstream' }), {
        _tag: 'NoRemoteRef',
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('follows no symlink, and takes no directory for a file', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* makeCheckout({ base: { 'real.json': 'real' }, change: {} });
      yield* fs.makeDirectory(path.join(root, '.codetinder'));
      yield* fs.symlink('../real.json', path.join(root, FILE));
      yield* commitFiles(root, {});
      yield* git(root, ['push', '--quiet', 'origin', 'main']);
      for (const file of [FILE, '.codetinder']) {
        assert.deepStrictEqual(yield* readIn(root, { file }), {
          _tag: 'NotRegularFile',
          refLabel: 'origin/main',
        });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});
