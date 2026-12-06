import { describe, expect, it } from 'vitest';
import { generateTask } from './generate-task';
import type { Principle } from './principles';
import type { Question } from './questions';
import { renderTask } from './tasks';
import { oneLine } from './verify';

const principles: Principle[] = [
  { id: 'early-returns', section: 'General', strength: 'strong', statement: 'Return early.' },
];

const languagePrinciples: Principle[] = [
  ...principles,
  { id: 'readonly-fields', section: 'TypeScript', strength: 'moderate', statement: 'Readonly.' },
  { id: 'comprehensions', section: 'Python', strength: 'tentative', statement: 'Comprehend.' },
];

const questions: Question[] = [
  {
    id: 'name-intermediate-values',
    statement: 'Name an intermediate value before using it.',
    supports: { likes: 3, dislikes: 1 },
    opposes: { likes: 0, dislikes: 2 },
    roundsSinceJudged: 3,
  },
  {
    id: 'early-returns',
    statement: 'Return early.',
    supports: { likes: 4, dislikes: 0 },
    opposes: { likes: 0, dislikes: 0 },
    roundsSinceJudged: 0,
  },
  {
    id: 'lookup-tables',
    statement: 'Map a fixed set of cases with a lookup table.',
    supports: { likes: 0, dislikes: 0 },
    opposes: { likes: 0, dislikes: 0 },
    roundsSinceJudged: null,
  },
  {
    id: 'ternary-over-if',
    statement: 'Choose a value with a ternary.',
    supports: { likes: 1, dislikes: 1 },
    opposes: { likes: 0, dislikes: 0 },
    roundsSinceJudged: 2,
  },
];

const mergeRequestFiles = ['src/f.ts', 'README.md'];

const sampleDiff = 'diff --git a/src/f.ts b/src/f.ts\n+function f() { return 1; }';

const printTask = (
  args: { principles?: readonly Principle[]; questions?: readonly Question[] } = {},
) =>
  renderTask(
    generateTask({
      mergeRequestIid: 42,
      diff: sampleDiff,
      mergeRequestFiles,
      principles: args.principles ?? [],
      questions: args.questions ?? [],
    }),
  );

describe('renderTask', () => {
  it('prints the instructions with the diff, then a standalone JSON Schema of the answer', () => {
    const [instructions, schema] = printTask().split(
      'One JSON document matching this JSON Schema:',
    );
    expect(instructions).toContain('merge request !42');
    expect(instructions).toContain('## The diff');
    expect(instructions).toContain(sampleDiff);
    if (schema === undefined) throw new Error('expected JSON Schema section');
    expect(JSON.parse(schema)).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      anyOf: [
        { type: 'object', required: expect.arrayContaining(['target', 'cards']) },
        { type: 'object', required: ['declined'] },
      ],
    });
  });

  it('uses pull request wording and #N reference on GitHub', () => {
    const printed = renderTask(
      generateTask({
        mergeRequestIid: 42,
        diff: sampleDiff,
        mergeRequestFiles,
        principles: [],
        questions: [],
        platform: 'github',
      }),
    );
    expect(printed).toContain('# Generate a CodeTinder round for pull request #42');
    expect(printed).toContain("The pull request's head branch is checked out.");
    expect(printed).toContain("Read the pull request's diff below.");
    expect(printed.toLowerCase()).not.toContain('merge request');
    expect(printed).not.toContain('!42');
  });
});

