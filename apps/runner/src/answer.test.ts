import { describe, expect, it } from 'vitest';
import { extractJson } from './answer';

const DOCUMENT = '{\n  "cards": [{ "after": "if (a) {\\n  b();\\n}" }]\n}';

describe('extractJson', () => {
  it.each([
    ['the document alone', `${DOCUMENT}\n`],
    ['a fenced document', `\`\`\`json\n${DOCUMENT}\n\`\`\``],
    ['remarks before it', `I'll read the file first.\nNow the cards {four}.\n${DOCUMENT}`],
    ['a fence after remarks', `Here it is:\n\n\`\`\`json\n${DOCUMENT}\n\`\`\`\n`],
    ['a remark after it', `${DOCUMENT}\nThat's the round.`],
  ])('finds it in %s', (_case, reply) => {
    expect(JSON.parse(extractJson(reply))).toEqual(JSON.parse(DOCUMENT));
  });

  it('finds a document glued to the end of a remark', () => {
    expect(extractJson(`I'll answer now.{"declined":"nothing to change"}`)).toBe(
      '{"declined":"nothing to change"}',
    );
  });

  it('returns a reply without one as it is, for the check to reject', () => {
    expect(extractJson('I could not find a function.')).toBe('I could not find a function.');
  });
});
