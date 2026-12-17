import type { DeckPage, DeckSource } from "@movie-date/core";
import { deck } from "@movie-date/functions/handlers/deck";
import { disconnectPlex } from "@movie-date/functions/handlers/disconnectPlex";
import { leaveRoom } from "@movie-date/functions/handlers/leaveRoom";
import { myRoom } from "@movie-date/functions/handlers/myRoom";
import { startNewRound } from "@movie-date/functions/handlers/startNewRound";
import { updateDeckSource } from "@movie-date/functions/handlers/updateDeckSource";
import { updateFilters } from "@movie-date/functions/handlers/updateFilters";
import {
  PLEX_OWNER_SIGN_IN_STOPPED,
  PLEX_SERVER_UNREACHABLE,
  PLEX_SOURCE_NEEDS_SIGN_IN,
} from "@movie-date/functions/lib/plexDeck";
import { encryptPlexToken } from "@movie-date/functions/lib/plexToken";
import { discoverMovies, hydrateMovies } from "@movie-date/functions/lib/tmdb";
import { hydrateShows } from "@movie-date/functions/lib/tmdbTv";
import { handler } from "@movie-date/functions/resolver";
import type { AppSyncResolverEvent } from "aws-lambda";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDynamo } from "../support/fakeDynamo";
import { FAKE_PLEX_TOKEN, FAKE_PLEX_URL, fakePlexServer, movie, show, type FakePlexServer } from "../support/plexServerFake";
import { fakeKms } from "../support/plexTvFake";
import { movieNamed, roomOf, showNamed, user } from "../support/roomFixture";

const publishRoomEvent = vi.hoisted(() => vi.fn());
const revokeRoomSubscriptions = vi.hoisted(() => vi.fn());

vi.mock("@movie-date/functions/src/lib/events.ts", () => ({ publishRoomEvent, revokeRoomSubscriptions }));
vi.mock("@movie-date/functions/lib/tmdb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@movie-date/functions/lib/tmdb")>()),
  hydrateMovies: vi.fn(),
  discoverMovies: vi.fn(),
}));
vi.mock("@movie-date/functions/lib/tmdbTv", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@movie-date/functions/lib/tmdbTv")>()),
  hydrateShows: vi.fn(),
}));

const ANA = user("ana");
const BEN = user("ben");
const TV = { mediaType: "TV" as const };

/** Ana's unwatched movies are 101, 102, 104 and 105; she has seen 103. */
const MOVIES = [
  movie("One", 101),
  movie("Two", 102),
  movie("Three", 103, true),
  movie("Four", 104),
  movie("Five", 105),
  movie("No TMDB id", null),
];
/** Shows 201 and 203 have unseen episodes; 202 is finished. */
const SHOWS = [show("Alpha", 201, 10, 3), show("Beta", 202, 8, 8), show("Gamma", 203, 5, 0)];
const COLLECTION_ID = "501";
const COLLECTION = [movie("One", 101), movie("Three", 103, true), movie("Five", 105)];
/** What the room's filters would deal, so a test can tell the two sources apart. */
const FILTER_DECK = [9001, 9002];

const kms = fakeKms();
let dynamo: FakeDynamo;
let plex: FakePlexServer;
let roomId: string;

const FILTERS_SOURCE: DeckSource = { kind: "FILTERS", ownerId: null, collectionId: null, onlyUnwatched: false };

async function givenSignedIn(name: string): Promise<void> {
  const sub = `sub-${name}`;
  dynamo.seed({
    pk: `USER#${sub}`,
    sk: "PLEX_ACCOUNT",
    plexUuid: `uuid-${name}`,
    plexUsername: `${name}_watches`,
    serverId: "owner-machine-id",
    serverUri: FAKE_PLEX_URL,
    serverTokenCiphertext: await encryptPlexToken(sub, FAKE_PLEX_TOKEN),
    connectedAt: "2026-12-01T00:00:00.000Z",
  });
  const profile = dynamo.row(`USER#${sub}`, "PROFILE");
  if (profile) dynamo.seed({ ...profile, plexUsername: `${name}_watches` });
}

function meta() {
  const row = dynamo.row(`ROOM#${roomId}`, "META");
  if (!row) throw new Error("No room");
  return row;
}

function givenSwiped(name: string, ids: number[], direction = "PASS", round = 1): void {
  for (const id of ids) {
    dynamo.seed({ pk: `ROOM#${roomId}`, sk: `SWIPE#${round}#sub-${name}#movie:${id}`, direction });
  }
}

function dealt(page: DeckPage): number[] {
  return page.cards.map((card) => card.movie.id);
}

function roomUpdates() {
  return publishRoomEvent.mock.calls.map(([event]) => event).filter((event) => event.type === "ROOM_UPDATED");
}

