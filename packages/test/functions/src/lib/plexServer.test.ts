import { ForbiddenError, UpstreamError, ValidationError } from "@movie-date/functions/lib/errors";
import {
  collections,
  collectionTitles,
  libraries,
  PAGE_SIZE,
  PLEX_CACHE_TTL_SECONDS,
  plexTitles,
  PlexServerUnavailableError,
  PlexTokenRejectedError,
  unwatchedMovies,
  unwatchedShows,
} from "@movie-date/functions/lib/plexServer";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResponse, stubFetch } from "../fetchStub.js";
import { FakeDynamo } from "../support/fakeDynamo.js";
import {
  FAKE_PLEX_TOKEN,
  fakePlexServer,
  movie,
  show,
  type FakePlexServer,
} from "../support/plexServerFake.js";

const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = NOW_MS / 1000;

const table = new FakeDynamo();
let plex: FakePlexServer;
let logs: unknown[][];

beforeEach(() => {
  plex = fakePlexServer();
  logs = [];
  vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
  for (const level of ["error", "warn", "log", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(() => {
  table.restore();
});

function loggedText(): string {
  const text = (arg: unknown) => (arg instanceof Error ? `${arg.name} ${arg.message}` : String(arg));
  return logs.map((args) => args.map(text).join(" ")).join("\n");
}

describe("talking to the server", () => {
  it("sends the token as a header and asks for JSON", async () => {
    plex.addSection("1", "movie");
    await libraries(plex.server);
    const [request] = plex.requests;
    expect(request?.headers.get("X-Plex-Token")).toBe(FAKE_PLEX_TOKEN);
    expect(request?.headers.get("Accept")).toBe("application/json");
    const [[url]] = plex.fetch.mock.calls as unknown as [[URL]];
    expect(String(url)).not.toContain(FAKE_PLEX_TOKEN);
  });

  it("copes with a trailing slash on the base URL", async () => {
    plex.addSection("1", "movie");
    const found = await libraries({ ...plex.server, baseUrl: `${plex.server.baseUrl}/` });
    expect(found).toHaveLength(1);
    expect(plex.requests[0]?.path).toBe("/library/sections");
  });
});

describe("libraries", () => {
  it("keeps only the movie and show sections", async () => {
    plex.addSection("1", "movie", [], "Films");
    plex.addSection("2", "artist", [], "Music");
    plex.addSection("3", "show", [], "TV");
    plex.addSection("4", "photo", [], "Photos");
    expect(await libraries(plex.server)).toEqual([
      { id: "1", title: "Films", mediaType: "MOVIE" },
      { id: "3", title: "TV", mediaType: "TV" },
    ]);
  });
});

describe("unwatchedMovies", () => {
  it("asks each movie section for unwatched movies with their GUIDs", async () => {
    plex.addSection("1", "movie", [movie("The Matrix", 603), movie("Seen It", 11, true)]);
    plex.addSection("2", "show", [show("Lost", 4607, 10, 0)]);
    plex.addSection("5", "movie", [movie("Heat", 949)]);

    const found = await unwatchedMovies(plex.server);

    expect(found).toEqual({
      titles: [
        { mediaType: "MOVIE", id: 603 },
        { mediaType: "MOVIE", id: 949 },
      ],
      dropped: 0,
    });
    const listing = plex.requestsTo("/library/sections/1/all")[0];
    expect(listing?.query.get("type")).toBe("1");
    expect(listing?.query.get("unwatched")).toBe("1");
    expect(listing?.query.get("includeGuids")).toBe("1");
    expect(plex.requestsTo("/library/sections/2/all")).toHaveLength(0);
  });

  it("counts and drops movies with no TMDB id", async () => {
    plex.addSection("1", "movie", [movie("Home Video", null), movie("Heat", 949), movie("Odd", null)]);
    expect(await unwatchedMovies(plex.server)).toEqual({
      titles: [{ mediaType: "MOVIE", id: 949 }],
      dropped: 2,
    });
  });

  it("keeps a movie in two sections once", async () => {
    plex.addSection("1", "movie", [movie("Heat", 949)]);
    plex.addSection("2", "movie", [movie("Heat (4K)", 949)]);
    expect((await unwatchedMovies(plex.server)).titles).toEqual([{ mediaType: "MOVIE", id: 949 }]);
  });

  it("pages through a large library", async () => {
    const many = Array.from({ length: PAGE_SIZE * 2 + 50 }, (_, index) => movie(`M${index}`, index + 1));
    plex.addSection("1", "movie", many);

    const found = await unwatchedMovies(plex.server);

    expect(found.titles).toHaveLength(many.length);
    expect(found.titles.at(-1)).toEqual({ mediaType: "MOVIE", id: many.length });
    const pages = plex.requestsTo("/library/sections/1/all");
    expect(pages.map((request) => request.headers.get("X-Plex-Container-Start"))).toEqual([
      "0",
      String(PAGE_SIZE),
      String(PAGE_SIZE * 2),
    ]);
    expect(pages.every((request) => request.headers.get("X-Plex-Container-Size") === String(PAGE_SIZE))).toBe(true);
  });

  it("stops on an exactly full last page when the total says it's done", async () => {
    plex.addSection("1", "movie", Array.from({ length: PAGE_SIZE }, (_, index) => movie(`M${index}`, index + 1)));
    await unwatchedMovies(plex.server);
    expect(plex.requestsTo("/library/sections/1/all")).toHaveLength(1);
  });
});

describe("unwatchedShows", () => {
  it("keeps the shows with at least one unseen episode", async () => {
    plex.addSection("2", "show", [
      show("Fresh", 1, 10, 0),
      show("Halfway", 2, 10, 5),
      show("Finished", 3, 10, 10),
      show("No Id", null, 8, 1),
    ]);

    const found = await unwatchedShows(plex.server);

    expect(found).toEqual({
      titles: [
        { mediaType: "TV", id: 1 },
        { mediaType: "TV", id: 2 },
      ],
      dropped: 1,
    });
    const listing = plex.requestsTo("/library/sections/2/all")[0];
    expect(listing?.query.get("type")).toBe("2");
    expect(listing?.query.get("unwatched")).toBeNull();
    expect(listing?.query.get("includeGuids")).toBe("1");
  });
});

describe("collections", () => {
  it("lists the collections of every movie and show library", async () => {
    plex.addSection("1", "movie");
    plex.addSection("2", "show");
    plex.addSection("3", "artist");
    plex.addCollection("77", "1", "Heists", []);
    plex.addCollection("88", "2", "Space", []);

    expect(await collections(plex.server)).toEqual([
      { id: "77", title: "Heists", libraryId: "1" },
      { id: "88", title: "Space", libraryId: "2" },
    ]);
    expect(plex.requestsTo("/library/sections/3/collections")).toHaveLength(0);
  });

  it("returns a collection's movies and shows, dropping what has no TMDB id", async () => {
    plex.addSection("1", "movie");
    plex.addCollection("77", "1", "Mixed", [
      movie("Heat", 949),
      show("Lost", 4607, 10, 10),
      movie("Bootleg", null),
      { type: "episode", title: "Pilot", guids: ["tmdb://5"] },
    ]);

    expect(await collectionTitles(plex.server, "77")).toEqual({
      titles: [
        { mediaType: "MOVIE", id: 949 },
        { mediaType: "TV", id: 4607 },
      ],
      dropped: 2,
    });
    expect(plex.requestsTo("/library/collections/77/children")[0]?.query.get("includeGuids")).toBe("1");
  });

  it("refuses a collection id that isn't a Plex rating key", async () => {
    await expect(collectionTitles(plex.server, "../sections")).rejects.toBeInstanceOf(ValidationError);
    expect(plex.requests).toHaveLength(0);
  });
});

describe("errors", () => {
  it("says the server can't be reached, never an empty list", async () => {
    plex.addSection("1", "movie", [movie("Heat", 949)]);
    plex.breakIt();
    const failure = unwatchedMovies(plex.server);
    await expect(failure).rejects.toBeInstanceOf(PlexServerUnavailableError);
    await expect(failure).rejects.toBeInstanceOf(UpstreamError);
    await expect(failure).rejects.toThrow("Your Plex server can't be reached right now.");
  });

  it("says the server can't be reached when it answers with an error", async () => {
    plex.answerWith(500);
    await expect(libraries(plex.server)).rejects.toBeInstanceOf(PlexServerUnavailableError);
  });

  it("treats an answer with no MediaContainer as a failure", async () => {
    stubFetch(() => jsonResponse({}));
    await expect(unwatchedMovies(plex.server)).rejects.toBeInstanceOf(PlexServerUnavailableError);
  });

  it("treats a base URL that isn't a web address as unreachable", async () => {
    await expect(libraries({ ...plex.server, baseUrl: "ftp://plex.test" })).rejects.toBeInstanceOf(
      PlexServerUnavailableError,
    );
    await expect(libraries({ ...plex.server, baseUrl: "not a url" })).rejects.toBeInstanceOf(
      PlexServerUnavailableError,
    );
  });

  it("says the token was rejected", async () => {
    plex.addSection("1", "movie");
    const failure = libraries({ ...plex.server, token: "stale-token" });
    await expect(failure).rejects.toBeInstanceOf(PlexTokenRejectedError);
    await expect(failure).rejects.toBeInstanceOf(ForbiddenError);
    await expect(failure).rejects.toThrow("Please sign in to Plex again.");
  });

  it("treats 403 as a rejected token too", async () => {
    plex.answerWith(403);
    await expect(libraries(plex.server)).rejects.toBeInstanceOf(PlexTokenRejectedError);
  });

  it("never puts the token in a log line or an error message", async () => {
    const messages: string[] = [];
    plex.breakIt();
    await libraries(plex.server).catch((error: Error) => messages.push(error.message));
    plex.heal();
    plex.answerWith(401);
    await libraries(plex.server).catch((error: Error) => messages.push(error.message));
    plex.answerWith(500);
    await libraries(plex.server).catch((error: Error) => messages.push(error.message));

    expect(messages).toHaveLength(3);
    expect(logs.length).toBeGreaterThan(0);
    expect(messages.join("\n")).not.toContain(FAKE_PLEX_TOKEN);
    expect(loggedText()).not.toContain(FAKE_PLEX_TOKEN);
    expect(loggedText()).not.toContain("plex.test");
  });
});

describe("plexTitles", () => {
  beforeEach(() => {
    plex.addSection("1", "movie", [movie("Heat", 949), movie("Home Video", null)]);
    plex.addSection("2", "show", [show("Lost", 4607, 10, 2)]);
    plex.addCollection("77", "1", "Heists", [movie("Heat", 949)]);
  });

  it("stores the resolved titles under the person's sub and source with a short TTL", async () => {
    const found = await plexTitles("sub-a", "movies", plex.server);

    expect(found).toEqual({ titles: [{ mediaType: "MOVIE", id: 949 }], dropped: 1 });
    expect(table.row("CACHE#PLEX#sub-a#movies", "CACHE")).toEqual({
      pk: "CACHE#PLEX#sub-a#movies",
      sk: "CACHE",
      value: found,
      expiresAt: NOW_SECONDS + PLEX_CACHE_TTL_SECONDS,
    });
    expect(PLEX_CACHE_TTL_SECONDS).toBeLessThanOrEqual(15 * 60);
  });

  it("answers from the cache while it is fresh", async () => {
    await plexTitles("sub-b", "shows", plex.server);
    const calls = plex.requests.length;

    expect(await plexTitles("sub-b", "shows", plex.server)).toEqual({
      titles: [{ mediaType: "TV", id: 4607 }],
      dropped: 0,
    });
    expect(plex.requests).toHaveLength(calls);
  });

  it("asks the server again once the TTL has passed", async () => {
    await plexTitles("sub-c", "movies", plex.server);
    const calls = plex.requests.length;
    vi.spyOn(Date, "now").mockReturnValue(NOW_MS + PLEX_CACHE_TTL_SECONDS * 1000);

    await plexTitles("sub-c", "movies", plex.server);

    expect(plex.requests.length).toBeGreaterThan(calls);
  });

  it("keeps each person and each source apart", async () => {
    await plexTitles("sub-d", "movies", plex.server);
    await plexTitles("sub-e", "movies", plex.server);
    await plexTitles("sub-d", "collection:77", plex.server);

    expect(table.findByPkPrefix("CACHE#PLEX#sub-d#").map((row) => row.pk).sort()).toEqual([
      "CACHE#PLEX#sub-d#collection:77",
      "CACHE#PLEX#sub-d#movies",
    ]);
    expect(table.row("CACHE#PLEX#sub-e#movies", "CACHE")).toBeDefined();
    expect(plex.requestsTo("/library/collections/77/children")).toHaveLength(1);
  });

  it("caches nothing when the server can't be reached, so the next try asks again", async () => {
    plex.breakIt();
    await expect(plexTitles("sub-f", "movies", plex.server)).rejects.toBeInstanceOf(PlexServerUnavailableError);
    expect(table.row("CACHE#PLEX#sub-f#movies", "CACHE")).toBeUndefined();

    plex.heal();
    expect((await plexTitles("sub-f", "movies", plex.server)).titles).toEqual([{ mediaType: "MOVIE", id: 949 }]);
  });

  it("caches nothing when the token is rejected", async () => {
    await expect(plexTitles("sub-g", "shows", { ...plex.server, token: "stale-token" })).rejects.toBeInstanceOf(
      PlexTokenRejectedError,
    );
    expect(table.row("CACHE#PLEX#sub-g#shows", "CACHE")).toBeUndefined();
  });

  it("refuses a malformed collection source before touching the cache or server", async () => {
    await expect(plexTitles("sub-h", "collection:abc", plex.server)).rejects.toBeInstanceOf(ValidationError);
    expect(plex.requests).toHaveLength(0);
    expect(table.findByPkPrefix("CACHE#PLEX#sub-h")).toHaveLength(0);
  });
});
