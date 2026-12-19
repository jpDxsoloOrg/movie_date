import type { MediaRef, MediaType } from "@movie-date/core";
import { cached } from "./cache.js";
import { AppError, ForbiddenError, UpstreamError, ValidationError } from "./errors.js";
import { asNumber, asRecord, asRecords, asText, type JsonRecord } from "./tmdb.js";

/**
 * A plain client for the owner's Plex server, called with one person's token so
 * Plex answers from their own watch state. Looking the token up is the caller's job.
 */

const REQUEST_TIMEOUT_MS = 10_000;
export const PAGE_SIZE = 200;
/** A server that never ends a listing mustn't hold the Lambda forever. */
export const MAX_PAGES = 100;
/** Their own Plex data, never shown to anyone else, so a short TTL is enough. */
export const PLEX_CACHE_TTL_SECONDS = 5 * 60;
const CACHE_KIND = "PLEX";

const MOVIE = 1;
const SHOW = 2;
const TMDB_GUID = /^tmdb:\/\/(\d+)$/;
const RATING_KEY = /^\d+$/;

export interface PlexServer {
  /** Where the server answers, such as `https://plex.example.com:32400`. */
  baseUrl: string;
  /** Sent only as a header, never in a URL, a log line or an error. */
  token: string;
}

export interface PlexLibrary {
  id: string;
  title: string;
  mediaType: MediaType;
}

export interface PlexCollection {
  id: string;
  title: string;
  libraryId: string;
}

export interface PlexTitles {
  titles: MediaRef[];
  /** Items Plex returned with no TMDB id, which a deck can't show. */
  dropped: number;
}

export type PlexSource = "movies" | "shows" | `collection:${string}`;

export class PlexServerUnavailableError extends UpstreamError {
  constructor() {
    super("Your Plex server can't be reached right now. Please try again.");
  }
}

/** Retrying won't help: the person has to sign in to Plex again. */
export class PlexTokenRejectedError extends ForbiddenError {
  constructor() {
    super("Your Plex server didn't accept your Plex sign-in. Please sign in to Plex again.");
  }
}

function endpoint(server: PlexServer, path: string, query: Record<string, string>): URL {
  const url = new URL(`${server.baseUrl.replace(/\/+$/, "")}${path}`);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("Not a web address");
  url.search = new URLSearchParams(query).toString();
  return url;
}

/**
 * One page of a listing. Errors are rebuilt rather than passed on, and only the
 * path is logged: the base URL is the owner's and the token is the person's.
 */
