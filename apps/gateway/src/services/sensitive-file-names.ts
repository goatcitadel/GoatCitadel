/** Files that hold passwords or keys by convention. Their content is never put into a prompt unasked. */
export const SENSITIVE_FILE_BASENAMES: ReadonlySet<string> = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
]);

/** Not for an example of such a file, which shows the names of the values and not the values. */
const SENSITIVE_NAME_PATTERNS = [
  // Environment files.
  /^\.env(?:[._-]|$)/u,
  /.\.env$/u,
  /^\.(?:envrc|dev\.vars)(?:\.|$)/u,
  // Where tools keep a sign-in.
  /^(?:_netrc|\.git-credentials|\.pgpass|\.htpasswd)$/u,
  // Terraform's values and state.
  /\.tf(?:vars|state)(?:\.json)?$/u,
  // Data that is named for what it holds. Code with such a name is read.
  /(?:^|[._-])(?:secrets?\.|credentials?[._-])(?:.+\.)?(?:json|ya?ml|toml|ini|properties|txt)$/u,
  /(?:^|[._-])(?:service[._-]?account|client_secret).*\.json$/u,
];
const EXAMPLE = /(?:^|[._-])(?:example|sample|template)(?:\.(?:env|tfvars|json|ya?ml|toml|ini|properties|txt))?$/u;
/** Private keys and key stores. One that is called an example is still a key. */
const KEY_NAME_PATTERNS = [/^id_(?:rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)/u, /\.(?:pem|key|p8|p12|pfx|ppk|jks|keystore)$/u];
/** A copy holds what the original does. */
const COPY_ENDING = /(?:\.(?:bak|backup|old|orig)|~)$/u;
const SENSITIVE_FOLDERS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"]);

/** True when a file's name or folder says that it usually holds passwords or keys, whatever is in it. */
export function isSensitiveFileName(filePath: string): boolean {
  const segments = filePath.toLowerCase().split(/[\\/]+/u);
  const basename = (segments.at(-1) ?? "").replace(COPY_ENDING, "");
  const isNamedFor = (patterns: readonly RegExp[]) => patterns.some((pattern) => pattern.test(basename));
  return (
    SENSITIVE_FILE_BASENAMES.has(basename) ||
    isNamedFor(KEY_NAME_PATTERNS) ||
    (isNamedFor(SENSITIVE_NAME_PATTERNS) && !EXAMPLE.test(basename)) ||
    segments.slice(0, -1).some((folder) => SENSITIVE_FOLDERS.has(folder))
  );
}
