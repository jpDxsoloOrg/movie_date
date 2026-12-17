import { createHash } from "node:crypto";
import type { DeckSourceInput, MediaRef, MediaType } from "@movie-date/core";
import { cancellationCodes, getItem, isTransactionCancelled, tableName, transactWrite } from "./db.js";
import { AppError, ConflictError, ForbiddenError, UpstreamError, ValidationError } from "./errors.js";
import { publishRoomEvent } from "./events.js";
import * as keys from "./keys.js";
import { MEDIA_TYPES } from "./mediaMode.js";
import { plexTitles, PlexTokenRejectedError, type PlexServer, type PlexSource } from "./plexServer.js";
import type { PlexAccountItem } from "./plexSignIn.js";
import { decryptPlexToken } from "./plexToken.js";
import {
  backoff,
  deckSourceAttributes,
  failedCondition,
  FILTERS_SOURCE,
  MAX_TRANSACTION_ATTEMPTS,
  updateRoomMeta,
  type MemberItem,
  type StoredDeckSource,
} from "./rooms.js";

/** Plex rating keys are numbers; anything else can't name a collection. */
const COLLECTION_ID = /^\d{1,20}$/;

export const PLEX_SOURCE_NEEDS_SIGN_IN =
  "Sign in with Plex in Profile to deal from Plex.";

export const PLEX_OWNER_SIGN_IN_STOPPED =
  "The Plex sign-in behind this deck stopped working. Whoever chose it needs to sign in to Plex again, or switch the deck back to Filters.";

export const PLEX_SERVER_UNREACHABLE =
  "The Plex server can't be reached right now, so there's no deck to deal. Please try again.";

export const PLEX_DECK_UNAVAILABLE = "The Plex deck can't be read right now. Please try again.";

export function checkedDeckSource(input: DeckSourceInput): StoredDeckSource {
  switch (input.kind) {
    case "FILTERS":
      return FILTERS_SOURCE;
    case "PLEX_UNWATCHED":
      return { kind: "PLEX_UNWATCHED" };
    case "PLEX_COLLECTION": {
      const collectionId = input.collectionId?.trim() ?? "";
      if (!COLLECTION_ID.test(collectionId)) throw new ValidationError("Choose a Plex collection.");
      return { kind: "PLEX_COLLECTION", collectionId, onlyUnwatched: input.onlyUnwatched === true };
    }
    default:
      throw new ValidationError("Unknown deck source.");
  }
}

export async function setFiltersSource(roomId: string, mediaType: MediaType): Promise<void> {
  const { source, owner } = deckSourceAttributes(mediaType);
  await updateRoomMeta(roomId, {
    updateExpression: "SET #source = :source REMOVE #owner",
    names: { "#source": source, "#owner": owner },
    values: { ":source": FILTERS_SOURCE },
    conditionExpression: "attribute_exists(pk)",
  });
}

/**
 * The caller becomes the source's owner. Their Plex sign-in and membership are
 * checked in the same transaction as the write, so a source can't be set by
 * someone disconnecting or leaving at that moment.
 */
export async function setPlexSource(
  roomId: string,
  ownerId: string,
  mediaType: MediaType,
  plexSource: StoredDeckSource,
): Promise<void> {
  const { source, owner } = deckSourceAttributes(mediaType);
  for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
    try {
      await transactWrite([
        {
          ConditionCheck: {
            TableName: tableName(),
            Key: keys.plexAccount(ownerId),
            ConditionExpression: "attribute_exists(pk)",
          },
        },
        {
          ConditionCheck: {
            TableName: tableName(),
            Key: keys.member(roomId, ownerId),
            ConditionExpression: "attribute_exists(pk)",
          },
        },
        {
          Update: {
            TableName: tableName(),
            Key: keys.roomMeta(roomId),
            UpdateExpression: "SET #source = :source, #owner = :owner",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeNames: { "#source": source, "#owner": owner },
            ExpressionAttributeValues: { ":source": plexSource, ":owner": ownerId },
          },
        },
      ]);
      return;
    } catch (error) {
      if (!isTransactionCancelled(error)) throw error;
      const [signedIn, member, meta] = cancellationCodes(error);
      if (failedCondition(signedIn)) throw new ForbiddenError(PLEX_SOURCE_NEEDS_SIGN_IN);
      if (failedCondition(member) || failedCondition(meta)) throw new ConflictError();
      await backoff(attempt);
    }
  }
  throw new ConflictError();
}

/**
 * Puts every Plex source `ownerId` owns in this room back to FILTERS and tells the
 * room, once per mode that changed. Best effort: it follows a change that has
 * already committed, and the deck checks the owner again before dealing anyway.
 */
