import { resolveMediaType, type FieldArguments, type Room } from "@movie-date/core";
import { publishRoomEvent } from "../lib/events.js";
import type { ResolverContext } from "../lib/identity.js";
import { checkedDeckSource, setFiltersSource, setPlexSource } from "../lib/plexDeck.js";
import { getOrCreateProfile, loadRoom } from "../lib/rooms.js";

/** Like updateFilters, a new source starts a new deck for everyone in the mode. */
export async function updateDeckSource(
  args: FieldArguments["updateDeckSource"],
  context: ResolverContext,
): Promise<Room> {
  const mediaType = resolveMediaType(args.mediaType);
  const source = checkedDeckSource(args.source);
  const { roomId } = await getOrCreateProfile(context);
  if (source.kind === "FILTERS") {
    await setFiltersSource(roomId, mediaType);
  } else {
    await setPlexSource(roomId, context.userId, mediaType, source);
  }
  await publishRoomEvent({
    roomId,
    type: "ROOM_UPDATED",
    mediaType,
    actorId: context.userId,
  });
  return loadRoom(roomId, context.userId);
}
