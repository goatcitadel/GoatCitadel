import { ConflictError, NotFoundError, PolicyViolationError, ValidationError } from "@goatcitadel/contracts";

const SAFE_CODES = new Set([
  "23503",
  "23505",
  "23514",
  "40001",
  "40P01",
  "55P03",
  "57P01",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_CONSTRAINT",
]);

export function triggerFailureDiagnostic(error: unknown) {
  const errorClass =
    error instanceof ConflictError
      ? "conflict"
      : error instanceof NotFoundError
        ? "not_found"
        : error instanceof PolicyViolationError
          ? "policy"
          : error instanceof ValidationError
            ? "validation"
            : error instanceof TypeError
              ? "type"
              : error instanceof Error
                ? "unexpected_error"
                : "unknown_failure";
  const code = error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
  return { errorClass, ...(typeof code === "string" && SAFE_CODES.has(code) && { errorCode: code }) };
}
