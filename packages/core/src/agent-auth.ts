import * as Schema from 'effect/Schema';
import {
  type AgentName,
  AgentNameSchema,
  REPO_KEY_VERSION,
  type RepoPublicKey,
  RepoPublicKeySchema,
} from './project-config';

export const REPO_PRIVATE_KEY_SECRET_NAME = 'CODETINDER_REPO_PRIVATE_KEY';
export const REPO_KEY_BYTES = 32;
export const AGENT_AUTH_EPHEMERAL_KEY_BYTES = 32;
export const AGENT_AUTH_EPOCH_BYTES = 16;
export const AGENT_AUTH_IV_BYTES = 12;
export const AGENT_AUTH_TAG_BYTES = 16;
export const AGENT_AUTH_REQUEST_ID_BYTES = 16;
export const AGENT_AUTH_POLL_TOKEN_BYTES = 32;
export const AGENT_AUTH_USER_CODE_BYTES = 8;
export const MAX_AGENT_AUTH_PLAINTEXT_BYTES = 65_536;
export const SEALED_BOX_CIPHERTEXT_PREFIX = `${REPO_KEY_VERSION}.`;
/** Minimum length of `v1.<base64(ephemeralPub(32) || iv(12) || ciphertext(>=1) || tag(16))>` (3 + 84). */
export const MIN_AGENT_AUTH_CIPHERTEXT_CHARS = SEALED_BOX_CIPHERTEXT_PREFIX.length + 84;
export const MAX_AGENT_AUTH_CIPHERTEXT_CHARS = 90_000;
export const AGENT_AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;

/** 32-character alphabet (omits 0, 1, I, O) so masking random bytes with `& 31` is unbiased. */
const USER_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export const AGENT_AUTH_MODES = ['subscription', 'api-key'] as const;
export const AgentAuthModeSchema = Schema.Literals(AGENT_AUTH_MODES);
export type AgentAuthMode = typeof AgentAuthModeSchema.Type;

export const AGENT_AUTH_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export const AgentAuthRequestStatusSchema = Schema.Literals(AGENT_AUTH_REQUEST_STATUSES);
export type AgentAuthRequestStatus = typeof AgentAuthRequestStatusSchema.Type;

export const SEALED_BOX_PURPOSES = ['agent-auth'] as const;
export type SealedBoxPurpose = (typeof SEALED_BOX_PURPOSES)[number];

const BASE64URL_22 = /^[A-Za-z0-9_-]{22}$/u;
const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/u;

export const AgentAuthEpochSchema = Schema.String.check(Schema.isPattern(BASE64URL_22));
export type AgentAuthEpoch = typeof AgentAuthEpochSchema.Type;

export const AgentAuthRequestIdSchema = Schema.String.check(Schema.isPattern(BASE64URL_22));
export type AgentAuthRequestId = typeof AgentAuthRequestIdSchema.Type;

export const AgentAuthPollTokenSchema = Schema.String.check(Schema.isPattern(BASE64URL_43));
export type AgentAuthPollToken = typeof AgentAuthPollTokenSchema.Type;

export const AgentAuthUserCodeSchema = Schema.String.check(
  Schema.isPattern(
    /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/u,
  ),
);
export type AgentAuthUserCode = typeof AgentAuthUserCodeSchema.Type;

export const AgentAuthCiphertextSchema = Schema.String.check(
  Schema.isMinLength(MIN_AGENT_AUTH_CIPHERTEXT_CHARS),
  Schema.isMaxLength(MAX_AGENT_AUTH_CIPHERTEXT_CHARS),
  Schema.isPattern(/^v1\.[A-Za-z0-9+/]+={0,2}$/u),
);
export type AgentAuthCiphertext = typeof AgentAuthCiphertextSchema.Type;

export const AgentAuthGenerationSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** Versioned 32-byte raw X25519 private scalar (`v1.<43 base64url chars>`), stored in GitHub Secrets. */
export const RepoPrivateKeySchema = Schema.String.check(
  Schema.isPattern(/^v1\.[A-Za-z0-9_-]{43}$/u),
);
export type RepoPrivateKey = typeof RepoPrivateKeySchema.Type;

export const AgentAuthPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  agent: AgentNameSchema,
  mode: AgentAuthModeSchema,
  secret: Schema.NonEmptyString,
});
export type AgentAuthPayload = typeof AgentAuthPayloadSchema.Type;

/** An agent's login file: some JSON object, whose fields are the vendor's own. */
export const SessionFileSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

export type ParsedRepoKey = {
  readonly version: typeof REPO_KEY_VERSION;
  readonly keyBase64Url: string;
};

const formatVersionedKey = (keyBase64Url: string): string => `${REPO_KEY_VERSION}.${keyBase64Url}`;

const parseVersionedKey = (
  rawKey: string,
  schema: typeof RepoPublicKeySchema | typeof RepoPrivateKeySchema,
): ParsedRepoKey | undefined => {
  const trimmedKey = rawKey.trim();
  if (!Schema.is(schema)(trimmedKey)) return undefined;
  const [version, keyBase64Url] = trimmedKey.split('.');
  if (version !== REPO_KEY_VERSION || keyBase64Url === undefined) return undefined;
  return { version, keyBase64Url };
};

export const formatRepoPublicKey = (keyBase64Url: string): RepoPublicKey =>
  formatVersionedKey(keyBase64Url);

export const parseRepoPublicKey = (rawKey: string): ParsedRepoKey | undefined =>
  parseVersionedKey(rawKey, RepoPublicKeySchema);

export const formatRepoPrivateKey = (keyBase64Url: string): RepoPrivateKey =>
  formatVersionedKey(keyBase64Url);

export const parseRepoPrivateKey = (rawKey: string): ParsedRepoKey | undefined =>
  parseVersionedKey(rawKey, RepoPrivateKeySchema);

/** HKDF-SHA-256 info string separating ciphertexts across distinct encrypted data types. */
export const sealedBoxInfo = (purpose: SealedBoxPurpose): string =>
  `codetinder-sealed-box:${REPO_KEY_VERSION}|${purpose}`;

/** Binds AES-256-GCM ciphertext to agent, auth epoch, rotation generation, and recipient public key. */
export const agentAuthAad = ({
  agent,
  epoch,
  generation,
  publicKey,
}: {
  readonly agent: AgentName;
  readonly epoch: string;
  readonly generation: number;
  readonly publicKey: RepoPublicKey;
}): string =>
  `codetinder-agent-auth:${REPO_KEY_VERSION}|${agent}|${epoch}|${generation}|${publicKey}`;

/** Formats 8 random bytes into a human-checkable `XXXX-XXXX` confirmation code. */
export const formatAgentAuthUserCode = (randomBytes: Uint8Array): string => {
  if (randomBytes.length < AGENT_AUTH_USER_CODE_BYTES) {
    throw new RangeError(`Expected at least ${AGENT_AUTH_USER_CODE_BYTES} random bytes`);
  }
  const characters = Array.from(
    randomBytes.subarray(0, AGENT_AUTH_USER_CODE_BYTES),
    byte => USER_CODE_ALPHABET[byte & 31] ?? '2',
  );
  return `${characters.slice(0, 4).join('')}-${characters.slice(4, 8).join('')}`;
};
