import { ConflictError, UpstreamError } from '@codetinder/api/github';
import * as Cause from 'effect/Cause';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { describe, expect, it } from 'vitest';
import type { ApiError } from '../state/client';
import { cliAuthStatus } from './cliAuthStatus';

const refused = (error: ApiError) =>
  AsyncResult.failure<{ readonly status: 'approved' | 'rejected' }, ApiError>(Cause.fail(error));

describe('cliAuthStatus', () => {
  it("is the visitor's own decision until the request is read again", () => {
    expect(
      cliAuthStatus({
        requestStatus: 'pending',
        decisionResult: AsyncResult.success({ status: 'approved' }),
      }),
    ).toBe('approved');
  });

  it('tells an expired request from one decided elsewhere', () => {
    const statusAfter = (reason: 'RequestExpired' | 'RequestSettled') =>
      cliAuthStatus({
        requestStatus: 'pending',
        decisionResult: refused(new ConflictError({ message: 'too late', reason })),
      });
    expect(statusAfter('RequestExpired')).toBe('expired');
    expect(statusAfter('RequestSettled')).toBe('settled');
    expect(
      cliAuthStatus({
        requestStatus: 'pending',
        decisionResult: refused(
          new ConflictError({ message: 'install first', reason: 'AppNotInstalled' }),
        ),
      }),
    ).toBe('pending');
  });

  it('believes the request, read again, over a refusal', () => {
    expect(
      cliAuthStatus({
        requestStatus: 'approved',
        decisionResult: refused(
          new ConflictError({ message: 'settled', reason: 'RequestSettled' }),
        ),
      }),
    ).toBe('approved');
  });

  it('is still pending when the decision was not answered', () => {
    expect(
      cliAuthStatus({
        requestStatus: 'pending',
        decisionResult: refused(new UpstreamError({ message: 'GitHub is down' })),
      }),
    ).toBe('pending');
  });
});
