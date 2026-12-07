import { useContext } from "react";
import { RoomContext } from "../context/RoomProvider";

/**
 * Whether this account has restaurant mode switched on. It's a server-side flag on the
 * profile, off by default, so the mode can be built in production without anyone else
 * seeing it. Off outside RoomProvider, where no profile has loaded yet.
 */
export function useRestaurantMode(): boolean {
  return useContext(RoomContext)?.me.restaurantMode === true;
}
