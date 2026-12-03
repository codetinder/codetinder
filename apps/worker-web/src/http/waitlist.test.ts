import { describe, expect, it } from 'vitest';
import { testWorld } from '../test-support';

describe('the closed waitlist', () => {
  it('takes no more signups', async () => {
    const world = testWorld();
    const response = await world.sendJson('POST', '/api/waitlist', {
      body: { email: 'ada@example.com', consent: 'v1' },
    });
    expect(response).toMatchObject({ status: 404, body: { code: 'NotFound' } });
    expect(world.count('waitlist_entry')).toBe(0);
  });

  it('keeps its table and what people signed up with, beside the new ones', () => {
    const { sqlite } = testWorld();
    const columns = sqlite.prepare('PRAGMA table_info(waitlist_entry)').all();
    expect(columns.map(({ name }) => name)).toEqual([
      'id',
      'email',
      'email_normalised',
      'platform',
      'consent_version',
      'joined_at',
    ]);
    sqlite.exec(`INSERT INTO waitlist_entry (email, email_normalised, platform, consent_version, joined_at)
      VALUES ('Ada@example.com', 'ada@example.com', 'github', 'v1', 1)`);
    expect(() =>
      sqlite.exec(`INSERT INTO waitlist_entry (email, email_normalised, consent_version, joined_at)
        VALUES ('ada@example.com', 'ada@example.com', 'v1', 2)`),
    ).toThrow(/UNIQUE/);
  });
});
