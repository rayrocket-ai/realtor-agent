/** Typed BrokerBay failures so callers can react precisely (alert, stop, or fall back). */

/** The saved login no longer works (BrokerBay sent us to a sign-in page or answered 401/403). */
export class BrokerBaySessionExpired extends Error {
  constructor(message = "BrokerBay sign-in expired. Run `npm run brokerbay:login` on the Mac and sign in again.") {
    super(message);
    this.name = "BrokerBaySessionExpired";
  }
}

/** The account can sign in but BrokerBay blocks booking until the board or listing agent verifies it. */
export class BrokerBayNotVerified extends Error {
  constructor(
    message = "BrokerBay says this account is not verified for booking yet. The board or the listing agent has to verify it (BrokerBay support: 1-877-699-6787, support@brokerbay.com).",
  ) {
    super(message);
    this.name = "BrokerBayNotVerified";
  }
}

/**
 * This operation has not been mapped to BrokerBay's own API yet. Run the
 * Phase 0 discovery recording (`npm run brokerbay:record`) so it can be built
 * on the real endpoints instead of guessed.
 */
export class BrokerBayNotDiscovered extends Error {
  constructor(operation: string) {
    super(`BrokerBay operation "${operation}" is not mapped yet (needs the discovery recording).`);
    this.name = "BrokerBayNotDiscovered";
  }
}
