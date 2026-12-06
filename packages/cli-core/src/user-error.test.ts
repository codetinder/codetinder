import * as Cause from 'effect/Cause';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { messageOf, messageOfCause } from './user-error';

describe('messageOf', () => {
  it('summarises HttpClientError by reason tag without leaking the request URL', () => {
    const withReason = {
      _tag: 'HttpClientError',
      reason: { _tag: 'StatusCodeError' },
      message: 'GET https://codetinder.dev/api/secret?token=s3cret failed',
    };
    expect(messageOf(withReason)).toBe(
      'a request to codetinder.dev or GitHub failed (StatusCodeError)',
    );
    expect(messageOf({ _tag: 'HttpClientError', message: 'https://secret.example/token' })).toBe(
      'a request to codetinder.dev or GitHub failed',
    );
  });

  it('hides raw SchemaError payload details', () => {
    const decoded = Schema.decodeUnknownResult(Schema.Struct({ ok: Schema.Literal(true) }))({
      secret: 'leaked-value',
    });
    if (Result.isSuccess(decoded)) throw new Error('expected decode failure');
    expect(messageOf(decoded.failure)).toBe("codetinder.dev's answer wasn't understood");
  });

  it('returns an error message or string representation, including through messageOfCause', () => {
    expect(messageOf(new Error('branch moved'))).toBe('branch moved');
    expect(messageOf('plain failure')).toBe('plain failure');
    expect(messageOfCause(Cause.fail({ _tag: 'HttpClientError', message: 'https://x?k=1' }))).toBe(
      'a request to codetinder.dev or GitHub failed',
    );
  });
});
