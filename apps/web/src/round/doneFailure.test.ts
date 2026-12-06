import { ConflictError, ForbiddenError, UpstreamError } from '@codetinder/api/github';
import { CODETINDER_WORKFLOW_PATH } from '@codetinder/core';
import { describe, expect, it } from 'vitest';
import { makeRepo } from '../test-support';
import { doneFailure } from './doneFailure';

const APP_URL = 'https://github.com/apps/codetinder/installations/new';
const given = {
  repoFullName: 'octo/shop',
  repoHtmlUrl: 'https://github.com/octo/shop',
  repo: makeRepo(),
  isAppGone: false,
  appInstallUrl: APP_URL,
};
const conflict = new ConflictError({ message: 'Conflict on round.' });
const upstream = new UpstreamError({ message: 'POST /dispatches answered 502' });

describe('doneFailure', () => {
  it('sends the developer to the setup PR while its workflow, which GitHub refused, is not merged', () => {
    const setupPrUrl = 'https://github.com/octo/shop/pull/1';
    const repo = makeRepo({ setupState: 'SetupOpen', setupPrUrl, defaultBranch: 'trunk' });
    const missing = new ConflictError({ reason: 'WorkflowMissing', message: 'not found' });
    const outcome = doneFailure({ ...given, repo, error: missing });
    expect(outcome.link).toEqual({ label: 'Review setup PR', href: setupPrUrl });
    expect(outcome.text).toContain('trunk');
    expect(outcome.text).toMatch(/swipes are saved/i);
  });

  it('names the workflow file without a setup PR link when no setup PR is open', () => {
    const missing = new ConflictError({ reason: 'WorkflowMissing', message: 'not found' });
    const outcome = doneFailure({ ...given, error: missing });
    expect(outcome.link).toBeUndefined();
    expect(outcome.text).toContain('octo/shop');
    expect(outcome.text).toContain(CODETINDER_WORKFLOW_PATH);
  });

  it('sends the developer to Actions settings when Actions is disabled or blocked', () => {
    const blocked = new ConflictError({ reason: 'ActionsUnavailable', message: '403' });
    const outcome = doneFailure({ ...given, error: blocked });
    expect(outcome.link).toEqual({
      label: 'Open Actions settings',
      href: 'https://github.com/octo/shop/settings/actions',
    });
    expect(outcome.text).toContain('octo/shop');
    expect(outcome.text).toMatch(/Actions/i);
  });

  it('explains when the pull request was closed without merging', () => {
    const closed = new ConflictError({ reason: 'PullRequestClosed', message: 'closed' });
    const outcome = doneFailure({ ...given, error: closed });
    expect(outcome.link).toBeUndefined();
    expect(outcome.text).toMatch(/closed without merging/i);
  });

  it('says when push access is gone, whatever else stands in the way', () => {
    const repo = makeRepo({ setupState: 'SetupOpen' });
    const error = new ForbiddenError({ message: 'no' });
    expect(doneFailure({ ...given, repo, error }).text).toMatch(/^You need push access to octo/);
  });

  it("sends the developer to the app's access once the app no longer reaches the repo", () => {
    const uninstalled = new ConflictError({ reason: 'AppNotInstalled', message: 'gone' });
    expect(doneFailure({ ...given, error: uninstalled })).toEqual({
      text: expect.stringMatching(/GitHub App needs permission to run workflows on octo\/shop/),
      link: { label: 'Update App access', href: APP_URL },
    });
    expect(doneFailure({ ...given, repo: undefined, isAppGone: true, error: conflict })).toEqual({
      text: expect.stringMatching(/GitHub App needs permission to run workflows on octo\/shop/),
      link: { label: 'Update App access', href: APP_URL },
    });
  });

  it("says a refusal the repo doesn't explain in the server's words", () => {
    expect(doneFailure({ ...given, error: conflict })).toEqual({ text: conflict.message });
  });

  it('asks for another try when GitHub or CodeTinder gave no answer, never showing theirs', () => {
    for (const error of [upstream, undefined]) {
      expect(doneFailure({ ...given, error }).text).toMatch(/Press Done to try again/);
    }
  });
});
