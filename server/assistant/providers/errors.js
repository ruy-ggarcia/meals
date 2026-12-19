// The failure of a call to a provider, in one shape for every provider. Its
// message is safe to log: it never holds the API key.

/**
 * @typedef {"auth" | "network" | "output_limit" | "overloaded" | "rate_limit" | "timeout" | "too_long" | "other"} ProviderErrorKind
 */

/**
 * The tokens of one answer.
 * @typedef {{ inputTokens: number, outputTokens: number }} Usage
 */

/**
 * A call to a provider failed. `kind` tells the caller what to do about it.
 * `usage` holds the tokens of an answer that the provider returned and the
 * adapter rejected, such as one that reached the output limit.
 */
export class ProviderError extends Error {
  name = "ProviderError";

  /**
   * @param {ProviderErrorKind} kind
   * @param {string} message
   * @param {{ usage?: Usage }} [options]
   */
  constructor(kind, message, { usage } = {}) {
    super(message);
    this.kind = kind;
    /** @type {Usage | undefined} */
    this.usage = usage;
  }
}
