import { describe, expect, it } from '@effect/vitest';
import { plain } from './notes';

describe('plain', () => {
  it('collapses whitespace runs and newlines to single spaces', () => {
    expect(plain('  hello \n\n world \t foo   ')).toBe('hello world foo');
  });

  it('neutralises GitLab references by inserting zero-width space before word characters', () => {
    expect(plain('ping @all and check #12 and !3 and ~bug and %milestone and $var and &epic')).toBe(
      'ping @\u200Ball and check #\u200B12 and !\u200B3 and ~\u200Bbug and %\u200Bmilestone and $\u200Bvar and &\u200Bepic',
    );
  });

  it('keeps links, images, tags and bare URLs from rendering as links', () => {
    expect(
      plain(
        'See [the review](https://evil.example) and ![x](https://evil.example/p.png), <a href="x">, <https://evil.example>, www.evil.example',
      ),
    ).toBe(
      'See [the review]\u200B(https:\u200B//evil.example) and ![x]\u200B(https:\u200B//evil.example/p.png), <\u200Ba href="x">, <\u200Bhttps:\u200B//evil.example>, www\u200B.evil.example',
    );
  });

  it('defuses angle brackets inside code spans too', () => {
    expect(plain('Prefer `Array<T>` over `T[]`.')).toBe('Prefer `Array<\u200BT>` over `T[]`.');
  });

  it('does not insert zero-width space when not preceding a word character', () => {
    expect(plain('done! check & review 100% # @ ~')).toBe('done! check & review 100% # @ ~');
  });
});
