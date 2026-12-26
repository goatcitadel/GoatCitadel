/** The keys GoatCitadel keeps in the OS key store to protect its own saved data. */
export type ProtectedKeyName = "citadel_vault" | "evidence_signing" | "saved_requests";

/**
 * Why a protected key cannot be used. `missing` and `changed` mean saved data needs a key the store
 * does not hold; `damaged` is an entry that is not a usable key; `unreadable` is a failed read, which
 * never counts as missing; `not_saved` is a new key the store did not keep.
 */
export type ProtectedKeyProblem = "missing" | "changed" | "damaged" | "unreadable" | "not_saved";

/** An installation-wide key with a problem. Vault keys belong to one Citadel and report on use instead. */
export interface ProtectedKeyIssue {
  key: Exclude<ProtectedKeyName, "citadel_vault">;
  problem: ProtectedKeyProblem;
  /** Plain text for the operator. Never holds key material or a key store value. */
  message: string;
  /** Starting over is offered only when the key is confirmed gone or replaced. */
  canStartOver: boolean;
}

export interface ProtectedKeyIssuesView {
  items: ProtectedKeyIssue[];
}