export async function releaseDeckSources(roomId: string, ownerId: string): Promise<void> {
  for (const mediaType of MEDIA_TYPES) {
    const { source, owner } = deckSourceAttributes(mediaType);
    try {
      await updateRoomMeta(roomId, {
        updateExpression: "SET #source = :filters REMOVE #owner",
        names: { "#source": source, "#owner": owner },
        values: { ":filters": FILTERS_SOURCE, ":owner": ownerId },
        conditionExpression: "#owner = :owner",
      });
    } catch (error) {
      if (!(error instanceof Error && error.name === "ConditionalCheckFailedException")) {
        console.error("Deck source fallback failed", error instanceof Error ? error.name : "unknown");
      }
      continue;
    }
    await publishRoomEvent({ roomId, type: "ROOM_UPDATED", mediaType, actorId: ownerId });
  }
}

/**
 * The same for everyone in the room and round, and fresh after Back to Start. Each
 * title is placed by its own hash, so a title leaving the owner's Plex doesn't move
 * the others, and nobody's likes play any part.
 */
export function stableOrder(ids: readonly number[], seed: string): number[] {
  const rank = (id: number) => createHash("sha256").update(`${seed}#${id}`).digest("hex");
  return ids
    .map((id) => ({ id, rank: rank(id) }))
    .sort((first, second) => (first.rank < second.rank ? -1 : first.rank > second.rank ? 1 : 0))
    .map(({ id }) => id);
}

export interface PlexDeckRequest {
  roomId: string;
  callerId: string;
  ownerId: string;
  source: StoredDeckSource;
  mediaType: MediaType;
  round: number;
}

async function ownerServer(ownerId: string, account: PlexAccountItem): Promise<PlexServer> {
  return {
    baseUrl: account.serverUri,
    token: await decryptPlexToken(ownerId, account.serverTokenCiphertext),
  };
}

function inMode(titles: readonly MediaRef[], mediaType: MediaType): MediaRef[] {
  return titles.filter((title) => title.mediaType === mediaType);
}

async function sourceTitles(request: PlexDeckRequest, server: PlexServer): Promise<number[]> {
  const { ownerId, source, mediaType } = request;
  const unwatchedSource: PlexSource = mediaType === "TV" ? "shows" : "movies";
  const unwatched = async () => inMode((await plexTitles(ownerId, unwatchedSource, server)).titles, mediaType);

  if (source.kind !== "PLEX_COLLECTION") return (await unwatched()).map((title) => title.id);

  const collection = inMode(
    (await plexTitles(ownerId, `collection:${source.collectionId ?? ""}`, server)).titles,
    mediaType,
  );
  if (!source.onlyUnwatched) return collection.map((title) => title.id);
  const unseen = new Set((await unwatched()).map((title) => title.id));
  return collection.filter((title) => unseen.has(title.id)).map((title) => title.id);
}

/**
 * Says which deck is in trouble, since the caller may not be the one whose Plex
 * it reads. Anything else Plex-shaped is already a safe AppError.
 */
function forCaller(error: unknown, request: PlexDeckRequest): unknown {
  if (request.callerId === request.ownerId) return error;
  if (error instanceof PlexTokenRejectedError) return new ForbiddenError(PLEX_OWNER_SIGN_IN_STOPPED);
  if (error instanceof UpstreamError) return new UpstreamError(PLEX_SERVER_UNREACHABLE);
  return error;
}

/**
 * The deck's TMDB ids, in deal order, read with the owner's own sign-in, never the
 * caller's. Null when the owner has left the room or disconnected Plex: the source
 * has then been put back to FILTERS and the caller should deal from the filters.
 */
export async function plexDeckIds(request: PlexDeckRequest): Promise<number[] | null> {
  const { roomId, ownerId, mediaType, round } = request;
  const [member, account] = await Promise.all([
    getItem<MemberItem>(keys.member(roomId, ownerId), { consistent: true }),
    getItem<PlexAccountItem>(keys.plexAccount(ownerId), { consistent: true }),
  ]);
  if (!member || !account) {
    await releaseDeckSources(roomId, ownerId);
    return null;
  }

  let ids: number[];
  try {
    ids = await sourceTitles(request, await ownerServer(ownerId, account));
  } catch (error) {
    if (error instanceof AppError) throw forCaller(error, request);
    // KMS or anything unexpected: never an empty deck, and never the raw error.
    console.error("Plex deck failed", error instanceof Error ? error.name : "unknown");
    throw new UpstreamError(PLEX_DECK_UNAVAILABLE);
  }
  return stableOrder(ids, `${roomId}#${mediaType}#${round}`);
}
