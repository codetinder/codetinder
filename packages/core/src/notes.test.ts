import { describe, expect, it } from '@effect/vitest';
import { code } from './fence';
import type { LearnOutcome, PrincipleChange } from './learn';
import {
  learnNote,
  noCodeNote,
  plain,
  proposalCommitMessage,
  proposalDescription,
  proposalTitle,
  roundNote,
  skippedNote,
} from './notes';

const sampleRound = {
  target: { symbol: 'formatSummary', file: 'src/summary.ts', text: 'function formatSummary() {}' },
  cards: ['c1', 'c2', 'c3'].map(id => ({
    id,
    operation: 'Rename Variable',
    change: 'Renamed a variable.',
    principle: { id: 'clear-names', statement: 'Name variables for what they hold.' },
    stance: 'supports' as const,
    kind: 'explore' as const,
    after: `${id} text`,
  })),
  reason: 'it has intricate branching',
};

const sampleUrl = 'https://codetinder.dev/rounds/019345a1b2c3';

describe('code', () => {
  it('wraps text in single backticks when no backticks are present', () => {
    expect(code('formatSummary')).toBe('`formatSummary`');
  });

  it('uses a longer backtick fence when text contains backticks', () => {
    expect(code('a`b')).toBe('``a`b``');
  });

  it('pads with spaces when text starts or ends with backticks', () => {
    expect(code('`foo`')).toBe('`` `foo` ``');
    expect(code('`foo')).toBe('`` `foo ``');
    expect(code('foo`')).toBe('`` foo` ``');
  });
});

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

describe('roundNote', () => {
  it.each(['mischievous', 'plain'] as const)(
    'includes symbol, file, count, link, QR image and round command in %s tone',
    tone => {
      const note = roundNote({
        tone,
        round: sampleRound,
        url: sampleUrl,
        serviceAccount: 'ai-codetinder-acme',
        isFresh: false,
      });
      expect(note).toContain('`formatSummary`');
      expect(note).toContain('`src/summary.ts`');
      expect(note).toContain('It has intricate branching.');
      expect(note).toContain('3 ');
      expect(note).toContain(`(${sampleUrl})`);
      expect(note).toContain(`(${sampleUrl}/qr.png){width=140 height=140}`);
      expect(note).toContain('`@ai-codetinder-acme round`');
      expect(note).not.toContain('explore questions');
      expect(note.startsWith('💘')).toBe(tone === 'mischievous');
    },
  );

  it('includes eligible card count when given, and marks fresh rounds in the heading', () => {
    for (const tone of ['mischievous', 'plain'] as const) {
      const note = roundNote({
        tone,
        round: sampleRound,
        url: sampleUrl,
        serviceAccount: 'ai-codetinder-acme',
        isFresh: true,
        eligibleCards: 2,
      });
      expect(note.split('\n')[0]?.toLowerCase()).toContain('fresh round');
      expect(note).toContain('2 of these 3 cards explore questions');
      expect(note).toContain('last 3 judged rounds');
    }
  });

  it('escapes backticks in symbol and neutralises pings and newlines in reason', () => {
    const note = roundNote({
      tone: 'plain',
      round: {
        target: { symbol: '`danger`', file: 'src/lib.ts', text: 'function danger() {}' },
        cards: sampleRound.cards,
        reason: 'check this out:\n@all review #42\nand !100 immediately',
      },
      url: sampleUrl,
      serviceAccount: 'ai-codetinder-acme',
      isFresh: false,
    });
    expect(note).toContain('`` `danger` ``');
    expect(note).toContain(
      'Check this out: @\u200Ball review #\u200B42 and !\u200B100 immediately.',
    );
  });
});

describe('skippedNote', () => {
  it('sentence-cases the reason and appends a trailing period only when missing', () => {
    expect(skippedNote({ tone: 'mischievous', reason: 'only 2 cards passed' })).toContain(
      '\n\nOnly 2 cards passed.\n\n',
    );
    for (const reason of [
      'Already ends with a dot.',
      'Why would anyone taste a lockfile?',
      'The function is one long template literal…',
    ]) {
      expect(skippedNote({ tone: 'plain', reason })).toContain(`\n\n${reason}\n\n`);
    }
  });

  it('neutralises pings and collapses newlines in skipped note reason', () => {
    const note = skippedNote({ tone: 'plain', reason: 'failed due to @team\nin #99' });
    expect(note).toContain('Failed due to @\u200Bteam in #\u200B99.');
  });
});

