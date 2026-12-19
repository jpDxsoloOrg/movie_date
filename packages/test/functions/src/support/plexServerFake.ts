import { vi } from "vitest";

export const FAKE_PLEX_URL = "https://plex.test:32400";
export const FAKE_PLEX_TOKEN = "secret-plex-token";

export interface FakePlexItem {
  type: "movie" | "show" | "episode";
  title: string;
  /** Such as `tmdb://603` or `imdb://tt0133093`. */
  guids?: string[];
  /** Movies: whether this person has seen it. */
  watched?: boolean;
  /** Shows: episodes in all, and how many this person has seen. */
  leafCount?: number;
  viewedLeafCount?: number;
}

interface FakeSection {
  key: string;
  type: "movie" | "show" | "artist" | "photo";
  title: string;
  items: FakePlexItem[];
}

interface FakeCollection {
  ratingKey: string;
  sectionKey: string;
  title: string;
  items: FakePlexItem[];
}

export interface FakePlexRequest {
  path: string;
  query: URLSearchParams;
  headers: Headers;
}

function container(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ MediaContainer: body }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Stands in for a Plex Media Server behind global fetch and records every request.
 * Like the real one it wants the token in `X-Plex-Token`, answers XML unless asked
 * for JSON, pages by the `X-Plex-Container-*` headers and sends `Guid` only with
 * `includeGuids=1`. Unstub with `vi.unstubAllGlobals()`.
 */
export function fakePlexServer() {
  const sections: FakeSection[] = [];
  const collections: FakeCollection[] = [];
  const requests: FakePlexRequest[] = [];
  let failure: "unreachable" | number | undefined;

  function toMetadata(item: FakePlexItem, index: number, query: URLSearchParams) {
    return {
      ratingKey: String(1000 + index),
      type: item.type,
      title: item.title,
      ...(item.leafCount === undefined ? {} : { leafCount: item.leafCount }),
      ...(item.viewedLeafCount === undefined ? {} : { viewedLeafCount: item.viewedLeafCount }),
      ...(query.get("includeGuids") === "1" && item.guids
        ? { Guid: item.guids.map((id) => ({ id })) }
        : {}),
    };
  }

  function page<T>(all: T[], headers: Headers): { size: number; totalSize: number; offset: number; slice: T[] } {
    const start = Number(headers.get("X-Plex-Container-Start") ?? 0);
    const size = Number(headers.get("X-Plex-Container-Size") ?? all.length);
    const slice = all.slice(start, start + size);
    return { size: slice.length, totalSize: all.length, offset: start, slice };
  }

  function route(url: URL, headers: Headers): Response {
    const query = url.searchParams;
    if (url.pathname === "/library/sections") {
      return container({
        size: sections.length,
        Directory: sections.map(({ key, type, title }) => ({ key, type, title })),
      });
    }
    const listing = /^\/library\/sections\/([^/]+)\/(all|collections)$/.exec(url.pathname);
    if (listing) {
      const section = sections.find((candidate) => candidate.key === listing[1]);
      if (!section) return new Response("Not Found", { status: 404 });
      if (listing[2] === "collections") {
        const found = collections.filter((collection) => collection.sectionKey === section.key);
        const { slice, ...counts } = page(found, headers);
        return container({
          ...counts,
          Metadata: slice.map(({ ratingKey, title }) => ({ ratingKey, title, type: "collection" })),
        });
      }
      const type = query.get("type");
      const items = section.items.filter(
        (item) =>
          (type !== "1" || item.type === "movie") &&
          (type !== "2" || item.type === "show") &&
          (query.get("unwatched") !== "1" || !item.watched),
      );
      const { slice, ...counts } = page(items, headers);
      return container({
        ...counts,
        Metadata: slice.map((item, index) => toMetadata(item, counts.offset + index, query)),
      });
    }
    const children = /^\/library\/collections\/([^/]+)\/children$/.exec(url.pathname);
    if (children) {
      const collection = collections.find((candidate) => candidate.ratingKey === children[1]);
      if (!collection) return new Response("Not Found", { status: 404 });
      const { slice, ...counts } = page(collection.items, headers);
      return container({
        ...counts,
        Metadata: slice.map((item, index) => toMetadata(item, counts.offset + index, query)),
      });
    }
    return new Response("Not Found", { status: 404 });
  }

  const stub = vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    requests.push({ path: url.pathname, query: url.searchParams, headers });
    // The message echoes the token, so a test can show it never travels further.
    if (failure === "unreachable") {
      throw new TypeError(`fetch failed for ${url.href} with ${headers.get("X-Plex-Token")}`);
    }
    if (typeof failure === "number") return new Response("Error", { status: failure });
    if (url.origin !== FAKE_PLEX_URL) throw new TypeError("fetch failed");
    if (headers.get("X-Plex-Token") !== FAKE_PLEX_TOKEN) {
      return new Response("<html><title>Unauthorized</title></html>", { status: 401 });
    }
    if (headers.get("Accept") !== "application/json") {
      return new Response('<?xml version="1.0"?><MediaContainer/>', { status: 200 });
    }
    return route(url, headers);
  });
  vi.stubGlobal("fetch", stub);

  return {
    server: { baseUrl: FAKE_PLEX_URL, token: FAKE_PLEX_TOKEN },
    requests,
    fetch: stub,
    addSection(key: string, type: FakeSection["type"], items: FakePlexItem[] = [], title = `Library ${key}`) {
      sections.push({ key, type, title, items });
    },
    addCollection(ratingKey: string, sectionKey: string, title: string, items: FakePlexItem[]) {
      collections.push({ ratingKey, sectionKey, title, items });
    },
    requestsTo(path: string) {
      return requests.filter((request) => request.path === path);
    },
    /** Every request fails before reaching the server, as it does while it is offline. */
    breakIt() {
      failure = "unreachable";
    },
    /** Every request gets this status back. */
    answerWith(status: number) {
      failure = status;
    },
    heal() {
      failure = undefined;
    },
  };
}

export type FakePlexServer = ReturnType<typeof fakePlexServer>;

export function movie(title: string, tmdbId: number | null, watched = false): FakePlexItem {
  return {
    type: "movie",
    title,
    watched,
    guids: tmdbId === null ? [`imdb://tt${title.length}`] : [`imdb://tt${tmdbId}`, `tmdb://${tmdbId}`],
  };
}

export function show(title: string, tmdbId: number | null, leafCount: number, viewedLeafCount: number): FakePlexItem {
  return {
    type: "show",
    title,
    leafCount,
    viewedLeafCount,
    guids: tmdbId === null ? [`tvdb://${title.length}`] : [`tmdb://${tmdbId}`, `tvdb://${tmdbId + 1}`],
  };
}
