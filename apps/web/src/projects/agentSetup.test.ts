import type { RepoPrinciplesView } from '@codetinder/api/github';
import { describe, expect, it } from 'vitest';
import { agentSetupDisplay } from './agentSetup';

const AGENT_AUTH = { agent: 'claude' as const, updatedAt: '2026-12-04T12:00:00.000Z' };

const PARSED_PRINCIPLES: RepoPrinciplesView = {
  _tag: 'Parsed',
  docUrl: 'https://github.com/octo/shop/blob/main/.codetinder/principles.md',
  principles: [
    {
      id: 'guard-clauses',
      section: 'General',
      strength: 'strong',
      statement: 'Return early from special cases.',
    },
  ],
};

const EMPTY_PARSED: RepoPrinciplesView = {
  _tag: 'Parsed',
  docUrl: 'https://github.com/octo/shop/blob/main/.codetinder/principles.md',
  principles: [],
};

describe('agentSetupDisplay', () => {
  it('hides setup when CodeTinder is Removing or NotAdded', () => {
    expect(
      agentSetupDisplay({
        setupState: 'Removing',
        agentAuth: AGENT_AUTH,
        principles: PARSED_PRINCIPLES,
      }),
    ).toBe('hidden');
    expect(
      agentSetupDisplay({
        setupState: 'NotAdded',
        agentAuth: undefined,
        principles: { _tag: 'Missing' },
      }),
    ).toBe('hidden');
  });

  it('stays open when Ready has principles but no coding agent connected', () => {
    expect(
      agentSetupDisplay({
        setupState: 'Ready',
        agentAuth: undefined,
        principles: PARSED_PRINCIPLES,
      }),
    ).toBe('open');
  });

  it('stays open for SetupOpen even with an agent connected and parsed principles', () => {
    expect(
      agentSetupDisplay({
        setupState: 'SetupOpen',
        agentAuth: AGENT_AUTH,
        principles: PARSED_PRINCIPLES,
      }),
    ).toBe('open');
  });

  it('stays open when Ready with an agent connected but no learned principles yet', () => {
    for (const principles of [
      { _tag: 'Missing' } as const,
      {
        _tag: 'Empty',
        docUrl: 'https://github.com/octo/shop/blob/main/.codetinder/principles.md',
      } as const,
      {
        _tag: 'Unparseable',
        message: 'bad format',
        docUrl: 'https://github.com/octo/shop/blob/main/.codetinder/principles.md',
      } as const,
      EMPTY_PARSED,
    ]) {
      expect(
        agentSetupDisplay({
          setupState: 'Ready',
          agentAuth: AGENT_AUTH,
          principles,
        }),
      ).toBe('open');
    }
  });

  it('folds only when Ready, an agent is connected, and at least one principle is parsed', () => {
    expect(
      agentSetupDisplay({
        setupState: 'Ready',
        agentAuth: AGENT_AUTH,
        principles: PARSED_PRINCIPLES,
      }),
    ).toBe('folded');
  });
});
