import type { FieldArguments, PlexSignIn } from "@movie-date/core";
import { putItem } from "../lib/db.js";
import { RateLimitedError } from "../lib/errors.js";
import type { ResolverContext } from "../lib/identity.js";
import * as keys from "../lib/keys.js";
import { consume, hourWindow } from "../lib/limits.js";
import type { PlexPinItem } from "../lib/plexSignIn.js";
import { authUrl, createPin } from "../lib/plexTv.js";
import { getOrCreateProfile } from "../lib/rooms.js";

/** Each start asks plex.tv for a PIN, so this keeps one account from hammering it through us. */
const MAX_STARTS_PER_HOUR = 20;
/** plex.tv's own life for a PIN when it doesn't say. */
const DEFAULT_PIN_SECONDS = 15 * 60;
const MAX_PIN_SECONDS = 60 * 60;

export async function startPlexSignIn(
  _args: FieldArguments["startPlexSignIn"],
  context: ResolverContext,
): Promise<PlexSignIn> {
  const { userId } = context;
  await getOrCreateProfile(context);
  if (!(await consume(keys.userLimit(userId, "plex-sign-in", hourWindow()), MAX_STARTS_PER_HOUR))) {
    throw new RateLimitedError();
  }

  const pin = await createPin();
  const lifeSeconds = Math.min(pin.expiresIn ?? DEFAULT_PIN_SECONDS, MAX_PIN_SECONDS);
  const pending: PlexPinItem = {
    ...keys.plexPin(userId),
    pinId: pin.id,
    expiresAt: Math.floor(Date.now() / 1000) + lifeSeconds,
  };
  // Overwrites any earlier PIN, so only the newest sign-in can finish.
  await putItem(pending);
  return { authUrl: authUrl(pin.code) };
}