beforeEach(async () => {
  dynamo = new FakeDynamo();
  plex = fakePlexServer();
  plex.addSection("1", "movie", MOVIES);
  plex.addSection("2", "show", SHOWS);
  plex.addCollection(COLLECTION_ID, "1", "Favourites", COLLECTION);
  vi.stubEnv("PLEX_TOKEN_KEY_ID", "arn:aws:kms:us-east-1:123456789012:key/plex-tokens");
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test-key");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret");
  publishRoomEvent.mockReset();
  publishRoomEvent.mockResolvedValue(undefined);
  revokeRoomSubscriptions.mockReset();
  revokeRoomSubscriptions.mockResolvedValue(undefined);
  vi.mocked(hydrateMovies).mockImplementation(async (ids) =>
    ids.map((id) => ({ ...movieNamed(id), posterUrl: `https://img/${id}.jpg` })),
  );
  vi.mocked(hydrateShows).mockImplementation(async (ids) => ids.map((id) => showNamed(id)));
  vi.mocked(discoverMovies).mockResolvedValue({
    totalPages: 1,
    totalResults: FILTER_DECK.length,
    results: FILTER_DECK.map((id) => ({ id, originalLanguage: "en", hasPoster: true })),
  });
  for (const level of ["error", "warn", "info", "log"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }

  roomId = (await roomOf("ana", "ben")).id;
  await givenSignedIn("ana");
  publishRoomEvent.mockClear();
});

afterEach(() => {
  dynamo.restore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(() => {
  kms.restore();
});

describe("updateDeckSource", () => {
  it("is FILTERS in both modes until someone chooses", async () => {
    const room = await myRoom({}, BEN);
    expect(room.deckSource).toEqual(FILTERS_SOURCE);
    expect(room.tvDeckSource).toEqual(FILTERS_SOURCE);
  });

  it("lets a member signed in with Plex choose their unwatched, and makes them its owner", async () => {
    const room = await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    expect(room.deckSource).toEqual({ kind: "PLEX_UNWATCHED", ownerId: "sub-ana", collectionId: null, onlyUnwatched: false });
    expect(room.tvDeckSource).toEqual(FILTERS_SOURCE);
    expect(meta()).toMatchObject({ deckSource: { kind: "PLEX_UNWATCHED" }, deckSourceOwner: "sub-ana" });
    expect((await myRoom({}, BEN)).deckSource.ownerId).toBe("sub-ana");
  });

  it("starts a new deck for everyone in that mode, as a filter change does", async () => {
    await updateDeckSource({ source: { kind: "PLEX_COLLECTION", collectionId: COLLECTION_ID }, ...TV }, ANA);
    expect(roomUpdates()).toEqual([{ roomId, type: "ROOM_UPDATED", mediaType: "TV", actorId: "sub-ana" }]);
  });

  it("keeps a collection's id and its only-unwatched setting", async () => {
    const room = await updateDeckSource(
      { source: { kind: "PLEX_COLLECTION", collectionId: COLLECTION_ID, onlyUnwatched: true } },
      ANA,
    );
    expect(room.deckSource).toEqual({
      kind: "PLEX_COLLECTION",
      ownerId: "sub-ana",
      collectionId: COLLECTION_ID,
      onlyUnwatched: true,
    });
  });

  it("refuses a Plex source to a member who isn't signed in with Plex", async () => {
    await expect(updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, BEN)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: PLEX_SOURCE_NEEDS_SIGN_IN,
    });
    expect(meta().deckSource).toBeUndefined();
    expect(meta().deckSourceOwner).toBeUndefined();
    expect(roomUpdates()).toEqual([]);
  });

  it("refuses a collection without a usable id", async () => {
    for (const collectionId of [undefined, "", "../sections", "12a"]) {
      await expect(
        updateDeckSource({ source: { kind: "PLEX_COLLECTION", collectionId } }, ANA),
      ).rejects.toMatchObject({ code: "VALIDATION" });
    }
    expect(meta().deckSource).toBeUndefined();
  });

  it("lets any member go back to Filters, which forgets the owner", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    const room = await updateDeckSource({ source: { kind: "FILTERS" } }, BEN);
    expect(room.deckSource).toEqual(FILTERS_SOURCE);
    expect(meta().deckSourceOwner).toBeUndefined();
  });
});

