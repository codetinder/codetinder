import { assert, describe, it } from '@effect/vitest';
import * as Option from 'effect/Option';
import { parseRemoteUrl, parseRepo } from './remotes';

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
