import type { Item } from "./db.js";

/** A sign-in waiting for the person to approve it on plex.tv. */
export interface PlexPinItem extends Item {
  pinId: number;
  expiresAt: number;
}

/**
 * Only the owner's server, never the account's plex.tv token: that one could act on
 * everything the account owns, and nothing here needs more than this one server.
 */
export interface PlexAccountItem extends Item {
  plexUuid: string;
  plexUsername: string;
  serverId: string;
  serverUri: string;
  /** KMS ciphertext, base64, of the account's access token for that server. */
  serverTokenCiphertext: string;
  connectedAt: string;
}

export const NO_SERVER_ACCESS_MESSAGE =
  "That Plex account doesn't have access to our Plex server. Ask the owner to share it with you, then sign in again.";

export const SERVER_UNREACHABLE_MESSAGE =
  "We couldn't reach the Plex server just now, so nothing was saved. Please try again later.";
