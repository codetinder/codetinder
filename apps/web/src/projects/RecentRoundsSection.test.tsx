import { type RecentRoundSummary, RecentRoundSummarySchema } from '@codetinder/api/github';
import * as Schema from 'effect/Schema';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

import { renderWithRouter } from '../test-support';
import { RecentRoundsSection } from './RecentRoundsSection';

const makeRecentRound = (index: number): RecentRoundSummary =>
  Schema.decodeSync(RecentRoundSummarySchema)({
    id: `AAAAbbbb000${index}`,
    prNumber: 100 + index,
    symbol: `handleOrder${index}`,
    file: `src/orders/order-${index}.ts`,
    cardCount: 6,
    createdAt: `2026-12-0${index}T10:00:00.000Z`,
  });

describe('RecentRoundsSection', () => {
  it('renders nothing when there are no recent rounds', async () => {
    const markup = await renderWithRouter(<RecentRoundsSection recentRounds={[]} />);
    expect(markup).toBe('');
  });

  it('caps display at 5 rounds, links each to /rounds/$id, and omits id and cardCount from text', async () => {
    const rounds = [1, 2, 3, 4, 5, 6, 7].map(makeRecentRound);
    const markup = await renderWithRouter(<RecentRoundsSection recentRounds={rounds} />);

    expect(markup).toContain('Recent rounds');
    expect(markup.match(/<li\b/g)).toHaveLength(5);
    for (const round of rounds.slice(0, 5)) {
      expect(markup).toContain(`href="/rounds/${round.id}"`);
      expect(markup).toContain(`#${round.prNumber}`);
      expect(markup).toContain(`>${round.symbol}</code>`);
      expect(markup).toContain(round.file);
    }
    expect(markup).not.toContain('href="/rounds/AAAAbbbb0006"');
    expect(markup).not.toContain('handleOrder6');
    expect(markup).not.toContain('6 cards');
  });
});
