import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UpstreamError,
} from '@codetinder/api/github';
import { describe, expect, it } from 'vitest';
import { addFailure, NO_ANSWER } from './addFailure';

const failure = (error: Parameters<typeof addFailure>[0]['error']) =>
  addFailure({ error, fullName: 'octo/shop' });

describe('addFailure', () => {
  it('passes on why the repo could not take it', () => {
    expect(failure(new ConflictError({ message: 'main has moved.' }))).toBe(
      'No PR was opened: main has moved.',
    );
    expect(failure(new NotFoundError({ message: 'octo/shop has no commits yet.' }))).toBe(
      'No PR was opened: octo/shop has no commits yet.',
    );
  });

  it('asks for what is missing: push access, a sign-in, or another try', () => {
    expect(failure(new ForbiddenError({ message: 'no' }))).toBe(
      'You need push access to octo/shop to open the setup PR.',
    );
    expect(failure(new UnauthorizedError({ message: '' }))).toMatch(/signed you out/);
    expect(failure(new UpstreamError({ message: '502' }))).toBe(NO_ANSWER);
  });
});
