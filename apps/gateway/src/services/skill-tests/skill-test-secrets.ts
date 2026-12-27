import { redactSecretText } from "@goatcitadel/contracts";

const NAMES_A_SECRET = /key|token|secret|passw|passphrase|credential|auth/iu;
const NAMES_A_PLACE = /(?:_|^)(?:file|path|dir|sock|url|host)$/iu;
/** Long, without a break, and with digits among the letters: nobody writes this by chance. */
const LOOKS_GENERATED = /^(?=.*\d)(?=.*[a-z])[\w.~+=-]{20,}$/iu;

/** The settings of this process that hold a secret. Most only say where a folder is, or what this computer is called. */
export function secretSettings(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name, value = ""]) => (NAMES_A_SECRET.test(name) && !NAMES_A_PLACE.test(name)) || LOOKS_GENERATED.test(value),
    ),
  );
}

/**
 * The shared rule takes any word after "bearer" for a key, and "bearer token" is also what the thing is called. The word
 * has to end there: "auth" can also be how a key begins.
 */
const BEARER_BY_NAME =
  /\bbearer(?=\s+(?:of|tokens?|auth(?:entication|ori[sz]ation)?|schemes?|headers?|credentials?)(?:-based)?(?![\w~+/=-]|\.\w))/giu;

/** Whether a test's text seems to hold a key or password, or holds one that GoatCitadel uses. Naming one is fine. */
export function holdsSecret(text: string): boolean {
  return redactSecretText(text.replace(BEARER_BY_NAME, ""), { env: secretSettings() }).redactionCount > 0;
}
