// Owns `waitlist_entry`. One row per address, unique on the normalised address.
import type { ConsentVersion, Platform } from '@codetinder/api/waitlist-form';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as SqlClient from 'effect/sql/SqlClient';

/**
 * The key two spellings of one address share: trimmed and lower-cased, nothing more. Dots and
 * `+tags` can name different mailboxes, so they stay.
 */
export const normaliseEmail = (email: string) => email.trim().toLowerCase();

export class Waitlist extends Context.Service<
  Waitlist,
  {
    /**
     * Adds the address, or finds it already there. Says which of the two to nobody: same-version
     * repeats keep the first join time and consent while taking a newly named platform; a `v2`
     * GitLab waitlist signup upgrades an earlier `v1` row so consent and platform stay coherent,
     * and a stale `v1` repeat never overwrites a `v2` row.
     */
    readonly join: (entry: {
      readonly email: string;
      readonly platform: Platform | undefined;
      readonly consentVersion: ConsentVersion;
    }) => Effect.Effect<void>;
  }
>()('@codetinder/worker-web/services/Waitlist') {
  static readonly layer = Layer.effect(
    Waitlist,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Waitlist.of({
        join: Effect.fn('Waitlist.join')(function* ({ email, platform, consentVersion }) {
          const joinedAt = yield* Clock.currentTimeMillis;
          yield* sql`
            INSERT INTO waitlist_entry (email, email_normalised, platform, consent_version, joined_at)
            VALUES (${email}, ${normaliseEmail(email)}, ${platform ?? null}, ${consentVersion}, ${joinedAt})
            ON CONFLICT (email_normalised)
            DO UPDATE SET
              platform = CASE
                WHEN excluded.consent_version = waitlist_entry.consent_version
                  THEN COALESCE(excluded.platform, waitlist_entry.platform)
                WHEN excluded.consent_version = 'v2'
                  THEN excluded.platform
                ELSE waitlist_entry.platform
              END,
              consent_version = CASE
                WHEN excluded.consent_version = 'v2'
                  THEN excluded.consent_version
                ELSE waitlist_entry.consent_version
              END,
              joined_at = CASE
                WHEN excluded.consent_version = 'v2' AND waitlist_entry.consent_version <> 'v2'
                  THEN excluded.joined_at
                ELSE waitlist_entry.joined_at
              END
          `.pipe(Effect.orDie);
        }),
      });
    }),
  );
}