const blockedTests = {
  stage: 'tests',
  diagnosis: { _tag: 'BlockedHosts', hosts: ['api.example.com'] },
  outputTail: 'FAIL src/api.test.ts\nError: getaddrinfo ENOTFOUND api.example.com',
} as const;

describe('skippedNote for the sandbox', () => {
  it.each(['mischievous', 'plain'] as const)(
    'reports blocked hosts, allow-list location and output details in %s tone',
    tone => {
      const note = skippedNote({
        tone,
        reason: 'ignored when environment is set',
        environment: blockedTests,
      });
      expect(note).toContain('`api.example.com`');
      expect(note).toContain('`network_policy.allowed_domains`');
      expect(note).toContain('`.gitlab/duo/agent-config.yml`');
      expect(note).toContain('`test` in `.codetinder/config.json`');
      expect(note).toContain('<details><summary>Output</summary>');
      expect(note).toContain('ENOTFOUND api.example.com');
      expect(note.startsWith('💔')).toBe(tone === 'mischievous');
    },
  );

  it('links the sandbox fix MR, distinguishing new from already open', () => {
    const note = (tone: 'mischievous' | 'plain', isNew: boolean) =>
      skippedNote({
        tone,
        reason: 'x',
        environment: blockedTests,
        sandboxFix: { iid: 12, isNew },
      });
    expect(note('mischievous', true)).toContain('opened **!12**');
    expect(note('mischievous', false)).toContain('fix is in **!12**');
    expect(note('plain', true)).toContain('opened **!12**');
    expect(note('plain', false)).toContain('fix is in **!12**');
  });

  it('handles TimedOut, ReadOnlyPaths, MissingLibraries and Unknown diagnoses', () => {
    const timedOut = skippedNote({
      tone: 'mischievous',
      reason: 'x',
      environment: { stage: 'install', diagnosis: { _tag: 'TimedOut' }, outputTail: '' },
    });
    expect(timedOut).toContain('time limit');
    expect(timedOut).toContain('`install` in `.codetinder/config.json`');
    expect(timedOut).not.toContain('<details>');

    const readOnly = skippedNote({
      tone: 'plain',
      reason: 'x',
      environment: {
        stage: 'install',
        diagnosis: { _tag: 'ReadOnlyPaths', paths: ['/opt/cache/.npm'] },
        outputTail: 'EROFS',
      },
    });
    expect(readOnly).toContain('`/opt/cache/.npm`');
    expect(readOnly).toContain('`/tmp`');
    expect(readOnly).toContain('<details><summary>Output</summary>');

    const missingLib = skippedNote({
      tone: 'plain',
      reason: 'x',
      environment: {
        stage: 'install',
        diagnosis: { _tag: 'MissingLibraries', libraries: ['libatomic.so.1'] },
        outputTail: 'cannot open shared object file',
      },
    });
    expect(missingLib).toContain('`libatomic.so.1`');
    expect(missingLib).toContain('`microdnf install -y libatomic`');
    expect(missingLib).toContain('`setup_script`');

    const unknownWithOutput = (stage: 'install' | 'tests') =>
      skippedNote({
        tone: 'plain',
        reason: 'x',
        environment: { stage, diagnosis: { _tag: 'Unknown' }, outputTail: 'boom' },
      });
    expect(unknownWithOutput('tests')).toContain('`test` in `.codetinder/config.json`');
    expect(unknownWithOutput('install')).toContain('`install` in `.codetinder/config.json`');

    const unknownSilent = skippedNote({
      tone: 'plain',
      reason: 'x',
      environment: { stage: 'install', diagnosis: { _tag: 'Unknown' }, outputTail: '  \n' },
    });
    expect(unknownSilent).toContain('printed no output');
    expect(unknownSilent).not.toContain('<details>');
  });

  it('shows command and exit code both with and without output', () => {
    const base = {
      stage: 'install',
      diagnosis: { _tag: 'Unknown' },
      command: "npx --yes -p node@26 -- sh -c 'pnpm install'",
      exitCode: 127,
    } as const;
    const withOutput = skippedNote({
      tone: 'plain',
      reason: 'x',
      environment: { ...base, outputTail: 'boom' },
    });
    expect(withOutput).toContain(
      "It ran `npx --yes -p node@26 -- sh -c 'pnpm install'` and exited with code 127.",
    );
    expect(withOutput).toContain('<details><summary>Output</summary>');

    const silent = skippedNote({
      tone: 'mischievous',
      reason: 'x',
      environment: { ...base, outputTail: '' },
    });
    expect(silent).toContain('exited with code 127');
    expect(silent).not.toContain('<details>');
  });

  it('redacts URL credentials and defuses pings inside output details', () => {
    const note = skippedNote({
      tone: 'plain',
      reason: 'x',
      environment: {
        stage: 'install',
        diagnosis: { _tag: 'Unknown' },
        outputTail:
          'proxy http://srt.abc:s3cret@localhost:3128/ refused\nGET https://example.test/x\ncc @all #12',
      },
    });
    expect(note).not.toContain('s3cret');
    expect(note).not.toContain('srt.abc');
    expect(note).toContain('localhost:3128');
    expect(note).toContain('example.test/x');
    expect(note).toContain('cc @\u200Ball #\u200B12');
  });
});

