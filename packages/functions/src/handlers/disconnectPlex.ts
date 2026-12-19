import type { FieldArguments, Profile } from "@movie-date/core";
import { tableName, transactWrite } from "../lib/db.js";
import type { ResolverContext } from "../lib/identity.js";
import * as keys from "../lib/keys.js";
import { releaseDeckSources } from "../lib/plexDeck.js";
import { getOrCreateProfile, toProfile } from "../lib/rooms.js";

/** Leaves the Plex Request link (plexUserId) alone: the two are separate. */
export async function disconnectPlex(
  _args: FieldArguments["disconnectPlex"],
  context: ResolverContext,
): Promise<Profile> {
  const { userId } = context;
  const profile = await getOrCreateProfile(context);
  // The PIN too, so a sign-in approved after this press can't bring the account back.
  await transactWrite([
    { Delete: { TableName: tableName(), Key: keys.plexAccount(userId) } },
    { Delete: { TableName: tableName(), Key: keys.plexPin(userId) } },
    {
      Update: {
        TableName: tableName(),
        Key: keys.profile(userId),
        UpdateExpression: "REMOVE plexUsername",
        ConditionExpression: "attribute_exists(pk)",
      },
    },
  ]);
  // A deck read from this Plex can't be dealt any more.
  await releaseDeckSources(profile.roomId, userId);
  return toProfile({ ...profile, plexUsername: undefined }, userId);
}
