import * as Schema from 'effect/Schema';
import { type AgentName, AgentNameSchema } from './project-config';

export const AUTH_KEY_SECRET_NAME = 'CODETINDER_AUTH_KEY';
export const AGENT_AUTH_KEY_VERSION = 'v1';
export const AGENT_AUTH_EPOCH_BYTES = 16;
export const AGENT_AUTH_KEY_BYTES = 32;
export const AGENT_AUTH_IV_BYTES = 12;
export const AGENT_AUTH_TAG_BYTES = 16;
export const AGENT_AUTH_REQUEST_ID_BYTES = 16;
export const AGENT_AUTH_POLL_TOKEN_BYTES = 32;
export const AGENT_AUTH_USER_CODE_BYTES = 8;
export const MAX_AGENT_AUTH_PLAINTEXT_BYTES = 65_536;
export const MIN_AGENT_AUTH_CIPHERTEXT_CHARS = 40;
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
  Schema.isPattern(/^[A-Za-z0-9+/]+={0,2}$/u),
);
export type AgentAuthCiphertext = typeof AgentAuthCiphertextSchema.Type;

export const AgentAuthGenerationSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const AgentAuthKeySchema = Schema.String.check(
  Schema.isPattern(/^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/u),
);

export const AgentAuthPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  agent: AgentNameSchema,
  mode: AgentAuthModeSchema,
  secret: Schema.NonEmptyString,
});
export type AgentAuthPayload = typeof AgentAuthPayloadSchema.Type;

export type ParsedAgentAuthKey = {
  readonly version: typeof AGENT_AUTH_KEY_VERSION;
  readonly epoch: AgentAuthEpoch;
  readonly keyBase64Url: string;
};

export const formatAgentAuthKey = ({
  epoch,
  keyBase64Url,
}: {
  readonly epoch: string;
  readonly keyBase64Url: string;
}): string => `${AGENT_AUTH_KEY_VERSION}.${epoch}.${keyBase64Url}`;

export const parseAgentAuthKey = (rawKey: string): ParsedAgentAuthKey | undefined => {
  const trimmedKey = rawKey.trim();
  if (!Schema.is(AgentAuthKeySchema)(trimmedKey)) return undefined;
  const [version, epoch, keyBase64Url] = trimmedKey.split('.');
  if (version !== AGENT_AUTH_KEY_VERSION || epoch === undefined || keyBase64Url === undefined) {
    return undefined;
  }
  return { version, epoch, keyBase64Url };
};

/** Binds AES-256-GCM ciphertext to repository ID, agent, auth epoch, and rotation generation. */
export const agentAuthAad = ({
  projectId,
  agent,
  epoch,
  generation,
}: {
  readonly projectId: string;
  readonly agent: AgentName;
  readonly epoch: string;
  readonly generation: number;
}): string =>
  `codetinder-agent-auth:${AGENT_AUTH_KEY_VERSION}|${projectId}|${agent}|${epoch}|${generation}`;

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