describe('generateTask', () => {
  describe('the principles', () => {
    it("shows only the General principles and the sections of the merge request's languages", () => {
      const printed = printTask({ principles: languagePrinciples });
      expect(printed).toContain('### General\n\n- early-returns (strong): Return early.');
      expect(printed).toContain('### TypeScript\n\n- readonly-fields (moderate): Readonly.');
      expect(printed).not.toContain('comprehensions');
    });

    it('shows both the C and C++ sections for an MR that changes only a .h header', () => {
      const printed = renderTask(
        generateTask({
          mergeRequestIid: 42,
          diff: sampleDiff,
          mergeRequestFiles: ['include/x.h'],
          principles: [
            ...principles,
            {
              id: 'raii',
              section: 'C++',
              strength: 'strong',
              statement: 'Own resources with RAII.',
            },
            { id: 'no-vla', section: 'C', strength: 'moderate', statement: 'Avoid VLAs.' },
          ],
          questions: [],
        }),
      );
      expect(printed).toContain('### C++\n\n- raii (strong): Own resources with RAII.');
      expect(printed).toContain('### C\n\n- no-vla (moderate): Avoid VLAs.');
    });

    it('says there are no confirm or challenge cards when the project has no principles', () => {
      expect(printTask()).toContain('None yet, so there are no confirm or challenge cards.');
    });
  });

  describe('the exceptions', () => {
    const nameValues: Principle = {
      id: 'name-intermediate-values',
      section: 'General',
      strength: 'moderate',
      statement: 'Bind a non-trivial sub-expression to a named const.',
      exception: {
        id: 'inline-single-use-calls',
        strength: 'tentative',
        statement: 'A value used once that is a single call stays inline.',
      },
    };
    const pythonException: Principle = {
      ...languagePrinciples[2]!,
      exception: { id: 'loops-with-side-effects', strength: 'tentative', statement: 'Loop.' },
    };
    const boundaries = (printed: string) =>
      printed.split('## Where the exceptions stop')[1]!.split("## The project's resting")[0]!;

    it('lists each exception with its principle, as the boundaries a card can test', () => {
      expect(boundaries(printTask({ principles: [...languagePrinciples, nameValues] }))).toContain(
        `- \`inline-single-use-calls\`, the exception to \`name-intermediate-values\`
  - principle: Bind a non-trivial sub-expression to a named const.
  - exception: A value used once that is a single call stays inline.`,
      );
    });

    it("lists only the exceptions of the merge request's languages", () => {
      const printed = printTask({
        principles: [...languagePrinciples.slice(0, 2), pythonException],
      });
      expect(printed).not.toContain('loops-with-side-effects');
      expect(oneLine(boundaries(printed))).toContain('no boundary cards');
    });

    it('settles a question on an exception, so no explore card asks it', () => {
      const printed = printTask({
        principles: [nameValues],
        questions: [{ ...questions[2]!, id: 'inline-single-use-calls' }],
      });
      expect(printed.split("## The project's open questions")[1]).not.toContain(
        'inline-single-use-calls',
      );
    });
  });

  describe('the questions', () => {
    const [resting, open] = printTask({ principles, questions })
      .split("## The project's resting questions")[1]!
      .split("## The project's open questions");

    it('shows the open ones with their age and swipes as evidence for and against', () => {
      // Likes on supporting cards and dislikes on opposing ones count for the principle.
      expect(open).toContain(
        '- name-intermediate-values: Name an intermediate value before using it. (age 3; 5 for, 1 against)',
      );
      expect(open).toContain(
        '- lookup-tables: Map a fixed set of cases with a lookup table. (not judged lately; not swiped yet)',
      );
      expect(resting).not.toContain('lookup-tables');
    });

    it('shows the resting ones, settled or open, under their own heading, not among the open', () => {
      expect(resting).toContain('- early-returns: Return early. (age 0; 4 for, 0 against)');
      expect(resting).toContain(
        '- ternary-over-if: Choose a value with a ternary. (age 2; 1 for, 1 against)',
      );
      expect(open).not.toContain('early-returns');
      expect(open).not.toContain('ternary-over-if');
    });

    it('leaves out of the open a question the doc holds a principle on, when it is not resting', () => {
      const printed = printTask({
        principles,
        questions: [{ ...questions[1]!, roundsSinceJudged: 5 }],
      });
      expect(printed).not.toContain('- early-returns: Return early.');
    });

    it('settles a question on a principle of a section the task leaves out', () => {
      const printed = printTask({
        principles: languagePrinciples,
        questions: [{ ...questions[0]!, id: 'comprehensions' }],
      });
      expect(printed).not.toContain('comprehensions');
    });

    it('renders (none) when both question sections are empty', () => {
      const printed = printTask({ principles });
      const [emptyResting, emptyOpen] = printed
        .split("## The project's resting questions")[1]!
        .split("## The project's open questions");
      expect(emptyResting).toContain('\n\n(none)\n');
      expect(emptyOpen?.split('## The diff')[0]).toContain('\n\n(none)\n');
    });
  });
});
