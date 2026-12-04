import { type CliAuthRequestDetail, CliAuthRequestDetailSchema } from '@codetinder/api/github';
import * as Schema from 'effect/Schema';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

import { formatLocalTime } from '../localTime';
import { renderMarkup } from '../test-support';
import { CliAuthPage, NoRequest, NoWriteAccess } from './CliAuthPage';
import { CliAuthScreen } from './CliAuthScreen';

const expiresAt = '2026-12-04T14:35:00.000Z';

const render = ({
  status = 'pending',
  decisionInFlight,
  hasDecisionFailed = false,
  ...fields
}: Partial<Omit<CliAuthRequestDetail, 'status'>> &
  Partial<
    Pick<Parameters<typeof CliAuthScreen>[0], 'status' | 'decisionInFlight' | 'hasDecisionFailed'>
  > = {}) =>
  renderMarkup(
    <CliAuthScreen
      request={Schema.decodeSync(CliAuthRequestDetailSchema)({
        id: 'AAAAAAAAAAAAAAAAAAAAAA',
        repoFullName: 'octo/shop',
        repoHtmlUrl: 'https://github.com/octo/shop',
        agent: 'codex',
        mode: 'subscription',
        userCode: '7KQ4-M2XP',
        status: 'pending',
        expiresAt,
        isAppInstalled: true,
        appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
        ...fields,
      })}
      status={status}
      decisionInFlight={decisionInFlight}
      hasDecisionFailed={hasDecisionFailed}
      onDecide={() => undefined}
    />,
  );

describe('an upload waiting for a decision', () => {
  it('says what would be saved and where, with the code to match', async () => {
    const markup = await render();
    expect(markup).toContain('Approve agent upload?');
    expect(markup).toContain(
      'href="https://github.com/octo/shop" target="_blank" rel="noreferrer"',
    );
    expect(markup).toContain('Codex · Subscription');
    expect(markup).toContain('Match this code with your terminal');
    expect(markup).toContain('7KQ4-M2XP');
    expect(markup).toContain(`Expires at ${formatLocalTime(expiresAt, { timeStyle: 'short' })}`);
    expect(markup).toContain('codetinder.dev stores only ciphertext and never receives');
    expect(markup).toContain('>CODETINDER_REPO_PRIVATE_KEY</code>');
    expect(markup).not.toContain('Replaces');
    expect(markup).not.toContain('GitHub App');
    expect(markup).not.toContain('disabled=""');
    expect(markup).not.toContain('role="alert"');
  });

  it('names the agent it replaces', async () => {
    const markup = await render({ agent: 'claude', mode: 'api-key', existingAgent: 'agy' });
    expect(markup).toContain('Claude · API key');
    expect(markup).toMatch(/Replaces<\/dt><dd[^>]*>Antigravity/u);
  });

  it("guides installing CodeTinder's GitHub App instead of Approve when uninstalled", async () => {
    const markup = await render({ isAppInstalled: false });
    expect(markup).toContain('Install CodeTinder&#x27;s GitHub App on this repo first');
    expect(markup).toContain('Install on GitHub');
    expect(markup).toContain('href="https://github.com/apps/codetinder/installations/new"');
    expect(markup).not.toContain('>Approve<');
  });

  it('locks both buttons while a decision is sent, and says which', async () => {
    const approving = await render({ decisionInFlight: 'approve' });
    expect(approving).toContain('Approving…');
    expect(approving).toContain('>Reject<');
    expect(approving.match(/disabled=""/gu)).toHaveLength(2);

    const rejecting = await render({ decisionInFlight: 'reject' });
    expect(rejecting).toContain('Rejecting…');
    expect(rejecting).toContain('>Approve<');
    expect(rejecting.match(/disabled=""/gu)).toHaveLength(2);
  });

  it('keeps the request up, to try again, when a decision was not answered', async () => {
    const markup = await render({ hasDecisionFailed: true });
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('>Approve<');
    expect(markup).not.toContain('disabled=""');
  });
});

describe('an upload with nothing left to decide', () => {
  it.each([
    {
      status: 'approved',
      title: 'Encrypted credential saved',
      text: 'Head back to your terminal.',
    },
    { status: 'rejected', title: 'Upload rejected', text: 'Nothing changed on octo/shop.' },
    { status: 'expired', title: 'Request expired', text: 'Approval links last 10 minutes.' },
    { status: 'settled', title: 'Already handled', text: 'already approved or rejected' },
  ] as const)('says so when $status, and offers no decision', async ({ status, title, text }) => {
    const markup = await render({ status });
    expect(markup).toContain(title);
    expect(markup).toContain(text);
    expect(markup).not.toContain('7KQ4-M2XP');
    expect(markup).not.toContain('>Approve<');
  });

  it('says the GitHub secret stays as it is once approved', async () => {
    const markup = await render({ status: 'approved' });
    expect(markup).toContain(
      '>CODETINDER_REPO_PRIVATE_KEY</code> in GitHub Secrets stays unchanged',
    );
  });

  it("leads to the repo's page once approved, which needs the GitHub App", async () => {
    expect(await render({ status: 'approved' })).toContain('See shop');
    expect(await render({ status: 'approved', isAppInstalled: false })).toContain(
      'Go to your matches',
    );
  });
});

describe('a request the visitor cannot open', () => {
  it('is not asked about when its id could not be one', async () => {
    expect(await renderMarkup(<CliAuthPage id="nope" />)).toContain('No upload request here');
  });

  it('says what is missing, and leads to their own repos', async () => {
    const notFound = await renderMarkup(<NoRequest />);
    expect(notFound).toContain('It may have expired');
    expect(notFound).toContain('Go to your matches');
    expect(notFound).not.toContain('Install on GitHub');

    const withInstall = await renderMarkup(
      <NoRequest appInstallUrl="https://github.com/apps/codetinder/installations/new" />,
    );
    expect(withInstall).toContain('private repo');
    expect(withInstall).toContain('Install on GitHub');
    expect(withInstall).toContain('https://github.com/apps/codetinder/installations/new');
    expect(withInstall).toContain('Go to your matches');

    const forbidden = await renderMarkup(<NoWriteAccess />);
    expect(forbidden).toContain('write access on GitHub');
    expect(forbidden).toContain('Go to your matches');
  });
});
