/**
 * The modes the app can be in. Restaurants are a mode like Going Steady, but not a
 * MediaType: about sixty places make a two-way movie-or-show check on MediaType, and a
 * third value there would quietly send restaurants down the movie path. So the mode
 * plumbing (routes, theme, copy, the switch) uses AppMode, and anything about titles
 * keeps a MediaType, from `titleMode`.
 */
import type { MediaType } from "../services/api";

export type AppMode = MediaType | "PLACE";

export const APP_MODES: readonly AppMode[] = ["MOVIE", "TV", "PLACE"];

/** The title mode a screen falls back to. Restaurants have no titles, so Movies. */
export function titleMode(mode: AppMode): MediaType {
  return mode === "TV" ? "TV" : "MOVIE";
}

export function isAppMode(value: unknown): value is AppMode {
  return APP_MODES.includes(value as AppMode);
}

/** The `data-theme` value for each mode, in themes.css and public/mode-boot.js. */
export const MODE_THEME: Record<AppMode, string> = { MOVIE: "movies", TV: "shows", PLACE: "places" };
