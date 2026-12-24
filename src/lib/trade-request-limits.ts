/**
 * Shared numeric limits of trade requests (choice / open proposals).
 * These mirror the DB CHECK constraints and RPC bounds in
 * db/planetscale/migrations/20261222120000_trade_requests.sql.
 *
 * Kept in a DB-free module so client/API validation and the service layer
 * share one source without pulling in the DB client.
 */
export const TRADE_REQUEST_MAX_CHOICES = 5;
/** Different cards one listing may ask for (the acceptor gives one of them, 20261224030000). */
export const TRADE_REQUEST_MAX_WANTED = 5;
export const TRADE_REQUEST_MAX_OPEN = 10;
export const TRADE_REQUEST_MAX_ACTIVE_PROPOSALS = 10;
export const TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST = 20;
/** Copies of ONE candidate card a choice request may offer (1..200). */
export const TRADE_REQUEST_MAX_CHOICE_QUANTITY = 200;
