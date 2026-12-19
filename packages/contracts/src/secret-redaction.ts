/* eslint-disable max-lines -- Ordering-sensitive redaction parsers stay co-located with their shared invariants. */

export const SECRET_REDACTION_MARKER = "[REDACTED]";

export interface SecretTextRedactionOptions {
  marker?: string;
  env?: Record<string, string | undefined>;
  redactEmailAddresses?: boolean;
  redactEnvAssignmentsAsWhole?: boolean;
  envValueReplacement?: (name: string) => string;
}

export interface SecretTextRedactionResult {
  value: string;
  redactionCount: number;
}

export type StructuredSecretRedactionReason = "sensitive_key" | "secret_text" | "circular_reference";

export interface StructuredSecretRedactionOptions extends SecretTextRedactionOptions {
  circularMarker?: string;
}

export interface StructuredSecretRedaction {
  path: string;
  reason: StructuredSecretRedactionReason;
}

export interface StructuredSecretRedactionResult<T> {
  value: T;
  redactionCount: number;
  redactedPaths: string[];
  redactions: StructuredSecretRedaction[];
}

type SecretPattern =
  | {
      pattern: RegExp;
      replace: (match: string, ...groups: string[]) => string;
      shouldRedact?: (match: string, ...groups: string[]) => boolean;
    }
  | { transform: (value: string) => SecretTextRedactionResult };

const PROVIDER_TOKEN_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bkey-[A-Za-z0-9]{20,}\b/,
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/,
  /\bnpm_[A-Za-z0-9]{36,}\b/,
  /\bhf_[A-Za-z0-9]{30,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export function redactSecretText(value: string, options: SecretTextRedactionOptions = {}): SecretTextRedactionResult {
  if (!value) {
    return { value, redactionCount: 0 };
  }

  const marker = options.marker ?? SECRET_REDACTION_MARKER;
  const collectionProjection = redactCredentialCollections(value, marker);
  let redactionCount = collectionProjection.redactionCount;
  let redacted = collectionProjection.value;

  for (const item of buildSecretPatterns(marker, options)) {
    if ("transform" in item) {
      const projected = item.transform(redacted);
      redacted = projected.value;
      redactionCount += projected.redactionCount;
      continue;
    }
    item.pattern.lastIndex = 0;
    redacted = redacted.replace(item.pattern, (match, ...groups: string[]) => {
      if (item.shouldRedact && !item.shouldRedact(match, ...groups)) {
        return match;
      }
      redactionCount += 1;
      return item.replace(match, ...groups);
    });
  }

  const envSecrets = collectEnvSecrets(options.env);
  if (envSecrets.size > 0) {
    const literals = [...envSecrets.keys()]
      .sort((left, right) => right.length - left.length)
      .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    redacted = redacted.replace(new RegExp(literals.join("|"), "g"), (secret) => {
      redactionCount += 1;
      const name = envSecrets.get(secret)!;
      if (options.envValueReplacement) {
        return options.envValueReplacement(name);
      }
      return [...envSecrets.keys()].some((value) => name.includes(value))
        ? marker
        : marker.replace(/\]$/, "_ENV") + ":" + name + "]";
    });
  }

  return { value: redacted, redactionCount };
}

function collectEnvSecrets(env: SecretTextRedactionOptions["env"]): Map<string, string> {
  const secrets = new Map<string, string>();
  for (const [name, raw] of Object.entries(env ?? {})) {
    const secret = raw?.trim();
    if (secret && secret.length >= 12 && !/\s/.test(secret) && !secrets.has(secret)) {
      secrets.set(secret, name);
    }
  }
  return secrets;
}

export function redactStructuredSecrets<T>(
  value: T,
  options: StructuredSecretRedactionOptions = {},
): StructuredSecretRedactionResult<T> {
  const marker = options.marker ?? SECRET_REDACTION_MARKER;
  const circularMarker = options.circularMarker ?? "[Circular]";
  const ancestors = new WeakSet<object>();
  const redactions: StructuredSecretRedaction[] = [];
  const redactedPaths: string[] = [];
  const reportedPaths = new Map<string, Set<StructuredSecretRedactionReason>>();
  const envSecrets = [...collectEnvSecrets(options.env).keys()];

  const report = (path: string, reason: StructuredSecretRedactionReason): void => {
    let reasons = reportedPaths.get(path);
    if (!reasons) {
      reasons = new Set();
      reportedPaths.set(path, reasons);
      redactedPaths.push(path);
    }
    if (!reasons.has(reason)) {
      reasons.add(reason);
      redactions.push({ path, reason });
    }
  };

  const project = (entry: unknown, path: string, safeKey?: string): unknown => {
    if (typeof entry === "string") {
      if (safeKey && isSafeStructuredStringValue(safeKey, entry)) {
        const containsEnvSecret = isStructuredBinaryPayloadKey(safeKey)
          ? envSecrets.includes(entry)
          : envSecrets.some((secret) => entry.includes(secret));
        if (!containsEnvSecret) {
          return entry;
        }
        report(path, "secret_text");
        return marker;
      }
      if (safeKey) {
        report(path, "sensitive_key");
        return marker;
      }
      const redacted = redactSecretText(entry, options);
      if (redacted.redactionCount > 0) {
        report(path, "secret_text");
      }
      return collapseStructuredSecretLeaf(redacted.value, marker);
    }
    if (!entry || typeof entry !== "object") {
      return entry;
    }
    if (ancestors.has(entry)) {
      report(path, "circular_reference");
      return circularMarker;
    }

    ancestors.add(entry);
    try {
      if (Array.isArray(entry)) {
        return entry.map((item, index) => project(item, `${path}[${index}]`, safeKey));
      }

      const projectedEntries: Array<[string, unknown]> = [];
      for (const [key, child] of Object.entries(entry as Record<string, unknown>)) {
        const childPath = appendStructuredPath(path, key);
        const safeKey = isSafeStructuredValue(key, child);
        if (isSensitiveStructuredKey(key) && !safeKey && child !== null && child !== undefined) {
          report(childPath, "sensitive_key");
          projectedEntries.push([key, marker]);
          continue;
        }
        projectedEntries.push([key, project(child, childPath, safeKey ? key : undefined)]);
      }
      return Object.fromEntries(projectedEntries);
    } finally {
      ancestors.delete(entry);
    }
  };

  return {
    value: project(value, "$") as T,
    redactionCount: redactedPaths.length,
    redactedPaths,
    redactions,
  };
}

