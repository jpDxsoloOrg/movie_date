import type { AppMode } from "../mode/appMode";
import { filtersPath, MOVIES_STATE, PLACES_HOME, SHOWS_HOME, type ModeRouteState } from "../mode/modeRoutes";
import type { IconName } from "./Icon";

export interface NavItem {
  to: string;
  label: string;
  /** What the tablet rail shows, where the full label wouldn't fit. */
  railLabel?: string;
  icon: IconName;
  /** Router state the link carries. */
  state?: ModeRouteState;
  /** The live tour's anchor on this item. */
  tour?: string;
}

export const NAV_HOME: NavItem = { to: "/", label: "Home", icon: "home" };
export const NAV_GOING_STEADY: NavItem = { to: SHOWS_HOME, label: "Going Steady", railLabel: "Shows", icon: "tv" };
export const NAV_RESTAURANTS: NavItem = { to: PLACES_HOME, label: "Love at First Bite", railLabel: "Eat", icon: "restaurant" };
export const NAV_SEARCH: NavItem = { to: "/filters", label: "Search", icon: "search", tour: "nav-search" };
export const NAV_HISTORY: NavItem = { to: "/history", label: "History", icon: "history" };
export const NAV_MEMBERS: NavItem = { to: "/members", label: "Room Members", railLabel: "Members", icon: "movie" };
export const NAV_PROFILE: NavItem = { to: "/profile", label: "Profile", icon: "person" };
export const NAV_TUTORIAL: NavItem = { to: "/tour", label: "Tutorial", icon: "info" };
export const NAV_SETTINGS: NavItem = { to: "/settings", label: "Settings", icon: "settings" };

/** The other modes have their own entries, so from there this one is the way back to Movies. */
export function navHome(mode: AppMode): NavItem {
  return mode === "MOVIE" ? NAV_HOME : { ...NAV_HOME, label: "Movies", state: MOVIES_STATE };
}

/** Home, then an entry for each other mode. Restaurants only for an account that has them. */
export function modeNavItems(mode: AppMode, restaurantMode: boolean): NavItem[] {
  return restaurantMode ? [navHome(mode), NAV_GOING_STEADY, NAV_RESTAURANTS] : [navHome(mode), NAV_GOING_STEADY];
}

export function navSearch(mode: AppMode): NavItem {
  return { ...NAV_SEARCH, to: filtersPath(mode) };
}

export const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? "dev";
export const TMDB_ATTRIBUTION = "This product uses the TMDB API but is not endorsed or certified by TMDB";