describe('noCodeNote', () => {
  it('names up to three files and summarises the remainder as a count', () => {
    expect(noCodeNote({ tone: 'mischievous', files: ['README.md'] })).toContain('only `README.md`');
    expect(
      noCodeNote({ tone: 'plain', files: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'] }),
    ).toContain('only `a.md`, `b.md`, `c.md`, and 2 more');
  });
});

const sampleChanges: PrincipleChange[] = [
  {
    _tag: 'Added',
    principle: {
      id: 'early-returns',
      section: 'General',
      strength: 'tentative',
      statement: 'Return early instead of nesting conditionals.',
    },
  },
  {
    _tag: 'Strengthened',
    principle: {
      id: 'small-functions',
      section: 'General',
      strength: 'strong',
      statement: 'Keep functions short.',
    },
  },
  {
    _tag: 'Dropped',
    principle: {
      id: 'for-loops',
      section: 'General',
      strength: 'moderate',
      statement: 'Prefer for loops.',
    },
  },
];

const sampleProposed = {
  _tag: 'Proposed',
  skipped: [],
  principles: { _tag: 'Learned', changes: sampleChanges },
  writtenRules: [],
  rewrite: {
    _tag: 'Applied',
    summary: 'flattened the branching with early returns',
    files: ['src/summary.ts', 'src/format.ts'],
    testCommand: 'pnpm test',
  },
  delivery: { _tag: 'MergeRequest', iid: 13 },
} as const satisfies LearnOutcome;

describe('learnNote', () => {
  it.each(['mischievous', 'plain'] as const)(
    'lists principle changes, rewrite files/command and proposal MR in %s tone',
    tone => {
      const note = learnNote({ tone, outcome: sampleProposed });
      expect(note).toContain(
        '- **Added** `early-returns` (tentative): Return early instead of nesting conditionals.',
      );
      expect(note).toContain(
        '- **Strengthened** `small-functions` (strong): Keep functions short.',
      );
      expect(note).toContain('- **Dropped** `for-loops` (moderate): Prefer for loops.');
      expect(note).toContain('Flattened the branching with early returns.');
      expect(note).toContain('`pnpm test`');
      expect(note).toContain('`src/summary.ts`, `src/format.ts`');
      expect(note).toContain('**!13**');
      expect(note.startsWith('💘')).toBe(tone === 'mischievous');
    },
  );

  it('notes confirmed principles when changes are empty, and adds a reformat note when Reformatted', () => {
    const learnedEmpty = {
      ...sampleProposed,
      principles: { _tag: 'Learned', changes: [] },
    } as const;
    for (const tone of ['mischievous', 'plain'] as const) {
      expect(learnNote({ tone, outcome: learnedEmpty })).toContain('confirmed');
      expect(learnNote({ tone, outcome: learnedEmpty })).not.toContain('.codetinder/principles.md');
    }

    const reformatted = {
      ...sampleProposed,
      principles: { _tag: 'Reformatted', changes: [] },
    } as const;
    for (const tone of ['mischievous', 'plain'] as const) {
      expect(learnNote({ tone, outcome: reformatted })).toContain('`.codetinder/principles.md`');
    }
  });

  it('labels non-General sections, moves, narrowed exceptions and exception parent ids', () => {
    const note = learnNote({
      tone: 'plain',
      outcome: {
        ...sampleProposed,
        principles: {
          _tag: 'Learned',
          changes: [
            {
              _tag: 'Added',
              principle: {
                id: 'readonly-types',
                section: 'TypeScript',
                strength: 'moderate',
                statement: 'Mark fields readonly.',
              },
            },
            {
              _tag: 'Moved',
              principle: {
                id: 'no-any',
                section: 'TypeScript',
                strength: 'moderate',
                statement: 'Avoid any.',
              },
            },
            {
              _tag: 'Narrowed',
              principle: {
                id: 'name-values',
                section: 'General',
                strength: 'strong',
                statement: 'Name values.',
              },
              exception: {
                id: 'inline-once',
                section: 'General',
                strength: 'tentative',
                statement: 'Inline a value used once.',
                parentId: 'name-values',
              },
            },
            {
              _tag: 'Weakened',
              principle: {
                id: 'keep-guards',
                section: 'TypeScript',
                strength: 'tentative',
                statement: 'Keep guards.',
                parentId: 'guards',
              },
            },
          ],
        },
      },
    });
    expect(note).toContain(
      '- **Added** `readonly-types` (moderate, TypeScript): Mark fields readonly.',
    );
    expect(note).toContain('- **Moved to TypeScript** `no-any` (moderate, TypeScript): Avoid any.');
    expect(note).toContain(
      '- **Narrowed** `name-values` (strong): Name values. Except `inline-once` (tentative): Inline a value used once.',
    );
    expect(note).toContain(
      '- **Weakened** `keep-guards` (tentative, TypeScript, exception to `guards`): Keep guards.',
    );
  });

  it('lists removed, reworded and skipped written rules and truncates long quoted rules', () => {
    const longRule = 'x'.repeat(160);
    const edit = {
      path: 'CONTRIBUTING.md',
      rule: 'Always write an `else` branch.',
      replacement: '',
      principleId: 'early-returns',
    } as const;
    const outcome = {
      ...sampleProposed,
      writtenRules: [
        { _tag: 'Updated', edit },
        { _tag: 'Updated', edit: { ...edit, path: 'AGENTS.md', replacement: 'Return early.' } },
        {
          _tag: 'Skipped',
          edit: { ...edit, path: 'CLAUDE.md', rule: longRule },
          reason: "the rule isn't in the file as quoted",
        },
      ],
    } as const;
    const note = learnNote({ tone: 'plain', outcome });
    expect(note).toContain(
      'Updated `CONTRIBUTING.md`: removed the rule “Always write an `else` branch.”',
    );
    expect(note).toContain(
      'Updated `AGENTS.md`: the rule “Always write an `else` branch.” now reads “Return early.”',
    );
    expect(note).toContain(`Couldn't update \`CLAUDE.md\` (the rule isn't in the file as quoted)`);
    expect(note).toContain(`“${'x'.repeat(139)}…”`);
  });

  it('formats Pushed and MergeRequestInsteadOfPush deliveries', () => {
    const commitUrl = 'https://gitlab.com/acme/shop/-/commit/abc123';
    for (const tone of ['mischievous', 'plain'] as const) {
      expect(
        learnNote({
          tone,
          outcome: { ...sampleProposed, delivery: { _tag: 'Pushed', commitUrl } },
        }),
      ).toContain(`**[See the commit →](${commitUrl})**`);

      const fallback = learnNote({
        tone,
        outcome: {
          ...sampleProposed,
          delivery: { _tag: 'MergeRequestInsteadOfPush', iid: 14 },
        },
      });
      expect(fallback).toContain('**!14**');
      expect(fallback).toContain('protected');
    }
  });

  it('neutralises pings in principle statements, rewrite summary, testCommand and dropped reason', () => {
    const applied = learnNote({
      tone: 'plain',
      outcome: {
        ...sampleProposed,
        principles: {
          _tag: 'Learned',
          changes: [
            {
              _tag: 'Reworded',
              principle: {
                id: 'naming',
                section: 'General',
                strength: 'moderate',
                statement: 'Ask @all before !3.',
              },
            },
          ],
        },
        rewrite: {
          _tag: 'Applied',
          summary: 'renamed for #7',
          files: ['src/a.ts'],
          testCommand: 'npm test @all',
        },
      },
    });
    expect(applied).toContain('Ask @\u200Ball before !\u200B3.');
    expect(applied).toContain('Renamed for #\u200B7.');
    expect(applied).toContain('`npm test @\u200Ball`');

    const dropped = learnNote({
      tone: 'plain',
      outcome: {
        ...sampleProposed,
        rewrite: { _tag: 'Dropped', reason: 'the tests failed twice\nsee #42' },
      },
    });
    expect(dropped).toContain('The tests failed twice see #\u200B42.');
  });

  it('includes sandbox cause on a dropped rewrite for both Proposed and NothingToPropose', () => {
    const proposed = learnNote({
      tone: 'mischievous',
      outcome: {
        ...sampleProposed,
        principles: { _tag: 'Learned', changes: [] },
        rewrite: { _tag: 'Dropped', reason: 'sandbox', environment: blockedTests },
        delivery: { _tag: 'MergeRequest', iid: 14 },
      },
    });
    expect(proposed).toContain('Just the principles this time.');
    expect(proposed).toContain('`api.example.com`');
    expect(proposed).toContain('**!14**');

    const nothing = learnNote({
      tone: 'mischievous',
      outcome: {
        _tag: 'NothingToPropose',
        skipped: [],
        writtenRules: [],
        rewrite: {
          _tag: 'Dropped',
          reason: 'sandbox',
          environment: blockedTests,
          sandboxFix: { iid: 12, isNew: true },
        },
      },
    });
    expect(nothing).toContain('`api.example.com`');
    expect(nothing).toContain('opened **!12**');
    expect(nothing).not.toContain('Just the principles this time');
  });

  it('surfaces skipped operations and skipped written rules even when NothingToPropose', () => {
    const note = learnNote({
      tone: 'plain',
      outcome: {
        _tag: 'NothingToPropose',
        skipped: [
          { operation: { op: 'drop', id: 'nowhere' }, reason: '"nowhere" is not in the doc' },
        ],
        writtenRules: [
          {
            _tag: 'Skipped',
            edit: {
              path: 'CONTRIBUTING.md',
              rule: 'Always write else.',
              replacement: '',
              principleId: 'early-returns',
            },
            reason: "the rule isn't in the file as quoted",
          },
        ],
        rewrite: { _tag: 'Unchanged' },
      },
    });
    expect(note).toContain('- drop `nowhere`: "nowhere" is not in the doc');
    expect(note).toContain("Couldn't update `CONTRIBUTING.md`");
    expect(note).toContain('`early-returns`');
  });

  it('reports the reason and retry cue when learning fails', () => {
    const outcome = {
      _tag: 'Failed',
      reason: 'the agent never answered',
      writtenRules: [],
    } as const;
    for (const tone of ['mischievous', 'plain'] as const) {
      const note = learnNote({ tone, outcome });
      expect(note).toContain('The agent never answered.');
      expect(note).toContain('**Done**');
    }
  });
});

describe('proposalTitle and proposalDescription', () => {
  it('references the target merge request in both tones', () => {
    for (const tone of ['mischievous', 'plain'] as const) {
      expect(proposalTitle({ tone, mergeRequestIid: 12 })).toContain('!12');
      const description = proposalDescription({
        tone,
        mergeRequestIid: 12,
        proposal: sampleProposed,
      });
      expect(description).toContain('!12');
      expect(description).toContain('`early-returns`');
      expect(description).toContain('`src/summary.ts`, `src/format.ts`');
      expect(description).not.toContain('this MR');
    }
  });
});

describe('proposalCommitMessage', () => {
  it('lists changed principles and updated (not skipped) written rules', () => {
    const edit = {
      path: 'CONTRIBUTING.md',
      rule: 'r',
      replacement: '',
      principleId: 'early-returns',
    } as const;
    expect(
      proposalCommitMessage({
        roundId: '019345a1b2c3',
        mergeRequestIid: 12,
        principles: { _tag: 'Learned', changes: sampleChanges },
        writtenRules: [
          { _tag: 'Updated', edit },
          { _tag: 'Updated', edit: { ...edit, path: 'AGENTS.md', replacement: 'Return early.' } },
          { _tag: 'Skipped', edit: { ...edit, path: 'CLAUDE.md' }, reason: 'missing' },
        ],
      }),
    ).toBe(`style: apply the coding principles learned in round 019345a1b2c3

Learned from the swipes on !12:
- added early-returns (tentative)
- strengthened small-functions (strong)
- dropped for-loops (moderate)

Brought the written rules in line:
- removed a rule in CONTRIBUTING.md that early-returns contradicts
- reworded a rule in AGENTS.md that early-returns contradicts`);
  });

  it('notes confirmed principles and optional reformat when none changed', () => {
    const confirmed = proposalCommitMessage({
      roundId: '019345a1b2c3',
      mergeRequestIid: 12,
      principles: { _tag: 'Learned', changes: [] },
      writtenRules: [],
    });
    expect(confirmed).toBe(
      'style: apply the coding principles learned in round 019345a1b2c3\n\nThe swipes on !12 confirmed the principles as they are.',
    );

    const reformatted = proposalCommitMessage({
      roundId: '019345a1b2c3',
      mergeRequestIid: 12,
      principles: { _tag: 'Reformatted', changes: [] },
      writtenRules: [],
    });
    expect(reformatted).toContain(
      "Rewrote .codetinder/principles.md in CodeTinder's current format.",
    );
  });
});
