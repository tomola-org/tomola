export class SigningError extends Error {
  constructor(readonly code: string, readonly status = 403, readonly village?: string) { super(code); }
}
