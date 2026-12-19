import type { FieldArguments, PlexSignInState } from "@movie-date/core";
import { deleteItem, getItem, isTransactionCancelled, tableName, transactWrite } from "../lib/db.js";
import { ForbiddenError, UpstreamError } from "../lib/errors.js";
import type { ResolverContext } from "../lib/identity.js";
import * as keys from "../lib/keys.js";
import {
  NO_SERVER_ACCESS_MESSAGE,
  SERVER_UNREACHABLE_MESSAGE,
  type PlexAccountItem,
  type PlexPinItem,
} from "../lib/plexSignIn.js";
import { encryptPlexToken } from "../lib/plexToken.js";
import { getResources, getUser, pinToken, reachableUri, type PlexResource } from "../lib/plexTv.js";
import { getPlexServerId } from "../lib/secrets.js";
import { getOrCreateProfile, type ProfileItem } from "../lib/rooms.js";

function settled(profile: ProfileItem): PlexSignInState {
  return profile.plexUsername ? "SIGNED_IN" : "NONE";
}

function ownerServer(resources: PlexResource[], serverId: string): (PlexResource & { accessToken: string }) | null {
  const server = resources.find(
    (resource) =>
      resource.clientIdentifier === serverId &&
      resource.provides.split(",").includes("server") &&
      resource.accessToken,
  );
  return server?.accessToken ? { ...server, accessToken: server.accessToken } : null;
}

/**
 * Checks the approved account against the owner's server and stores what it may
 * use there. A refusal stores nothing and ends the sign-in, so the next poll says NONE.
 */
async function finish(userId: string, token: string): Promise<void> {
  const pinKey = keys.plexPin(userId);
  const [serverId, user, resources] = await Promise.all([getPlexServerId(), getUser(token), getResources(token)]);

  const server = ownerServer(resources, serverId);
  if (!server) {
    await deleteItem(pinKey);
    throw new ForbiddenError(NO_SERVER_ACCESS_MESSAGE);
  }
  const serverUri = await reachableUri(server);
  if (!serverUri) {
    await deleteItem(pinKey);
    throw new UpstreamError(SERVER_UNREACHABLE_MESSAGE);
  }

  const account: PlexAccountItem = {
    ...keys.plexAccount(userId),
    plexUuid: user.uuid,
    plexUsername: user.username,
    serverId,
    serverUri,
    serverTokenCiphertext: await encryptPlexToken(userId, server.accessToken),
    connectedAt: new Date().toISOString(),
  };
  await transactWrite([
    { Put: { TableName: tableName(), Item: account } },
    {
      Update: {
        TableName: tableName(),
        Key: keys.profile(userId),
        UpdateExpression: "SET plexUsername = :username",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":username": user.username },
      },
    },
    { Delete: { TableName: tableName(), Key: pinKey } },
  ]);
}

export async function plexSignInStatus(
  _args: FieldArguments["plexSignInStatus"],
  context: ResolverContext,
): Promise<PlexSignInState> {
  const { userId } = context;
  const profile = await getOrCreateProfile(context);
  const pending = await getItem<PlexPinItem>(keys.plexPin(userId), { consistent: true });
  if (!pending || pending.expiresAt <= Math.floor(Date.now() / 1000)) return settled(profile);

  const token = await pinToken(pending.pinId);
  if (token === null) {
    await deleteItem(keys.plexPin(userId));
    return settled(profile);
  }
  if (token === "") return "PENDING";

  try {
    await finish(userId, token);
  } catch (error) {
    // Two polls that both saw the approval: the other one has stored it.
    if (!isTransactionCancelled(error)) throw error;
    const current = await getItem<ProfileItem>(keys.profile(userId), { consistent: true });
    if (!current?.plexUsername) throw error;
  }
  return "SIGNED_IN";
}