describe("dealing from Plex", () => {
  it("deals the owner's unwatched movies to every member, read with the owner's token", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    const page = await deck({ page: 1 }, BEN);
    expect(dealt(page).sort()).toEqual([101, 102, 104, 105]);
    expect(page.nextPage).toBeNull();
    expect(page.cards[0]).toMatchObject({ mediaType: "MOVIE", show: null });
    expect(plex.requests.length).toBeGreaterThan(0);
    expect(plex.requests.every((request) => request.headers.get("X-Plex-Token") === FAKE_PLEX_TOKEN)).toBe(true);
  });

  it("doesn't put the room's filters on top", async () => {
    await updateFilters({ filters: { genreIds: [99], cast: [], services: ["netflix"] } }, BEN);
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    expect(dealt(await deck({ page: 1 }, BEN)).sort()).toEqual([101, 102, 104, 105]);
    expect(discoverMovies).not.toHaveBeenCalled();
  });

  it("leaves out the caller's own swipes, and only theirs", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    givenSwiped("ben", [101, 104]);
    expect(dealt(await deck({ page: 1 }, BEN)).sort()).toEqual([102, 105]);
    expect(dealt(await deck({ page: 1 }, ANA)).sort()).toEqual([101, 102, 104, 105]);
  });

  it("deals everyone the same order, whatever anyone liked", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    const before = dealt(await deck({ page: 1 }, BEN));
    expect(dealt(await deck({ page: 1 }, ANA))).toEqual(before);

    givenSwiped("ana", [105, 102], "LIKE");
    dynamo.seed({ pk: `ROOM#${roomId}`, sk: "TALLY#1#movie:105", movieId: 105, likes: 1 });
    expect(dealt(await deck({ page: 1 }, BEN))).toEqual(before);
  });

  it("keeps the order for the round and deals a fresh one after Back to Start", async () => {
    const many = Array.from({ length: 12 }, (_, index) => movie(`Film ${index}`, 300 + index));
    plex.addSection("3", "movie", many);
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    const first = dealt(await deck({ page: 1 }, BEN));
    expect(dealt(await deck({ page: 1 }, BEN))).toEqual(first);

    await startNewRound({ expectedRound: 1 }, ANA);
    const next = dealt(await deck({ page: 1 }, BEN));
    expect([...next].sort()).toEqual([...first].sort());
    expect(next).not.toEqual(first);
  });

  it("pages a large library twenty at a time", async () => {
    const many = Array.from({ length: 30 }, (_, index) => movie(`Film ${index}`, 300 + index));
    plex.addSection("3", "movie", many);
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    const first = await deck({ page: 1 }, BEN);
    expect(first.cards).toHaveLength(20);
    expect(first.nextPage).toBe(2);
    const second = await deck({ page: 2 }, BEN);
    expect(second.nextPage).toBeNull();
    expect(new Set([...dealt(first), ...dealt(second)]).size).toBe(34);
  });

  it("deals Going Steady from shows with unseen episodes", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" }, ...TV }, ANA);
    const page = await deck({ page: 1, ...TV }, BEN);
    expect(dealt(page).sort()).toEqual([201, 203]);
    expect(page.cards[0]).toMatchObject({ mediaType: "TV", show: { id: expect.any(Number) } });
    // The movie deck is still dealt from its filters.
    expect(dealt(await deck({ page: 1 }, BEN))).toEqual(FILTER_DECK);
  });

  it("deals a whole collection, or only what the owner hasn't watched", async () => {
    await updateDeckSource({ source: { kind: "PLEX_COLLECTION", collectionId: COLLECTION_ID } }, ANA);
    expect(dealt(await deck({ page: 1 }, BEN)).sort()).toEqual([101, 103, 105]);

    await updateDeckSource(
      { source: { kind: "PLEX_COLLECTION", collectionId: COLLECTION_ID, onlyUnwatched: true } },
      ANA,
    );
    expect(dealt(await deck({ page: 1 }, BEN)).sort()).toEqual([101, 105]);
  });
});

describe("Plex failures", () => {
  it("tells a member the server can't be reached, rather than dealing nothing", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    plex.breakIt();
    await expect(deck({ page: 1 }, BEN)).rejects.toMatchObject({ code: "UPSTREAM", message: PLEX_SERVER_UNREACHABLE });
    await expect(deck({ page: 1 }, ANA)).rejects.toMatchObject({ code: "UPSTREAM" });
  });

  it("says whose sign-in stopped working when the server rejects the owner's token", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    plex.answerWith(401);
    await expect(deck({ page: 1 }, BEN)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: PLEX_OWNER_SIGN_IN_STOPPED,
    });
    await expect(deck({ page: 1 }, ANA)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // An error isn't a reason to change the room's deck.
    expect(meta().deckSourceOwner).toBe("sub-ana");
  });
});