async function getContainer(
  server: PlexServer,
  path: string,
  query: Record<string, string>,
  start: number,
): Promise<JsonRecord> {
  try {
    const response = await fetch(endpoint(server, path, query), {
      headers: {
        Accept: "application/json",
        "X-Plex-Token": server.token,
        "X-Plex-Container-Start": String(start),
        "X-Plex-Container-Size": String(PAGE_SIZE),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      console.warn(`Plex server ${path} responded ${response.status}`);
      throw new PlexTokenRejectedError();
    }
    if (!response.ok) {
      console.error(`Plex server ${path} responded ${response.status}`);
      throw new PlexServerUnavailableError();
    }
    const container = asRecord(asRecord(await response.json()).MediaContainer);
    // Reading a strange answer as "nothing here" would show an empty deck instead of an error.
    if (Object.keys(container).length === 0) throw new Error("No MediaContainer");
    return container;
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error(`Plex server ${path} request failed`, error instanceof Error ? error.name : "unknown");
    throw new PlexServerUnavailableError();
  }
}

/** Every entry of a listing, a page at a time. */
async function getAll(
  server: PlexServer,
  path: string,
  query: Record<string, string>,
  field: "Metadata" | "Directory",
): Promise<JsonRecord[]> {
  const entries: JsonRecord[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const container = await getContainer(server, path, query, entries.length);
    const found = asRecords(container[field]);
    entries.push(...found);
    const total = asNumber(container.totalSize);
    if (found.length < PAGE_SIZE || (total !== null && entries.length >= total)) return entries;
  }
  console.warn(`Plex server ${path} still had more after ${MAX_PAGES} pages`);
  return entries;
}

function tmdbIdOf(item: JsonRecord): number | null {
  for (const guid of asRecords(item.Guid)) {
    const match = TMDB_GUID.exec(asText(guid.id) ?? "");
    const id = match ? Number(match[1]) : 0;
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

function mediaTypeOf(item: JsonRecord): MediaType | null {
  if (item.type === "movie") return "MOVIE";
  if (item.type === "show") return "TV";
  return null;
}

/** Items without a TMDB id are counted and dropped; the same title twice is kept once. */
function toTitles(items: JsonRecord[]): PlexTitles {
  const seen = new Set<string>();
  const titles: MediaRef[] = [];
  let dropped = 0;
  for (const item of items) {
    const mediaType = mediaTypeOf(item);
    const id = tmdbIdOf(item);
    if (!mediaType || id === null) {
      dropped += 1;
      continue;
    }
    const key = `${mediaType}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    titles.push({ mediaType, id });
  }
  return { titles, dropped };
}

function sectionPath(id: string): string {
  return `/library/sections/${encodeURIComponent(id)}`;
}

/** Movie and show libraries only; music and photos have nothing to swipe on. */
export async function libraries(server: PlexServer): Promise<PlexLibrary[]> {
  const sections = await getAll(server, "/library/sections", {}, "Directory");
  return sections.flatMap((section) => {
    const id = asText(section.key);
    const mediaType = mediaTypeOf(section);
    return id && mediaType ? [{ id, title: asText(section.title) ?? "", mediaType }] : [];
  });
}

async function sectionItems(
  server: PlexServer,
  mediaType: MediaType,
  query: Record<string, string>,
): Promise<JsonRecord[]> {
  const sections = (await libraries(server)).filter((library) => library.mediaType === mediaType);
  const lists = await Promise.all(
    sections.map((section) =>
      getAll(server, `${sectionPath(section.id)}/all`, { ...query, includeGuids: "1" }, "Metadata"),
    ),
  );
  return lists.flat();
}

/** Plex filters by the token's own watch state. */
export async function unwatchedMovies(server: PlexServer): Promise<PlexTitles> {
  return toTitles(await sectionItems(server, "MOVIE", { type: String(MOVIE), unwatched: "1" }));
}

/** A show stays while at least one of its episodes is unseen. */
export async function unwatchedShows(server: PlexServer): Promise<PlexTitles> {
  const shows = await sectionItems(server, "TV", { type: String(SHOW) });
  return toTitles(
    shows.filter((show) => {
      const episodes = asNumber(show.leafCount) ?? 0;
      return (asNumber(show.viewedLeafCount) ?? 0) < episodes;
    }),
  );
}

export async function collections(server: PlexServer): Promise<PlexCollection[]> {
  const lists = await Promise.all(
    (await libraries(server)).map(async (library) => {
      const found = await getAll(server, `${sectionPath(library.id)}/collections`, {}, "Metadata");
      return found.flatMap((collection) => {
        const id = asText(collection.ratingKey);
        return id ? [{ id, title: asText(collection.title) ?? "", libraryId: library.id }] : [];
      });
    }),
  );
  return lists.flat();
}

export async function collectionTitles(server: PlexServer, collectionId: string): Promise<PlexTitles> {
  if (!RATING_KEY.test(collectionId)) throw new ValidationError("Invalid Plex collection.");
  const items = await getAll(
    server,
    `/library/collections/${collectionId}/children`,
    { includeGuids: "1" },
    "Metadata",
  );
  return toTitles(items);
}

function load(server: PlexServer, source: PlexSource): Promise<PlexTitles> {
  if (source === "movies") return unwatchedMovies(server);
  if (source === "shows") return unwatchedShows(server);
  return collectionTitles(server, source.slice("collection:".length));
}

/**
 * A person's titles from one source, cached for a few minutes under their sub.
 * Failures are never cached, so an unreachable server is retried next time.
 */
export async function plexTitles(sub: string, source: PlexSource, server: PlexServer): Promise<PlexTitles> {
  if (source.startsWith("collection:") && !RATING_KEY.test(source.slice("collection:".length))) {
    throw new ValidationError("Invalid Plex collection.");
  }
  return cached(CACHE_KIND, `${sub}#${source}`, PLEX_CACHE_TTL_SECONDS, () => load(server, source));
}