function appendStructuredPath(parent: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function collapseStructuredSecretLeaf(value: string, marker: string): string {
  const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:Bearer|Basic)\\s+${escapedMarker}$`, "i").test(value.trim()) ? marker : value;
}

function isSensitiveStructuredKey(key: string): boolean {
  const normalized = normalizeStructuredKey(key);
  if (!normalized) {
    return false;
  }
  return (
    /(?:^|_)WEBHOOK_(?:URL|URI|ENDPOINT)$/.test(normalized) ||
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER|COOKIE|COOKIES|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN)(?:_|$)/.test(
      normalized,
    ) ||
    /(?:^|_)(?:API|ACCESS|CLIENT|CONSUMER|PRIVATE|SECRET|SIGNING|SERVICE_ACCOUNT|AES)_KEY(?:_|$)/.test(normalized) ||
    /(?:^|_)SERVICE_ACCOUNT_(?:JSON|CREDENTIALS?)(?:_|$)/.test(normalized)
  );
}

function isSafeStructuredKey(key: string): boolean {
  const normalized = normalizeStructuredKey(key);
  return (
    /(?:^|_)WEBHOOK_(?:URL|URI|ENDPOINT)_(?:ENV|ENV_NAME|REF|REFERENCE|ID|NAME|STATUS|PRESENT|CONFIGURED|ENABLED)$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|TOKEN)_(?:URL|URI|ENDPOINT)$/.test(normalized) ||
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|TOKEN)_HEADER_(?:NAME|TYPE|STATUS|PRESENT|CONFIGURED|ENABLED)$/.test(
      normalized,
    ) ||
    /(?:^|_)AUTH_(?:ACTOR|PRINCIPAL|SUBJECT)_(?:ID|SOURCE|TYPE|KIND)$/.test(normalized) ||
    /(?:^|_)(?:[A-Z0-9]+_)*IDS?$/.test(normalized) ||
    /(?:^|_)(?:[A-Z0-9]+_)*(?:REF|REFS|REFERENCE|REFERENCES)$/.test(normalized) ||
    /(?:^|_)(?:NEXT_|PREVIOUS_)?CURSOR$/.test(normalized) ||
    /(?:^|_)(?:[A-Z0-9]+_)*HASH$/.test(normalized) ||
    /(?:^|_)(?:TARGET|WORKFLOW|CATALOG|SETTING|FEATURE|CAPABILITY|ACTION|EVENT|TOOL)_KEY$/.test(normalized) ||
    normalized === "KEY" ||
    /(?:^|_)(?:BLINDED_AUTHOR_TOKEN|BLINDED_REVIEWER_TOKEN)$/.test(normalized) ||
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER|COOKIE|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY)_PREVIEW$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:API_KEY_SOURCE|AUTH_READINESS|AUTH_METHODS|AUTH_REQUIREMENTS|AUTH_STATUS_CODES|AUTH_PROFILE|AUTH_STATE|SECRET_READINESS|SECRET_FIELD_KEYS|SECRETS_REQUIRED|CREDENTIAL_STORAGE|CREDENTIAL_FILE_CHECKS|PEER_CREDENTIALS|SIGNATURE_ALGORITHM)$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:TOKEN_ENV|SECRET_REF|TOKEN_BUDGET|TOKEN_ID|TOKEN_IDS|TOKEN_REFRESH_SKEW_SECONDS)$/.test(normalized) ||
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER|COOKIE|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|SERVICE_ACCOUNT_KEY|SERVICE_ACCOUNT_JSON|AES_KEY)_(?:ENV|ENVS|ENV_NAME|REF|REFS|REFERENCE|REFERENCES|HANDLE|HANDLES|ID|IDS)$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:TOKEN_(?:INPUT|OUTPUT|TOTAL|CACHED_INPUT|BUDGET|COUNT|COUNTS|USAGE|ESTIMATE|ESTIMATES|LIMIT|LIMITS)|(?:INPUT|OUTPUT|TOTAL|PROMPT|COMPLETION|CACHED|REASONING|MAX|MIN)_TOKENS)$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:TIME_TO_FIRST_TOKEN|TOKEN_(?:HARD_CAP|SOFT_CAP|CAP|HEADROOM|EXPIRES_AT|EXPIRATION|TTL|WINDOW|RATE|LATENCY|DURATION|AVAILABLE|REMAINING|CONSUMED|USED))$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER|COOKIE|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|SERVICE_ACCOUNT_KEY)_(?:BOUNDARY|CONTEXT|MODE|NAME|TYPE|KIND|STATUS|PRESENT|CONFIGURED|ENABLED|SUPPORTED|REQUIRED|METHOD|SCHEME)$/.test(
      normalized,
    )
  );
}

function isSafeStructuredValue(key: string, value: unknown): boolean {
  if (typeof value === "string") {
    if (isStructuredBinaryPayloadKey(key)) {
      return isCanonicalBase64Payload(value);
    }
    return isSafeStructuredKey(key) && isSafeStructuredStringValue(key, value);
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return isSafeStructuredMetadataValue(key, value);
  }
  if (Array.isArray(value)) {
    if (isSafeStructuredMetadataValue(key, value)) {
      return true;
    }
    const normalized = normalizeStructuredKey(key);
    const supportsStringCollection =
      /(?:^|_)(?:IDS|REFS|REFERENCES|HANDLES|ENVS)$/.test(normalized) ||
      /(?:^|_)(?:SECRET_FIELD_KEYS|SECRETS_REQUIRED)$/.test(normalized);
    return (
      supportsStringCollection &&
      isSafeStructuredKey(key) &&
      value.every((item) => typeof item === "string" && isSafeStructuredStringValue(key, item))
    );
  }
  return Boolean(value) && typeof value === "object" && isSafeStructuredMetadataValue(key, value);
}

function isSafeStructuredStringValue(key: string, value: string): boolean {
  const normalized = normalizeStructuredKey(key);
  if (isStructuredBinaryPayloadKey(key)) {
    return isCanonicalBase64Payload(value);
  }
  if (looksLikeExplicitCredential(value)) {
    return false;
  }
  if (/(?:^|_)API_KEY_SOURCE$/.test(normalized)) {
    return /^(?:inline|env|keychain|none)$/.test(value);
  }
  if (/(?:^|_)AUTH_READINESS$/.test(normalized)) {
    return /^(?:not_required|needs_auth|ready|expired|missing_oauth_config)$/.test(value);
  }
  if (/(?:^|_)CREDENTIAL_STORAGE$/.test(normalized)) {
    return /^(?:strong|partial|weak|unknown|not_applicable)$/.test(value);
  }
  if (/(?:^|_)SIGNATURE_ALGORITHM$/.test(normalized)) {
    return value === "ed25519";
  }
  if (normalized === "KEY") {
    return /^(?:device_identity|short_lived_access_token|rotating_refresh_token|request_signing|replay_protection)$/.test(
      value,
    );
  }
  if (/(?:^|_)BLINDED_AUTHOR_TOKEN$/.test(normalized)) {
    return /^proposal-\d+$/.test(value);
  }
  if (/(?:^|_)BLINDED_REVIEWER_TOKEN$/.test(normalized)) {
    return /^blind:(?:[A-Za-z0-9._/@+-]+:)+[A-Za-z0-9._/@+-]+$/.test(value);
  }
  if (
    /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER|COOKIE|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY)_PREVIEW$/.test(
      normalized,
    )
  ) {
    return value === "***" || /^[^\s]{4}\.\.\.[^\s]{4}$/.test(value);
  }
  if (/(?:^|_)[A-Z0-9]+_HASH$/.test(normalized)) {
    return isSafeCryptographicDigest(value);
  }
  if (/(?:^|_)(?:NEXT_|PREVIOUS_)?CURSOR$/.test(normalized)) {
    return isSafeCursorValue(value);
  }
  if (/(?:^|_)(?:ENV|ENVS|ENV_NAME)$/.test(normalized)) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
  }
  if (/(?:^|_)(?:ID|IDS)$/.test(normalized)) {
    return isSafeOpaqueIdentifier(value);
  }
  if (/(?:^|_)(?:HANDLE|HANDLES)$/.test(normalized)) {
    return isSafeOpaqueIdentifier(value);
  }
  if (/(?:^|_)(?:REF|REFS|REFERENCE|REFERENCES)$/.test(normalized)) {
    const credentialReference =
      /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER|COOKIE|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY)(?:_|$)/.test(
        normalized,
      );
    return credentialReference ? isSafeOpaqueIdentifier(value) : isSafeReferenceValue(value);
  }
  if (/(?:^|_)(?:TARGET|WORKFLOW|CATALOG|SETTING|FEATURE|CAPABILITY|ACTION|EVENT|TOOL)_KEY$/.test(normalized)) {
    return isSafeOpaqueIdentifier(value);
  }
  if (/(?:^|_)AUTH_METHODS$/.test(normalized)) {
    return /^[a-z][a-z0-9_.+-]{0,63}$/.test(value);
  }
  if (/(?:^|_)AUTH_REQUIREMENTS$/.test(normalized)) {
    return /^(?:device_identity|short_lived_access_token|rotating_refresh_token|request_signing|replay_protection)$/.test(
      value,
    );
  }
  if (/(?:^|_)(?:SECRET_FIELD_KEYS|SECRETS_REQUIRED)$/.test(normalized)) {
    return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value);
  }
  if (
    /(?:^|_)(?:TOKEN_(?:INPUT|OUTPUT|TOTAL|CACHED_INPUT|BUDGET|COUNT|COUNTS|USAGE|ESTIMATE|ESTIMATES|LIMIT|LIMITS|REFRESH_SKEW_SECONDS)|(?:INPUT|OUTPUT|TOTAL|PROMPT|COMPLETION|CACHED|REASONING|MAX|MIN)_TOKENS)$/.test(
      normalized,
    )
  ) {
    return /^\d+(?:\.\d+)?$/.test(value);
  }
  return redactSecretText(value).redactionCount === 0;
}

function isStructuredBinaryPayloadKey(key: string): boolean {
  return /^(?:(?:BYTES|DATA)_BASE64|BASE64|B64_JSON)$/.test(normalizeStructuredKey(key));
}

function isCanonicalBase64Payload(value: string): boolean {
  return (
    value.length > 0 &&
    value.length % 4 === 0 &&
    // A flat class with trailing padding: a repeated group overflows the regex stack on multi-megabyte payloads.
    /^[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

function isBasicAuthorizationCredential(value: string): boolean {
  const token = value.trim();
  // Check the shape before trimming padding: an unbounded trailing "=" trim
  // ran in quadratic time on a long run of "=".
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(token)) {
    return false;
  }
  const unpadded = token.replace(/={1,2}$/u, "");
  if (unpadded.length < 2 || unpadded.length % 4 === 1) {
    return false;
  }
  const padded = `${unpadded}${"=".repeat((4 - (unpadded.length % 4)) % 4)}`;
  if (token !== unpadded && token !== padded) {
    return false;
  }

  let buffer = 0;
  let bufferedBits = 0;
  for (const character of unpadded) {
    const alphabetIndex = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(character);
    if (alphabetIndex < 0) {
      return false;
    }
    buffer = (buffer << 6) | alphabetIndex;
    bufferedBits += 6;
    if (bufferedBits >= 8) {
      bufferedBits -= 8;
      const decodedByte = (buffer >> bufferedBits) & 0xff;
      if (decodedByte === 0x3a) {
        return true;
      }
      buffer &= (1 << bufferedBits) - 1;
    }
  }
  return false;
}

function isSafeStructuredMetadataValue(key: string, value: unknown): boolean {
  const normalized = normalizeStructuredKey(key);
  if (typeof value === "boolean") {
    return isSensitiveStructuredKey(key);
  }
  if (typeof value === "number") {
    return (
      Number.isFinite(value) &&
      value >= 0 &&
      (normalized === "FENCING_TOKEN" ||
        /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|COOKIE|COOKIES|CREDENTIAL|CREDENTIALS|PASSWORD|PASSWD|SECRET|SIGNATURE|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY)_(?:COUNT|COUNTS|LATENCY|LATENCY_MS|DURATION|DURATION_MS)$/.test(
          normalized,
        ) ||
        isSafeTokenMetricKey(normalized))
    );
  }
  if (Array.isArray(value)) {
    if (normalized === "AUTH_METHODS") {
      return value.every(
        (item) =>
          typeof item === "string" && /^[a-z][a-z0-9_.+-]{0,63}$/.test(item) && !looksLikeExplicitCredential(item),
      );
    }
    if (normalized === "AUTH_REQUIREMENTS") {
      return value.every(
        (item) =>
          typeof item === "string" &&
          /^(?:device_identity|short_lived_access_token|rotating_refresh_token|request_signing|replay_protection)$/.test(
            item,
          ),
      );
    }
    if (normalized === "AUTH_STATUS_CODES") {
      return value.every((item) => Number.isInteger(item) && Number(item) >= 100 && Number(item) <= 599);
    }
    if (normalized === "AUTH_READINESS") {
      return value.every(isFollowOnReadinessRecord);
    }
    if (normalized === "AUTH") {
      return value.every(isExternalConnectorAuthSummary);
    }
    if (normalized === "CREDENTIAL_FILE_CHECKS") {
      return value.every(isCredentialFileCheckSummary);
    }
    if (normalized === "PEER_CREDENTIALS") {
      return value.every(isA2APeerCredentialHealthSummary);
    }
    return false;
  }
  if (!isPlainStructuredRecord(value)) {
    return false;
  }
  if (normalized === "AUTH") {
    return isA2APublicAuthSummary(value) || isAuthRuntimeSettingsSummary(value);
  }
  if (normalized === "AUTH_STATE") {
    return isMcpAuthStateSummary(value);
  }
  if (normalized === "AUTH_PROFILE") {
    return isGoogleMeetAuthProfileSummary(value);
  }
  if (normalized === "AUTH_CONTEXT") {
    return isAuthContextSummary(value);
  }
  if (normalized === "SECRET_READINESS") {
    return isSecretReadinessSummary(value);
  }
  if (normalized === "COOKIES") {
    return isBrowserCookieSummary(value);
  }
  if (normalized === "TOKEN" || normalized === "BASIC_PASSWORD") {
    return isCredentialPlanEntry(value);
  }
  if (/^(?:TOKEN_ESTIMATES|TOKEN_COUNTS|TOKEN_USAGE)$/.test(normalized)) {
    return Object.values(value).every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0);
  }
  return false;
}

function isSafeTokenMetricKey(normalized: string): boolean {
  return (
    /(?:^|_)(?:TOKEN_(?:INPUT|OUTPUT|TOTAL|CACHED_INPUT|BUDGET|COUNT|COUNTS|USAGE|ESTIMATE|ESTIMATES|LIMIT|LIMITS|REFRESH_SKEW_SECONDS)|(?:INPUT|OUTPUT|TOTAL|PROMPT|COMPLETION|CACHED|REASONING|MAX|MIN)_TOKENS)$/.test(
      normalized,
    ) ||
    /(?:^|_)(?:TIME_TO_FIRST_TOKEN|TOKEN_(?:HARD_CAP|SOFT_CAP|CAP|HEADROOM|TTL|WINDOW|RATE|LATENCY|DURATION|AVAILABLE|REMAINING|CONSUMED|USED))$/.test(
      normalized,
    )
  );
}

function isPlainStructuredRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyStructuredKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function isOptionalSafeString(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "string" && value.length <= 4_096 && !containsControlCharacter(value))
  );
}

function isSafeStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length <= 1_024 && !containsControlCharacter(item))
  );
}

function isA2APublicAuthSummary(value: Record<string, unknown>): boolean {
  return (
    hasOnlyStructuredKeys(value, ["scheme", "tokenPreview"]) &&
    value.scheme === "bearer" &&
    (value.tokenPreview === undefined ||
      (typeof value.tokenPreview === "string" &&
        (value.tokenPreview === "***" || /^[^\s]{4}\.\.\.[^\s]{4}$/.test(value.tokenPreview))))
  );
}

function isCredentialPlanEntry(value: unknown): value is Record<string, unknown> {
  return (
    isPlainStructuredRecord(value) &&
    hasOnlyStructuredKeys(value, ["configured", "source", "warning"]) &&
    typeof value.configured === "boolean" &&
    /^(?:none|env|inline|runtime)$/.test(String(value.source ?? "")) &&
    isOptionalSafeString(value.warning)
  );
}

function isAuthRuntimeSettingsSummary(value: Record<string, unknown>): boolean {
  if (
    !hasOnlyStructuredKeys(value, ["mode", "allowLoopbackBypass", "tokenConfigured", "basicConfigured", "plan"]) ||
    !/^(?:none|token|basic)$/.test(String(value.mode ?? "")) ||
    typeof value.allowLoopbackBypass !== "boolean" ||
    typeof value.tokenConfigured !== "boolean" ||
    typeof value.basicConfigured !== "boolean" ||
    !isPlainStructuredRecord(value.plan)
  ) {
    return false;
  }
  const plan = value.plan;
  return (
    hasOnlyStructuredKeys(plan, ["mode", "warnings", "token", "basicUsername", "basicPassword"]) &&
    /^(?:none|token|basic)$/.test(String(plan.mode ?? "")) &&
    isSafeStringArray(plan.warnings) &&
    isCredentialPlanEntry(plan.token) &&
    isCredentialPlanEntry(plan.basicUsername) &&
    isCredentialPlanEntry(plan.basicPassword)
  );
}

function isExternalConnectorAuthSummary(value: unknown): boolean {
  return (
    isPlainStructuredRecord(value) &&
    hasOnlyStructuredKeys(value, ["id", "type", "name", "description", "managed"]) &&
    typeof value.id === "string" &&
    isSafeOpaqueIdentifier(value.id) &&
    isOptionalSafeString(value.type) &&
    isOptionalSafeString(value.name) &&
    isOptionalSafeString(value.description) &&
    (value.managed === undefined || typeof value.managed === "boolean")
  );
}

function isCredentialFileCheckSummary(value: unknown): boolean {
  return (
    isPlainStructuredRecord(value) &&
    hasOnlyStructuredKeys(value, ["pathLabel", "exists", "permissionStatus", "note"]) &&
    typeof value.pathLabel === "string" &&
    value.pathLabel.length <= 1_024 &&
    typeof value.exists === "boolean" &&
    /^(?:ok|too_broad|missing|unknown)$/.test(String(value.permissionStatus ?? "")) &&
    typeof value.note === "string" &&
    value.note.length <= 4_096
  );
}

function isA2APeerCredentialHealthSummary(value: unknown): boolean {
  return (
    isPlainStructuredRecord(value) &&
    hasOnlyStructuredKeys(value, [
      "peerId",
      "label",
      "status",
      "scopes",
      "allowedWorkspaceIds",
      "expiresAt",
      "revokedAt",
      "checkedAt",
    ]) &&
    typeof value.peerId === "string" &&
    isSafeOpaqueIdentifier(value.peerId) &&
    isOptionalSafeString(value.label) &&
    /^(?:configured|missing_secret|expired|revoked)$/.test(String(value.status ?? "")) &&
    isSafeStringArray(value.scopes) &&
    (value.allowedWorkspaceIds === undefined || isSafeStringArray(value.allowedWorkspaceIds)) &&
    isOptionalSafeString(value.expiresAt) &&
    isOptionalSafeString(value.revokedAt) &&
    typeof value.checkedAt === "string" &&
    isOptionalSafeString(value.checkedAt)
  );
}

function isMcpAuthStateSummary(value: Record<string, unknown>): boolean {
  return (
    hasOnlyStructuredKeys(value, [
      "authType",
      "readiness",
      "accessTokenRef",
      "refreshTokenRef",
      "tokenExpiresAt",
      "scopes",
      "updatedAt",
      "lastRefreshedAt",
      "error",
    ]) &&
    /^(?:none|token|oauth2)$/.test(String(value.authType ?? "")) &&
    /^(?:not_required|needs_auth|ready|expired|missing_oauth_config)$/.test(String(value.readiness ?? "")) &&
    (value.accessTokenRef === undefined ||
      (typeof value.accessTokenRef === "string" && isSafeOpaqueIdentifier(value.accessTokenRef))) &&
    (value.refreshTokenRef === undefined ||
      (typeof value.refreshTokenRef === "string" && isSafeOpaqueIdentifier(value.refreshTokenRef))) &&
    isOptionalSafeString(value.tokenExpiresAt) &&
    (value.scopes === undefined || isSafeStringArray(value.scopes)) &&
    isOptionalSafeString(value.updatedAt) &&
    isOptionalSafeString(value.lastRefreshedAt) &&
    isOptionalSafeString(value.error)
  );
}

function isGoogleMeetAuthProfileSummary(value: Record<string, unknown>): boolean {
  return (
    hasOnlyStructuredKeys(value, ["accountRef", "available", "source"]) &&
    (value.accountRef === undefined ||
      (typeof value.accountRef === "string" && isSafeReferenceValue(value.accountRef))) &&
    typeof value.available === "boolean" &&
    /^(?:oauth_thread|manual_reference|missing)$/.test(String(value.source ?? ""))
  );
}

function isAuthContextSummary(value: Record<string, unknown>): boolean {
  return (
    hasOnlyStructuredKeys(value, ["boundary", "secretRefs"]) &&
    (value.boundary === undefined || typeof value.boundary === "string") &&
    (value.secretRefs === undefined ||
      (Array.isArray(value.secretRefs) &&
        value.secretRefs.every((item) => typeof item === "string" && isSafeOpaqueIdentifier(item))))
  );
}

function isSecretReadinessSummary(value: Record<string, unknown>): boolean {
  return (
    hasOnlyStructuredKeys(value, ["required", "configured", "missing"]) &&
    [value.required, value.configured, value.missing].every(
      (items) =>
        Array.isArray(items) &&
        items.every((item) => typeof item === "string" && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(item)),
    )
  );
}

function isBrowserCookieSummary(value: Record<string, unknown>): boolean {
  return (
    hasOnlyStructuredKeys(value, ["count", "domains"]) &&
    Number.isInteger(value.count) &&
    Number(value.count) >= 0 &&
    Array.isArray(value.domains) &&
    value.domains.every(
      (domain) =>
        typeof domain === "string" &&
        domain.length > 0 &&
        domain.length <= 253 &&
        /^[A-Za-z0-9.-]+$/.test(domain) &&
        !looksLikeExplicitCredential(domain),
    )
  );
}

function isFollowOnReadinessRecord(value: unknown): boolean {
  return (
    isPlainStructuredRecord(value) &&
    hasOnlyStructuredKeys(value, ["key", "label", "state", "note"]) &&
    typeof value.key === "string" &&
    /^(?:device_identity|short_lived_access_token|rotating_refresh_token|request_signing|replay_protection|device_pairing|gateway_base_url|gateway_auth|background_delivery|durable_refresh)$/.test(
      value.key,
    ) &&
    typeof value.label === "string" &&
    /^(?:have_foundation|partial|missing)$/.test(String(value.state ?? "")) &&
    typeof value.note === "string"
  );
}

function isSafeOpaqueIdentifier(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 2_048 &&
    /^[A-Za-z0-9_][A-Za-z0-9._:/@+~=-]*$/.test(value) &&
    !looksLikeExplicitCredential(value)
  );
}

function isSafeReferenceValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 4_096 &&
    value.trim() === value &&
    !containsControlCharacter(value) &&
    !looksLikeExplicitCredential(value)
  );
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

function isSafeCursorValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 4_096 &&
    /^[A-Za-z0-9][A-Za-z0-9._:|+~=%/-]*$/.test(value) &&
    !looksLikeExplicitCredential(value)
  );
}

function isSafeCryptographicDigest(value: string): boolean {
  return /^(?:(?:sha(?:1|224|256|384|512))[:=-])?(?:[a-f0-9]{40}|[a-f0-9]{56}|[a-f0-9]{64}|[a-f0-9]{96}|[a-f0-9]{128})$/i.test(
    value,
  );
}

function looksLikeExplicitCredential(value: string): boolean {
  const trimmed = value.trim();
  const basicCredential = trimmed.match(/^Basic\s+([^\s]+)/iu)?.[1];
  return (
    /^Bearer\s+\S+/iu.test(trimmed) ||
    (basicCredential !== undefined && isBasicAuthorizationCredential(basicCredential)) ||
    /(?:^|\s)(?:Authorization|Proxy-Authorization)\s*:\s*\S+/i.test(value) ||
    containsCredentialAssignmentText(value) ||
    containsCredentialChannelUrl(value) ||
    /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]+@/.test(value) ||
    /grat_[A-Za-z0-9_-]{43}/.test(value) ||
    /(?:[?&](?:api[-_]?key|apikey|key|token|sse[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|signature)=)[^&#\s]+/i.test(
      value,
    ) ||
    PROVIDER_TOKEN_PATTERNS.some((pattern) => pattern.test(value))
  );
}

// Parse a qualified callee only at the value start. Never search forward
// for a new candidate inside a failed identifier or materialize the suffix.
function ordinaryCallBodyStart(input: string, start: number): number | undefined {
  let cursor = start;
  if (input.slice(cursor, cursor + 5).toLowerCase() === "await" && /\s/.test(input.charAt(cursor + 5))) {
    cursor += 5;
    while (/\s/.test(input.charAt(cursor))) cursor++;
    if (input.charAt(cursor) === "(") return cursor + 1;
  }
  for (;;) {
    if (!/[A-Za-z_$]/.test(input.charAt(cursor))) return undefined;
    cursor++;
    while (/[\w$]/.test(input.charAt(cursor))) cursor++;
    if (input.charAt(cursor) === ".") cursor++;
    else if (input.startsWith("::", cursor)) cursor += 2;
    else break;
  }
  while (/\s/.test(input.charAt(cursor))) cursor++;
  return input.charAt(cursor) === "(" ? cursor + 1 : undefined;
}

// Keep offsets in the original text. Read only the head of an ordinary
// call before checking its named arguments. Consuming a complete value
// then rewinding to each nested opener repeatedly scans the same suffix.
function* credentialAssignments(input: string, pattern: RegExp) {
  const literal = createCredentialValuePattern();
  for (let match = pattern.exec(input); match; match = pattern.exec(input)) {
    const quote = match[1] ?? "";
    const label = expandBoundedCredentialLabel(input, match.index + quote.length, match[2] ?? "");
    const sensitive = isSensitiveCredentialLabel(label);
    const start = pattern.lastIndex;
    const bodyStart = sensitive ? undefined : ordinaryCallBodyStart(input, start);
    if (bodyStart !== undefined) {
      pattern.lastIndex = bodyStart;
      continue;
    }
    // Stick to this assignment. Skip ordinary strings as a unit so their
    // contents are not reinterpreted as separate arguments.
    literal.lastIndex = start;
    const value = literal.exec(input)?.[0];
    if (!value) continue;
    pattern.lastIndex = literal.lastIndex;
    if (sensitive) yield { match, label, value, start };
  }
}

function redactCredentialAssignments(input: string, marker: string): SecretTextRedactionResult {
  const parts: string[] = [];
  let cursor = 0;
  let redactionCount = 0;
  for (const { match, value, start } of credentialAssignments(input, createCredentialAssignmentPattern())) {
    if (
      !shouldRedactCredentialAssignment(
        input,
        match.index,
        match[1] ?? "",
        match[2] ?? "",
        match[4] ?? "",
        value,
        marker,
      )
    )
      continue;
    parts.push(input.slice(cursor, start), replaceCredentialLiteral(value, marker));
    cursor = start + value.length;
    redactionCount += 1;
  }
  parts.push(input.slice(cursor));
  return { value: parts.join(""), redactionCount };
}

function containsCredentialAssignmentText(value: string): boolean {
  if (/(\\["'])([A-Za-z_$][A-Za-z0-9_$-]*)\1(\s*)(:=|:|(?<![=!<>])=(?!=|>))(\s*)(\\["'])([\s\S]*?)\6/i.test(value)) {
    const escaped = /(\\["'])([A-Za-z_$][A-Za-z0-9_$-]*)\1(\s*)(:=|:|(?<![=!<>])=(?!=|>))(\s*)(\\["'])([\s\S]*?)\6/gi;
    for (let match = escaped.exec(value); match; match = escaped.exec(value)) {
      if (
        isSensitiveCredentialLabel(match[2] ?? "") &&
        !isNonSecretCredentialAssignment(match[2] ?? "", match[7] ?? "", match[4] ?? "")
      ) {
        return true;
      }
    }
  }
  for (const { match, label, value: assignedValue } of credentialAssignments(
    value,
    createCredentialAssignmentPattern(),
  )) {
    if (!isNonSecretCredentialAssignment(label, assignedValue, match[4] ?? "")) {
      return true;
    }
  }
  return false;
}

/**
 * Expand a quantifier-bounded assignment label to the full identifier run it
 * terminates. The bounded patterns ({0,127}) can match only a SUFFIX of an
 * identifier longer than 128 characters; sensitivity checks must still see the
 * complete label (`SECRET_AAAA…` must not read as `AAAA…`), so guards call
 * this before classifying. Replacement still rewrites only the matched slice,
 * which redacts the assigned value either way.
 */
function expandBoundedCredentialLabel(input: string, labelStart: number, label: string): string {
  let runStart = labelStart;
  while (runStart > 0 && /[A-Za-z0-9_$-]/.test(input.charAt(runStart - 1))) {
    runStart -= 1;
  }
  while (runStart < labelStart && !/[A-Za-z_$]/.test(input.charAt(runStart))) {
    runStart += 1;
  }
  return runStart < labelStart ? `${input.slice(runStart, labelStart)}${label}` : label;
}

function createCredentialAssignmentPattern(): RegExp {
  // The label quantifier is bounded ({0,127} instead of *): real credential
  // labels never exceed it, and an unbounded run makes the whole scan
  // quadratic on long uniform text (every position consumes to the end and
  // backtracks). Same bound applies to the other assignment-shaped patterns;
  // longer labels are re-expanded by expandBoundedCredentialLabel before
  // sensitivity checks so classification still sees the full identifier.
  return /(["']?)([A-Za-z_$][A-Za-z0-9_$-]{0,127})\1(\s*)(:=|:|(?<![=!<>])=(?!=|>))(\s*)/gi;
}

function createCredentialValuePattern(): RegExp {
  // Call arguments: a quote opens a quoted argument when a closing quote
  // follows, and is a plain character only when none does, so each quote has
  // one reading. When it could be either, an unclosed call followed by a run
  // of `""` took exponential time. A Python triple-quoted argument ("""…"""
  // or '''…''') is read first and ends at the first closing triple quote; an
  // ordinary quote may not start one that closes. A call that only parses
  // with every quote as a plain character still matches through the
  // `[^()\r\n]*\)` fallback.
  // What no longer matches is a call that needs its quotes paired the other
  // way round and also holds a parenthesis or line break inside a quoted
  // argument (for example `f("""",  ("")`); allowing both pairings is what
  // made the scan exponential. For a credential, redactUnparsedCredentialCalls
  // still redacts such a call through its closing parenthesis.
  return /(?!(?:Authorization|Proxy-Authorization)\s*:\s)([rubf]{0,2}"(?:\\.|[^"\\])+"|[rubf]{0,2}'(?:\\.|[^'\\])+'|`(?:\\.|[^`\\])+`|(?:(?:process|Bun)\.env|import\.meta\.env)(?:\.[A-Z_][A-Z0-9_]*|\[(?:"[A-Z_][A-Z0-9_]*"|'[A-Z_][A-Z0-9_]*')\])|Deno\.env\.get\((?:"[A-Z_][A-Z0-9_]*"|'[A-Z_][A-Z0-9_]*')\)|os\.(?:environ\[(?:"[A-Z_][A-Z0-9_]*"|'[A-Z_][A-Z0-9_]*')\]|getenv\((?:"[A-Z_][A-Z0-9_]*"|'[A-Z_][A-Z0-9_]*')\))|\$(?:env:)?[A-Z_][A-Z0-9_]*|\$\{(?:env:)?[A-Z_][A-Z0-9_]*\}|%[A-Z_][A-Z0-9_]*%|\$\([^()\r\n]+\)|(?:await\s+)?[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*\s*\((?:(?:"""(?:[^"\\]|\\[\s\S]|"(?!""))*"""|'''(?:[^'\\]|\\[\s\S]|'(?!''))*'''|(?!"""(?:[^"\\]|\\[\s\S]|"(?!""))*""")"(?:\\.|[^"\\])*"|(?!'''(?:[^'\\]|\\[\s\S]|'(?!''))*''')'(?:\\.|[^'\\])*'|[^()"'\r\n]|"(?!(?:\\.|[^"\\])*")|'(?!(?:\\.|[^'\\])*'))*\)|[^()\r\n]*\))\??|[^\s,;)"'\]}[]+)(?=$|[\s,;)"'\]}])/iy;
}

function isNonSecretCredentialAssignment(label: string, assignedValue: string, separator = ""): boolean {
  const rawValue = assignedValue.trim();
  const normalizedValue = unwrapCredentialLiteral(rawValue);
  const normalizedLabel = normalizeStructuredKey(label);
  if (/^\[REDACTED(?:_[A-Z]+)?(?::[^\]]+)?\]?$/.test(normalizedValue)) {
    return true;
  }
  if (normalizedValue.includes("[REDACTED]")) {
    return true;
  }
  if (/^(?:true|false|null|undefined)$/i.test(normalizedValue)) {
    return true;
  }
  if (/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i.test(normalizedValue)) {
    return normalizedLabel === "FENCING_TOKEN" || isSafeTokenMetricKey(normalizedLabel);
  }
  if (/^(?:await\s+)?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\s*\(\s*\)$/i.test(normalizedValue)) {
    return true;
  }
  if (isCredentialReferenceExpression(normalizedValue)) {
    return true;
  }
  if (separator === ":=" && rawValue === normalizedValue && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(normalizedValue)) {
    return true;
  }
  if (isSafeDynamicAuthorizationTemplate(normalizedLabel, rawValue)) {
    return true;
  }
  if (isSafeCredentialMetadataLabel(label) && (rawValue.startsWith("[") || rawValue.startsWith("{"))) {
    return true;
  }
  if (/_HASH$/.test(normalizedLabel) && isSafeCryptographicDigest(normalizedValue)) {
    return true;
  }
  if (
    /_STORAGE$/.test(normalizedLabel) &&
    /^(?:strong|partial|weak|unknown|not_applicable|keychain|vault)$/i.test(normalizedValue)
  ) {
    return true;
  }
  if (
    /_FIELD_KEYS$/.test(normalizedLabel) &&
    /^[A-Za-z_][A-Za-z0-9_.-]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.-]*)*$/.test(normalizedValue)
  ) {
    return true;
  }
  if (/(?:_FILE|_FILES)$/.test(normalizedLabel) && /^(?:[A-Za-z]:[\\/]|[./~\\])[^\r\n]*$/.test(normalizedValue)) {
    return true;
  }
  if (
    /_(?:ENV|ENV_NAME|HANDLE|ID|REF|REFERENCE)$/.test(normalizedLabel) &&
    /^(?:[A-Za-z_][A-Za-z0-9_.-]*|(?:keychain|vault|memory|artifact):[^\s]+)$/.test(normalizedValue)
  ) {
    return true;
  }
  if (
    separator === ":" &&
    (/^(?:any|bigint|boolean|never|number|object|string|str|symbol|unknown|void|String\??|&str)$/i.test(
      normalizedValue,
    ) ||
      /^[A-Z][A-Za-z0-9_$.]*(?:<|$)/.test(normalizedValue) ||
      /^(?:typeof\b|[a-z_$][A-Za-z0-9_$.]*<|\()/.test(normalizedValue))
  ) {
    return true;
  }
  if (
    /^(?:config|context|credentials|ctx|env|input|options|props|secrets|settings|state|this)(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(
      normalizedValue,
    )
  ) {
    return true;
  }
  return (
    /_(?:ALGORITHM|CONFIGURED|CONTEXT|ENABLED|ENV|HANDLE|ID|IDS|KIND|METHOD|MODE|NAME|POLICY|PRESENT|PROFILE|READINESS|REF|REFERENCE|REQUIRED|REQUIREMENTS|SCHEME|SOURCE|STATE|STATUS|SUPPORTED|TYPE)$/.test(
      normalizedLabel,
    ) && /^[A-Za-z_$][A-Za-z0-9_$.-]*$/.test(normalizedValue)
  );
}

function unwrapCredentialLiteral(value: string): string {
  const literal = /^(?:[rubf]{0,2})(["'`])([\s\S]*)\1$/i.exec(value);
  if (literal) {
    return literal[2] ?? "";
  }
  const delimiter = value[0];
  if ((delimiter === '"' || delimiter === "'" || delimiter === "`") && value.endsWith(delimiter)) {
    return value.slice(1, -1);
  }
  return value;
}

function replaceCredentialLiteral(value: string, marker: string): string {
  const literal = /^([rubf]{0,2})(["'`])[\s\S]*\2$/i.exec(value.trim());
  return literal ? `${literal[1]}${literal[2]}${marker}${literal[2]}` : marker;
}

function decodeJsonUnicodeLabel(value: string): string {
  return value.replace(/\\u([0-9a-f]{4})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function isSensitiveCredentialLabel(label: string): boolean {
  return isSensitiveStructuredKey(label);
}

function isSafeCredentialMetadataLabel(label: string): boolean {
  const normalized = normalizeStructuredKey(label);
  return (
    /_(?:ALGORITHM|CONFIGURED|CONTEXT|COUNT|COUNTS|ENABLED|ENV|ENVS|ENV_NAME|FIELD_KEYS|FILE|FILES|HANDLE|HANDLES|HASH|ID|IDS|KIND|METHOD|METHODS|MODE|NAME|POLICY|PRESENT|PROFILE|READINESS|REF|REFS|REFERENCE|REFERENCES|REQUIRED|REQUIREMENTS|SCHEME|SOURCE|STATE|STATUS|STATUS_CODES|STORAGE|SUPPORTED|TYPE)$/.test(
      normalized,
    ) ||
    (/_(?:URL|URI|ENDPOINT)$/.test(normalized) && !/(?:^|_)WEBHOOK_(?:URL|URI|ENDPOINT)$/.test(normalized))
  );
}

function isExecutableSecretLabel(label: string): boolean {
  if (!isSensitiveCredentialLabel(label)) {
    return false;
  }
  const normalized = normalizeStructuredKey(label);
  return !/_(?:ALGORITHM|CONFIGURED|CONTEXT|COUNT|COUNTS|ENABLED|ENV|ENVS|ENV_NAME|HEADER_NAME|ID|IDS|KIND|METHOD|MODE|NAME|POLICY|PRESENT|PROFILE|READINESS|REF|REFS|REFERENCE|REFERENCES|REQUIRED|REQUIREMENTS|SCHEME|SOURCE|STATE|STATUS|SUPPORTED|TYPE)$/.test(
    normalized,
  );
}

function isAuthorizationCredentialLabel(label: string): boolean {
  return /(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER)(?:_|$)/.test(normalizeStructuredKey(label));
}

function isSafeDynamicAuthorizationTemplate(normalizedLabel: string, value: string): boolean {
  if (!/(?:^|_)(?:AUTH|AUTHENTICATION|AUTHORIZATION|BEARER)(?:_|$)/.test(normalizedLabel)) {
    return false;
  }
  return (
    /^`(?:Bearer|Basic)\s+\$\{[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\}`$/i.test(value) ||
    /^f["'](?:Bearer|Basic)\s+\{[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\}["']$/i.test(value) ||
    /^["'](?:Bearer|Basic)\s+\$[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*["']$/i.test(value) ||
    /^["'](?:Bearer|Basic)\s*["']$/i.test(value)
  );
}

function isNonLiteralCredentialDeclaration(
  input: string,
  offset: number,
  assignedValue: string,
  separator: string,
  labelQuote: string,
): boolean {
  if (labelQuote || separator !== "=" || !Number.isFinite(offset)) {
    return false;
  }
  const lineStart = boundedLineStart(input, offset);
  const prefix = input.slice(lineStart, offset);
  if (!/\b(?:const|let|val|var)\s*$/.test(prefix)) {
    return false;
  }
  const value = assignedValue.trim();
  return (
    !/^(?:true|false|null|undefined)$/i.test(value) &&
    (isCredentialReferenceExpression(value) ||
      /^(?:await\s+)?[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*\s*\(\s*\)\??$/.test(value) ||
      /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value))
  );
}

function isCredentialTypeAnnotationBeforeInitializer(
  input: string,
  offset: number,
  separator: string,
  labelQuote: string,
): boolean {
  if (labelQuote || separator !== ":" || !Number.isFinite(offset)) {
    return false;
  }
  const lineEnd = boundedLineEnd(input, offset);
  const line = input.slice(offset, lineEnd);
  const colon = line.indexOf(":");
  return colon >= 0 && /\s*=\s*["'`]/.test(line.slice(colon + 1));
}

function isCredentialTypeProperty(input: string, offset: number, separator: string, labelQuote: string): boolean {
  if (labelQuote || (separator !== ":" && separator !== "=") || !Number.isFinite(offset)) {
    return false;
  }
  const prefix = input.slice(Math.max(0, offset - 4_096), offset);
  const openBrace = prefix.lastIndexOf("{");
  if (openBrace <= prefix.lastIndexOf("}")) {
    return false;
  }
  const beforeBrace = prefix.slice(0, openBrace);
  const boundary = Math.max(beforeBrace.lastIndexOf("}"), beforeBrace.lastIndexOf(";"));
  const declaration = beforeBrace.slice(boundary + 1);
  return separator === "="
    ? /\b(?:const\s+)?enum\b/.test(declaration)
    : /\b(?:type|interface|struct|enum)\b/.test(declaration);
}

function isCredentialTypeAlias(input: string, offset: number, separator: string, labelQuote: string): boolean {
  if (labelQuote || separator !== "=" || !Number.isFinite(offset)) {
    return false;
  }
  const lineStart = boundedLineStart(input, offset);
  return /\btype\s+$/.test(input.slice(lineStart, offset));
}

function isNonLiteralCredentialObjectProperty(
  input: string,
  offset: number,
  assignedValue: string,
  separator: string,
  labelQuote: string,
): boolean {
  if (labelQuote || separator !== ":" || !Number.isFinite(offset)) {
    return false;
  }
  const prefix = input.slice(Math.max(0, offset - 4_096), offset);
  if (prefix.lastIndexOf("{") <= prefix.lastIndexOf("}")) {
    return false;
  }
  const value = assignedValue.trim();
  return (
    isCredentialReferenceExpression(value) ||
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value) ||
    /^(?:await\s+)?[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*\s*\(\s*\)\??$/.test(value)
  );
}

function isNonLiteralCredentialParameterDefault(
  input: string,
  offset: number,
  assignedValue: string,
  separator: string,
  labelQuote: string,
): boolean {
  if (labelQuote || separator !== "=" || !Number.isFinite(offset)) {
    return false;
  }
  const prefix = input.slice(Math.max(0, offset - 4_096), offset);
  const openParen = prefix.lastIndexOf("(");
  if (openParen <= prefix.lastIndexOf(")")) {
    return false;
  }
  const beforeParen = prefix.slice(Math.max(0, openParen - 256), openParen);
  if (
    !/(?:\bfunction\s+[A-Za-z_$][A-Za-z0-9_$]*|\bconstructor|\b(?:async\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*)$/.test(
      beforeParen,
    )
  ) {
    return false;
  }
  // A quoted literal is still a credential even when its contents look
  // like a variable name. Only the unquoted reference can be exempt.
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(assignedValue.trim());
}

function isCredentialControlFlowLabel(input: string, offset: number, separator: string, labelQuote: string): boolean {
  if (labelQuote || separator !== ":" || !Number.isFinite(offset)) {
    return false;
  }
  const lineStart = boundedLineStart(input, offset);
  const prefix = input.slice(lineStart, offset);
  return /\bcase\s*$/.test(prefix) || /\?[^:\r\n]*$/.test(prefix);
}

function isAuthorizationCodeContext(match: string, input: string, offset: number): boolean {
  if (!Number.isFinite(offset)) {
    return false;
  }
  const prefix = input.slice(Math.max(0, offset - 4_096), offset);
  const lineStart = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r")) + 1;
  const linePrefix = prefix.slice(lineStart);
  const separatorIndex = match.indexOf(":");
  const rawAssignedValue = match.slice(separatorIndex + 1).trim();
  const assignedValue = rawAssignedValue.replace(/\s*[;,}]\s*$/, "").trim();
  const looksLikeCode =
    /\b(?:const|let|var|function|interface|type|class|return)\b/.test(linePrefix) ||
    linePrefix.lastIndexOf("{") > linePrefix.lastIndexOf("}") ||
    linePrefix.lastIndexOf("(") > linePrefix.lastIndexOf(")");
  return (
    /^(?:any|bigint|boolean|never|number|object|string|str|symbol|unknown|void|String\??|&str)$/i.test(assignedValue) ||
    /^(?:typeof\s+)?[A-Za-z_$][A-Za-z0-9_$.]*(?:<[^\r\n;{}]+>)?\??$/.test(assignedValue) ||
    isCredentialReferenceExpression(assignedValue) ||
    (looksLikeCode &&
      /^(?:any|bigint|boolean|never|number|object|string|str|symbol|unknown|void|String\??|&str|[A-Z][A-Za-z0-9_$.]*(?:<[^\r\n;{}]+>)?\??)(?:\s*=\s*(?:[A-Za-z_$][A-Za-z0-9_$.]*|null|undefined))?\s*[),;{].*$/i.test(
        rawAssignedValue,
      )) ||
    (looksLikeCode && isSafeDynamicAuthorizationTemplate("AUTHORIZATION", rawAssignedValue.replace(/\s*[;}]+\s*$/, "")))
  );
}

function boundedLineStart(input: string, offset: number): number {
  const windowStart = Math.max(0, offset - 4_096);
  const prefix = input.slice(windowStart, offset);
  return windowStart + Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r")) + 1;
}

function boundedLineEnd(input: string, offset: number): number {
  const windowEnd = Math.min(input.length, offset + 4_096);
  const suffix = input.slice(offset, windowEnd);
  const lineBreak = suffix.search(/[\r\n]/);
  return lineBreak < 0 ? windowEnd : offset + lineBreak;
}

function isAuthorizationObjectLiteralContext(input: string, offset: number): boolean {
  if (!Number.isFinite(offset)) {
    return false;
  }
  const prefix = input.slice(0, offset).replace(/[ \t]+$/, "");
  return prefix.endsWith("{") || prefix.endsWith(",");
}

function isCredentialReferenceExpression(value: string): boolean {
  return (
    /^(?:(?:process|Bun)\.env|import\.meta\.env)\.[A-Z_][A-Z0-9_]*$/.test(value) ||
    /^(?:(?:process|Bun)\.env|import\.meta\.env)\[["'][A-Z_][A-Z0-9_]*["']\]$/.test(value) ||
    /^Deno\.env\.get\(["'][A-Z_][A-Z0-9_]*["']\)$/.test(value) ||
    /^os\.(?:environ\[["'][A-Z_][A-Z0-9_]*["']\]|getenv\(["'][A-Z_][A-Z0-9_]*["']\))$/.test(value) ||
    /^\$(?:env:)?[A-Z_][A-Z0-9_]*$/i.test(value) ||
    /^\$\{(?:env:)?[A-Z_][A-Z0-9_]*\}$/i.test(value) ||
    /^%[A-Z_][A-Z0-9_]*%$/i.test(value) ||
    /^\$\([^()\r\n]+\)$/.test(value) ||
    /^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(value) ||
    isApprovedCredentialReferenceCall(value)
  );
}

function isApprovedCredentialReferenceCall(value: string): boolean {
  const candidate = value.trim().replace(/\?$/, "");
  if (
    /^format!\(\s*["'](?:Bearer|Basic)\s+\{\}["']\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*\s*\)$/i.test(
      candidate,
    )
  ) {
    return true;
  }
  const name = /^(?:await\s+)?([A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*)!?\s*\(/.exec(
    candidate,
  )?.[1];
  return Boolean(
    name &&
    /^(?:getSecret|secrets\.get|secret_store\.get|secretStore\.get|Deno\.env\.get|os\.getenv|os\.Getenv|System\.getenv|std::env::var)$/i.test(
      name,
    ),
  );
}

function redactCredentialCallLiterals(value: string, marker: string): string {
  return value.replace(
    /([rubf]{0,2})(["'`])(?:\\.|(?!\2)[^\\])*\2/gi,
    (_match, prefix, quote) => `${prefix}${quote}${marker}${quote}`,
  );
}

function credentialCallContainsLiteral(value: string): boolean {
  return /[rubf]{0,2}["'`](?:\\.|[^"'`\\])*["'`]/i.test(value);
}

function isProjectedCredentialCallPrefix(
  input: string,
  offset: number,
  assignedValue: string,
  marker: string,
): boolean {
  if (!/(?:\(|!)$/.test(assignedValue.trim())) {
    return false;
  }
  const statement = input.slice(offset, Math.min(input.length, offset + 512)).split(/[;\r\n]/, 1)[0] ?? "";
  return statement.includes(marker);
}

function shouldRedactCredentialAssignment(
  input: string,
  offset: number,
  quote: string,
  label: string,
  separator: string,
  assignedValue: string,
  marker: string,
): boolean {
  const fullLabel = expandBoundedCredentialLabel(input, offset + quote.length, label);
  return (
    isSensitiveCredentialLabel(fullLabel) &&
    !isSafeDynamicAuthorizationStatement(input, offset, label) &&
    !isProjectedCredentialCallPrefix(input, offset, assignedValue, marker) &&
    !isNonSecretCredentialAssignment(fullLabel, assignedValue, separator) &&
    !isNonLiteralCredentialDeclaration(input, offset, assignedValue, separator, quote) &&
    !isCredentialTypeAnnotationBeforeInitializer(input, offset, separator, quote) &&
    !isCredentialTypeProperty(input, offset, separator, quote) &&
    !isCredentialTypeAlias(input, offset, separator, quote) &&
    !isNonLiteralCredentialParameterDefault(input, offset, assignedValue, separator, quote) &&
    !isCredentialControlFlowLabel(input, offset, separator, quote) &&
    !isNonLiteralCredentialObjectProperty(input, offset, assignedValue, separator, quote)
  );
}

/**
 * When the assignment pattern cannot parse a credential's call (for example
 * `password=f("""",  ("rosebud")`, whose quotes pair only a way the pattern no
 * longer reads), it falls back to a bare token and would redact just `f(`,
 * leaving the arguments visible. Redact such a value through its call instead:
 * to the `)` that balances its parentheses (quotes ignored), or the last `)` on
 * the line when none does, keeping whatever follows. This only widens a
 * redaction the assignment rule makes anyway, skips calls the call-literal rule
 * already rewrote, and reads each stretch of text once.
 */
function redactUnparsedCredentialCalls(input: string, marker: string): SecretTextRedactionResult {
  if (!input.includes("(")) {
    return { value: input, redactionCount: 0 };
  }
  const pattern = createCredentialAssignmentPattern();
  const parts: string[] = [];
  let cursor = 0;
  let redactionCount = 0;
  let line = { end: -1, lastClose: -1 };
  for (const { match, value, start: valueStart } of credentialAssignments(input, pattern)) {
    const quote = match[1] ?? "";
    const valueEnd = valueStart + value.length;
    if (!value.includes("(") || /\)\??$/.test(value)) {
      continue;
    }
    if (!shouldRedactCredentialAssignment(input, match.index, quote, match[2] ?? "", match[4] ?? "", value, marker)) {
      continue;
    }
    if (valueEnd > line.end) {
      line = lineWithLastCloseParen(input, valueEnd);
    }
    if (line.lastClose < valueEnd) {
      continue;
    }
    const close = balancedCloseParen(input, valueStart, line.lastClose);
    pattern.lastIndex = close + 1;
    const call = input.slice(valueStart, close + 1);
    if (call.includes(marker) || call.includes("[REDACTED")) {
      continue;
    }
    parts.push(input.slice(cursor, valueStart), replaceCredentialLiteral(call, marker));
    cursor = close + 1;
    redactionCount += 1;
  }
  if (redactionCount === 0) {
    return { value: input, redactionCount };
  }
  parts.push(input.slice(cursor));
  return { value: parts.join(""), redactionCount };
}

/** The end of the line holding `from`, and its last `)` at or after `from` (-1 when none). */
function lineWithLastCloseParen(input: string, from: number): { end: number; lastClose: number } {
  let end = from;
  while (end < input.length && input[end] !== "\n" && input[end] !== "\r") {
    end += 1;
  }
  let lastClose = end - 1;
  while (lastClose >= from && input[lastClose] !== ")") {
    lastClose -= 1;
  }
  return { end, lastClose: lastClose >= from ? lastClose : -1 };
}

/**
 * The `)` that balances the call starting at `start`, or `limit` (the line's
 * last `)`) when none does or when a quote comes first: the quotes are what the
 * pattern could not read, so a parenthesis after one may be inside a string.
 */
function balancedCloseParen(input: string, start: number, limit: number): number {
  let depth = 0;
  for (let index = start; index < limit; index += 1) {
    const char = input[index];
    if (char === '"' || char === "'" || char === "`") {
      return limit;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return limit;
}

function isSafeDynamicAuthorizationStatement(input: string, offset: number, label: string): boolean {
  if (!isAuthorizationCredentialLabel(label)) {
    return false;
  }
  const statement = input.slice(offset, boundedLineEnd(input, offset));
  return /(?:=|:=)\s*format!\(\s*["'](?:Bearer|Basic)\s+\{\}["']\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*\s*\)/i.test(
    statement,
  );
}

function containsCredentialChannelUrl(value: string): boolean {
  return (
    /https?:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/i.test(value) ||
    /https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/i.test(
      value,
    ) ||
    /https?:\/\/api\.telegram\.org\/bot[A-Za-z0-9:_-]+/i.test(value)
  );
}

function normalizeStructuredKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

function redactCredentialCollections(value: string, marker: string): SecretTextRedactionResult {
  const assignment =
    /(\\["']|["']?)((?:\\u[0-9a-f]{4}|[A-Za-z_$][A-Za-z0-9_$-]{0,127}))\1(\s*)(:=|:|(?<![=!<>])=(?!=|>))(\s*)/gi;
  const replacements: Array<{ start: number; end: number }> = [];
  for (let match = assignment.exec(value); match; match = assignment.exec(value)) {
    const quote = match[1] ?? "";
    const label = decodeJsonUnicodeLabel(
      expandBoundedCredentialLabel(value, match.index + quote.length, match[2] ?? ""),
    );
    const separator = match[4] ?? "";
    if (
      !isSensitiveCredentialLabel(label) ||
      isSafeCredentialMetadataLabel(label) ||
      isCredentialTypeProperty(value, match.index, separator, quote) ||
      isCredentialTypeAlias(value, match.index, separator, quote)
    ) {
      continue;
    }
    const collectionStart = match.index + match[0].length;
    const opening = value[collectionStart] ?? "";
    if (opening !== "[" && opening !== "{") {
      continue;
    }
    const closing = opening === "[" ? "]" : "}";
    const closingIndex = findClosingCollectionDelimiter(value, collectionStart, closing);
    const logicalLineEnd = findLogicalLineEnd(value, collectionStart);
    const collectionEnd = closingIndex >= 0 ? closingIndex + 1 : logicalLineEnd;
    if (
      !quote &&
      isCredentialReferenceCollectionContext(value, match.index, value.slice(collectionStart, collectionEnd))
    ) {
      assignment.lastIndex = Math.max(assignment.lastIndex, collectionEnd);
      continue;
    }
    replacements.push({
      start: collectionStart,
      end: collectionEnd,
    });
    assignment.lastIndex = Math.max(assignment.lastIndex, closingIndex >= 0 ? closingIndex + 1 : logicalLineEnd);
  }
  let redacted = value;
  for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
    redacted = `${redacted.slice(0, replacement.start)}${marker}${redacted.slice(replacement.end)}`;
  }
  return { value: redacted, redactionCount: replacements.length };
}

function isCredentialReferenceCollectionContext(_input: string, _offset: number, collection: string): boolean {
  const body = collection.slice(1, -1).trim();
  if (!body || /["'`]/.test(body)) {
    return false;
  }
  return body.split(",").every((entry) => {
    const separator = collection.startsWith("{") ? entry.indexOf(":") : -1;
    const candidate = (separator >= 0 ? entry.slice(separator + 1) : entry).trim();
    return (
      isCredentialReferenceExpression(candidate) ||
      /^[A-Za-z_$][A-Za-z0-9_$]*(?:Ref|Reference|Handle)$/i.test(candidate)
    );
  });
}

function findClosingCollectionDelimiter(value: string, start: number, expectedClose: string): number {
  const opening = value[start] ?? "";
  let depth = 1;
  let quote = "";
  let escaped = false;
  for (let index = start + 1; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
    } else if (character === opening) {
      depth += 1;
    } else if (character === expectedClose) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function findLogicalLineEnd(value: string, start: number): number {
  const lineBreak = value.slice(start).search(/[\r\n]/);
  return lineBreak < 0 ? value.length : start + lineBreak;
}

function buildSecretPatterns(marker: string, options: SecretTextRedactionOptions): SecretPattern[] {
  const envAssignmentPattern: SecretPattern = {
    pattern: /\b([A-Z][A-Z0-9_]{2,}=)\S{16,}\b/g,
    replace: (_match, prefix) => (options.redactEnvAssignmentsAsWhole ? marker : prefix + marker),
  };
  // When a quoted span has no header, consume its body once. Otherwise
  // each escaped quote can rescan the entire suffix. Leave the closer
  // available as an opener and only count actual header replacements.
  const patterns: SecretPattern[] = [
    {
      pattern:
        /(?<![A-Za-z0-9_)\]}])`(?:((?:\\.|[^`\\])*?\b(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*:\s*)(?:\\.|[^`\\])*`|(?:\\.|[^`\\])*)/gi,
      shouldRedact: (_match, header) => header !== undefined,
      replace: (_match, prefix) => `\`${prefix}${marker}\``,
    },
    {
      pattern:
        /(?<![A-Za-z0-9_)\]}])"(?:((?:\\.|[^"\\])*?\b(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*:\s*)(?:\\.|[^"\\])*"|(?:\\.|[^"\\])*)/gi,
      shouldRedact: (_match, header) => header !== undefined,
      replace: (_match, prefix) => `"${prefix}${marker}"`,
    },
    {
      pattern:
        /(?<![A-Za-z0-9_)\]}])'(?:((?:\\.|[^'\\])*?\b(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*:\s*)(?:\\.|[^'\\])*'|(?:\\.|[^'\\])*)/gi,
      shouldRedact: (_match, header) => header !== undefined,
      replace: (_match, prefix) => `'${prefix}${marker}'`,
    },
    {
      pattern: /(^|\r?\n)([ \t]*)(Authorization|Proxy-Authorization)\s*:\s*[^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*/gi,
      shouldRedact: (match, _linePrefix, _indent, _header, offset, input) =>
        !match.includes(marker) && !isAuthorizationCodeContext(match, input, Number(offset)),
      replace: (_match, linePrefix, indent, header) => `${linePrefix}${indent}${header}: ${marker}`,
    },
    {
      // The run of spaces and tabs may only start where the run starts:
      // otherwise a long run was rescanned from each of its positions.
      pattern: /(^|(?<![ \t])[ \t]+)(Authorization|Proxy-Authorization)\s*:\s*[^\r\n]+/gi,
      shouldRedact: (match, _prefix, _header, offset, input) =>
        !match.includes(marker) &&
        !isAuthorizationObjectLiteralContext(input, Number(offset)) &&
        !isAuthorizationCodeContext(match, input, Number(offset)),
      replace: (_match, prefix, header) => `${prefix}${header}: ${marker}`,
    },
    {
      pattern: /(^|\r?\n)([ \t]*)(Cookie|Set-Cookie)\s*:\s*[^\r\n]*(?:\r?\n[ \t]+[^\r\n]+)*/gi,
      replace: (_match, linePrefix, indent, header) => `${linePrefix}${indent}${header}: ${marker}`,
    },
    {
      pattern: /\b(Authorization|Proxy-Authorization)(\s*:\s*)([^,\r\n}]+)(?=[,}\r\n]|$)/gi,
      shouldRedact: (match, header, _separator, assignedValue, offset, input) =>
        !match.includes(marker) &&
        isAuthorizationObjectLiteralContext(input, Number(offset)) &&
        !/^["'`]/.test(assignedValue.trim()) &&
        !isAuthorizationCodeContext(match, input, Number(offset)) &&
        !isNonSecretCredentialAssignment(header, assignedValue, ":"),
      replace: (_match, header, separator) => `${header}${separator}${marker}`,
    },
    // Only start at the beginning of the identifier run. Re-scanning at
    // every hyphen is quadratic; truncating keys loses sensitive segments.
    {
      pattern:
        /(?<![A-Za-z0-9_$-])([0-9-]*[A-Za-z_$][A-Za-z0-9_$-]*)\b(\s*:\s*)[|>][+\-0-9]*[^\r\n]*(?:\r?\n(?:[ \t]+[^\r\n]*|(?=\r?\n)))+/gi,
      shouldRedact: (_match, label) => isSensitiveCredentialLabel(label),
      replace: (_match, label, beforeValue) => `${label}${beforeValue}${marker}`,
    },
    {
      pattern:
        /(?<![A-Za-z0-9_$-])([0-9-]*[A-Za-z_$][A-Za-z0-9_$-]*)\b([ \t]*:[ \t]*)(\r?\n(?:[ \t]+[^\r\n]*(?:\r?\n|$)|\r?\n)+)/gi,
      shouldRedact: (_match, label, _beforeValue, _block, offset, input) =>
        isSensitiveCredentialLabel(label) &&
        !isSafeCredentialMetadataLabel(label) &&
        !isCredentialControlFlowLabel(input, Number(offset), ":", ""),
      replace: (match, label, beforeValue) =>
        `${label}${beforeValue.endsWith(" ") ? beforeValue : `${beforeValue} `}${marker}${/\r?\n$/.test(match) ? "\n" : ""}`,
    },
    {
      pattern:
        /(?<![A-Za-z0-9_$-])([0-9-]*[A-Za-z_$][A-Za-z0-9_$-]*)\b(\s*:\s*)(?:(?:!!|!|&)[^\s\r\n]+\s+|\*[^\s\r\n]+)[^\r\n]*/gi,
      shouldRedact: (match, label) =>
        isSensitiveCredentialLabel(label) && !isSafeCredentialMetadataLabel(label) && !/\s=/.test(match),
      replace: (_match, label, beforeValue) => `${label}${beforeValue}${marker}`,
    },
    {
      pattern:
        /(\\["'])((?=[A-Za-z0-9_$-]*\\u[0-9a-f]{4})(?:\\u[0-9a-f]{4}|[A-Za-z0-9_$-])+?)\1(\s*:\s*)(\\["'])([\s\S]*?)\4/gi,
      shouldRedact: (_match, _quote, encodedLabel, _beforeValue, _valueQuote, assignedValue) => {
        const label = decodeJsonUnicodeLabel(encodedLabel);
        return (
          isSensitiveCredentialLabel(label) &&
          !isSafeCredentialMetadataLabel(label) &&
          !isNonSecretCredentialAssignment(label, assignedValue, ":")
        );
      },
      replace: (_match, quote, encodedLabel, beforeValue, valueQuote) =>
        `${quote}${encodedLabel}${quote}${beforeValue}${valueQuote}${marker}${valueQuote}`,
    },
    {
      pattern:
        /(["'])((?=[A-Za-z0-9_$-]*\\u[0-9a-f]{4})(?:\\u[0-9a-f]{4}|[A-Za-z0-9_$-])+?)\1(\s*:\s*)([rubf]{0,2}"(?:\\.|[^"\\])*"|[rubf]{0,2}'(?:\\.|[^'\\])*'|\[[^\]\r\n]*\]|\{[^}\r\n]*\}|[^\s,}\]]+)/gi,
      shouldRedact: (_match, _quote, encodedLabel, _beforeValue, assignedValue) => {
        const label = decodeJsonUnicodeLabel(encodedLabel);
        return (
          isSensitiveCredentialLabel(label) &&
          !isSafeCredentialMetadataLabel(label) &&
          !isNonSecretCredentialAssignment(label, assignedValue, ":")
        );
      },
      replace: (_match, quote, encodedLabel, beforeValue, assignedValue) =>
        `${quote}${encodedLabel}${quote}${beforeValue}${replaceCredentialLiteral(assignedValue, marker)}`,
    },
    ...(options.redactEnvAssignmentsAsWhole ? [envAssignmentPattern] : []),
    {
      pattern: /\bgca:(grat_[A-Za-z0-9_-]{43}):(a|r)\b/gi,
      replace: (_match, _token, decision) => `gca:${marker}:${decision}`,
    },
    {
      pattern: /grat_[A-Za-z0-9_-]{43}/g,
      replace: () => marker,
    },
    {
      pattern: /(https?:\/\/hooks\.slack(?:-gov)?\.com\/services\/)[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/gi,
      replace: (_match, prefix) => `${prefix}${marker}/${marker}/${marker}`,
    },
    {
      pattern:
        /(https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/)[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/gi,
      replace: (_match, prefix) => `${prefix}${marker}/${marker}`,
    },
    {
      pattern: /(https?:\/\/api\.telegram\.org\/bot)[A-Za-z0-9:_-]+/gi,
      replace: (_match, prefix) => `${prefix}${marker}`,
    },
    {
      pattern:
        /([?&](?:api[-_]?key|apikey|key|token|sse[-_]?token|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|signature)=)[^&#\s]+/gi,
      replace: (_match, prefix) => `${prefix}${marker}`,
    },
    {
      pattern:
        /(["'])(-{1,2}([A-Za-z][A-Za-z0-9_-]*))\1(\s*,\s*)(["'`])(?:Bearer|Basic)\5(\s*,\s*)(["'`])((?:\\.|(?!\7)[^\\])*)\7/gi,
      shouldRedact: (_match, _flagQuote, _flag, label) =>
        isExecutableSecretLabel(label) && isAuthorizationCredentialLabel(label),
      replace: (_match, flagQuote, flag, _label, between, valueQuote, secondBetween, tokenQuote) =>
        `${flagQuote}${flag}${flagQuote}${between}${valueQuote}${marker}${valueQuote}${secondBetween}${tokenQuote}${marker}${tokenQuote}`,
    },
    {
      pattern: /(["'])(-{1,2}([A-Za-z][A-Za-z0-9_-]*))\1(\s*,\s*)(["'`])((?:\\.|(?!\5)[^\\])*)\5/gi,
      shouldRedact: (_match, _flagQuote, _flag, label, _between, _valueQuote, value) =>
        isExecutableSecretLabel(label) && !isCredentialReferenceExpression(value),
      replace: (_match, flagQuote, flag, _label, between, valueQuote) =>
        `${flagQuote}${flag}${flagQuote}${between}${valueQuote}${marker}${valueQuote}`,
    },
    {
      pattern:
        /(^|[ \t\r\n])(-{1,2}([A-Za-z][A-Za-z0-9_-]*)[ \t]+)((?:Bearer|Basic)[ \t]+[^\s]+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^\s]+)/gi,
      shouldRedact: (_match, _leading, _prefix, label, value) =>
        isExecutableSecretLabel(label) && !isCredentialReferenceExpression(unwrapCredentialLiteral(value)),
      replace: (_match, leading, prefix, _label, value) => {
        const delimiter = value[0];
        const quoted = (delimiter === '"' || delimiter === "'" || delimiter === "`") && value.endsWith(delimiter);
        return `${leading}${prefix}${quoted ? `${delimiter}${marker}${delimiter}` : marker}`;
      },
    },
    {
      pattern: /(\\["'])([A-Za-z_$][A-Za-z0-9_$-]*)\1(\s*)(:=|:|(?<![=!<>])=(?!=|>))(\s*)(\\["'])([\s\S]*?)\6/gi,
      shouldRedact: (_match, _keyQuote, label, _beforeSeparator, separator, _afterSeparator, _valueQuote, value) =>
        isSensitiveCredentialLabel(label) && !isNonSecretCredentialAssignment(label, value, separator),
      replace: (_match, keyQuote, label, beforeSeparator, separator, afterSeparator, valueQuote) =>
        `${keyQuote}${label}${keyQuote}${beforeSeparator}${separator}${afterSeparator}${valueQuote}${marker}${valueQuote}`,
    },
    {
      pattern:
        /(["']?)([A-Za-z_$][A-Za-z0-9_$-]{0,127})\1(\s*)(:=|(?<![=!<>])=(?!=|>))(\s*)((?:await\s+)?[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*!?\s*\((?:[rubf]{0,2}"(?:\\.|[^"\\])*"|[rubf]{0,2}'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[^()"'`;\r\n]|\([^()\r\n]*\))*\)\??)/gi,
      shouldRedact: (
        _match,
        quote,
        label,
        _beforeSeparator,
        _separator,
        _afterSeparator,
        expression,
        offset,
        input,
      ) => {
        const fullLabel = expandBoundedCredentialLabel(input, Number(offset) + quote.length, label);
        return (
          isSensitiveCredentialLabel(fullLabel) &&
          !isSafeCredentialMetadataLabel(fullLabel) &&
          credentialCallContainsLiteral(expression) &&
          !isApprovedCredentialReferenceCall(expression)
        );
      },
      replace: (_match, quote, label, beforeSeparator, separator, afterSeparator, expression) =>
        `${quote}${label}${quote}${beforeSeparator}${separator}${afterSeparator}${redactCredentialCallLiterals(expression, marker)}`,
    },
    {
      pattern:
        /(?<![A-Za-z0-9_$-])([0-9-]*[A-Za-z_$][A-Za-z0-9_$-]*)\b(\s*:\s*)((?:(?:=>)|[^=;}\r\n]){1,256}?)(\s*=\s*)([rubf]{0,2}"(?:\\.|[^"\\])*"|[rubf]{0,2}'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gi,
      shouldRedact: (_match, label) => isSensitiveCredentialLabel(label),
      replace: (_match, label, beforeType, typeExpression, beforeValue, literal) =>
        `${label}${beforeType}${typeExpression}${beforeValue}${replaceCredentialLiteral(literal, marker)}`,
    },
    { transform: (text) => redactUnparsedCredentialCalls(text, marker) },
    { transform: (text) => redactCredentialAssignments(text, marker) },
    {
      pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+={0,}/giu,
      replace: (match) => `${match.split(/\s+/, 1)[0]} ${marker}`,
    },
    {
      pattern:
        /\b((?:my|our)\s+(?:password|passphrase|api[ _-]?key|access[ _-]?token)\s+is\s+)(["']?)([^\s"'<>]{1,512})\2/giu,
      replace: (_match, prefix, quote) => `${prefix}${quote}${marker}${quote}`,
    },
    {
      pattern: /\bBasic\s+([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])/giu,
      shouldRedact: (_match, credential) => isBasicAuthorizationCredential(credential),
      replace: (match) => `${match.split(/\s+/, 1)[0]} ${marker}`,
    },
    {
      pattern: /((?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#\s]+@/g,
      replace: (_match, prefix) => `${prefix}${marker}@`,
    },
    ...PROVIDER_TOKEN_PATTERNS.map((pattern) => ({ pattern: new RegExp(pattern, "g"), replace: () => marker })),
    {
      pattern: /\b[A-Za-z0-9_.-]{16,}\b/g,
      shouldRedact: (match) =>
        /[-_]/.test(match) &&
        /secret|token|api[-_]?key/i.test(match) &&
        !isCredentialReferenceExpression(match) &&
        !/^[A-Z_][A-Z0-9_]*$/.test(match),
      replace: () => marker,
    },
    ...(options.redactEnvAssignmentsAsWhole ? [] : [envAssignmentPattern]),
    {
      pattern: /\bkeychain:[^\s"']+\b/g,
      replace: () => marker,
    },
    {
      pattern:
        /\b(?=[A-Za-z0-9+/]{36,}={0,2}(?![A-Za-z0-9+/=]))(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{36,}={0,2}(?![A-Za-z0-9+/=])/g,
      replace: () => marker,
    },
  ];

  if (options.redactEmailAddresses) {
    patterns.push({
      pattern: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      replace: () => marker,
    });
  }

  return patterns;
}