describe("falling back to FILTERS", () => {
  it("happens when the owner leaves the room, and the room is told", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" }, ...TV }, ANA);
    publishRoomEvent.mockClear();

    await leaveRoom({}, ANA);

    const room = await myRoom({}, BEN);
    expect(room.deckSource).toEqual(FILTERS_SOURCE);
    expect(room.tvDeckSource).toEqual(FILTERS_SOURCE);
    expect(roomUpdates()).toEqual([
      { roomId, type: "ROOM_UPDATED", mediaType: "MOVIE", actorId: "sub-ana" },
      { roomId, type: "ROOM_UPDATED", mediaType: "TV", actorId: "sub-ana" },
    ]);
    expect(dealt(await deck({ page: 1 }, BEN))).toEqual(FILTER_DECK);
  });

  it("leaves a source alone when someone else leaves", async () => {
    await updateDeckSource({ source: { kind: "PLEX_UNWATCHED" } }, ANA);
    publishRoomEvent.mockClear();
    await leaveRoom({}, BEN);
    expect(meta().deckSourceOwner).toBe("sub-ana");
    expect(roomUpdates()).toEqual([]);
  });

  it("happens when the owner disconnects Plex", async () => {
    await updateDeckSource({ source: { kind: "PLEX_COLLECTION", collectionId: COLLECTION_ID }, ...TV }, ANA);
    publishRoomEvent.mockClear();

    await disconnectPlex({}, ANA);

    expect((await myRoom({}, BEN)).tvDeckSource).toEqual(FILTERS_SOURCE);
    expect(roomUpdates()).toEqual([{ roomId, type: "ROOM_UPDATED", mediaType: "TV", actorId: "sub-ana" }]);
  });

  it("happens at the deal if the owner is already gone, instead of reading anyone else's Plex", async () => {
    await givenSignedIn("ben");
    // As if the owner's departure had slipped past its own fallback.
    dynamo.seed({ ...meta(), deckSource: { kind: "PLEX_UNWATCHED" }, deckSourceOwner: "sub-cat" });

    expect(dealt(await deck({ page: 1 }, BEN))).toEqual(FILTER_DECK);
    expect(plex.requests).toEqual([]);
    expect(meta().deckSource).toEqual({ kind: "FILTERS" });
    expect(meta().deckSourceOwner).toBeUndefined();
    expect(roomUpdates()).toEqual([{ roomId, type: "ROOM_UPDATED", mediaType: "MOVIE", actorId: "sub-cat" }]);
  });
});

describe("the Plex token never leaves the backend", () => {
  function call(fieldName: string, parentTypeName: string, args: Record<string, unknown>, caller = BEN) {
    const event = {
      info: { fieldName, parentTypeName },
      identity: { sub: caller.userId, claims: { email: caller.email } },
      arguments: args,
    };
    return handler(event as unknown as AppSyncResolverEvent<unknown>).catch((error: unknown) => ({
      error: { name: (error as Error).name, message: (error as Error).message },
    }));
  }

  it("isn't in any response or log line, through dealing, refusal and failure", async () => {
    const ciphertext = String(dynamo.row("USER#sub-ana", "PLEX_ACCOUNT")?.serverTokenCiphertext);
    const responses: unknown[] = [];

    responses.push(await call("updateDeckSource", "Mutation", { source: { kind: "PLEX_UNWATCHED" } }, ANA));
    responses.push(await call("updateDeckSource", "Mutation", { source: { kind: "PLEX_UNWATCHED" } }, BEN));
    responses.push(await call("myRoom", "Query", {}));
    responses.push(await call("deck", "Query", { page: 1 }));
    responses.push(await call("deck", "Query", { page: 1 }, ANA));
    // Sources not dealt yet, so the Plex cache can't answer for the server.
    responses.push(await call("updateDeckSource", "Mutation", { source: { kind: "PLEX_UNWATCHED" }, mediaType: "TV" }, ANA));
    plex.answerWith(401);
    responses.push(await call("deck", "Query", { page: 1, mediaType: "TV" }));
    plex.breakIt();
    const collection = { kind: "PLEX_COLLECTION", collectionId: COLLECTION_ID };
    responses.push(await call("updateDeckSource", "Mutation", { source: collection }, ANA));
    responses.push(await call("deck", "Query", { page: 1 }));

    const answered = JSON.stringify(responses);
    expect(answered).toContain("Movie 101");
    expect(answered).toContain(PLEX_SOURCE_NEEDS_SIGN_IN);
    expect(answered).toContain(PLEX_OWNER_SIGN_IN_STOPPED);
    expect(answered).toContain(PLEX_SERVER_UNREACHABLE);

    const logged = JSON.stringify(
      [console.error, console.warn, console.info, console.log].flatMap((spy) => vi.mocked(spy).mock.calls),
      (_key, value: unknown) => (value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value),
    );
    for (const secret of [FAKE_PLEX_TOKEN, ciphertext]) {
      expect(answered).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
  });
});
