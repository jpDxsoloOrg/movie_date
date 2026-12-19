import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { disconnectPlex } from "@movie-date/functions/handlers/disconnectPlex";
import { me } from "@movie-date/functions/handlers/me";
import { plexSignInStatus } from "@movie-date/functions/handlers/plexSignInStatus";
import { startPlexSignIn } from "@movie-date/functions/handlers/startPlexSignIn";
import { ForbiddenError, RateLimitedError, UpstreamError } from "@movie-date/functions/lib/errors";
import { NO_SERVER_ACCESS_MESSAGE, SERVER_UNREACHABLE_MESSAGE } from "@movie-date/functions/lib/plexSignIn";
import { decryptPlexToken } from "@movie-date/functions/lib/plexToken";
import { handler } from "@movie-date/functions/resolver";
import type { AppSyncResolverEvent } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDynamo } from "../support/fakeDynamo";
import { FakePlexTv, fakeKms, type FakeResource } from "../support/plexTvFake";
import { user } from "../support/roomFixture";

const ANA = user("ana");
const BEN = user("ben");

const OWNER_SERVER = "owner-machine-id";
/** Distinctive, so a leak anywhere is easy to find. */
const ACCOUNT_TOKEN = "ACCOUNT-TOKEN-zq81x";
const SERVER_TOKEN = "SERVER-TOKEN-k77pw";
const OTHER_TOKEN = "OTHER-ACCOUNT-TOKEN-m3v0";

const DIRECT_URI = "https://1-2-3-4.abc.plex.direct:32400";
const RELAY_URI = "https://5-6-7-8.abc.plex.direct:8443";
const LOCAL_URI = "https://192-168-1-2.abc.plex.direct:32400";

const ssm = mockClient(SSMClient);
const kms = fakeKms();
let dynamo: FakeDynamo;
let plexTv: FakePlexTv;

function ownerServer(overrides: Partial<FakeResource> = {}): FakeResource {
  return {
    clientIdentifier: OWNER_SERVER,
    name: "Owner's Plex",
    accessToken: SERVER_TOKEN,
    connections: [
      { uri: LOCAL_URI, local: true },
      { uri: "http://1-2-3-4.abc.plex.direct:32400" },
      { uri: RELAY_URI, relay: true },
      { uri: DIRECT_URI },
    ],
    ...overrides,
  };
}

/** Starts a sign-in as `caller` and approves it on plex.tv with `token`. */
async function approvedSignIn(caller = ANA, token = ACCOUNT_TOKEN): Promise<void> {
  await startPlexSignIn({}, caller);
  plexTv.approve(plexTv.lastPinId, token);
}

function rowsOf(name: string) {
  return {
    pin: dynamo.row(`USER#sub-${name}`, "PLEX_PIN"),
    account: dynamo.row(`USER#sub-${name}`, "PLEX_ACCOUNT"),
    profile: dynamo.row(`USER#sub-${name}`, "PROFILE"),
  };
}

beforeEach(() => {
  dynamo = new FakeDynamo();
  plexTv = new FakePlexTv();
  plexTv.install();
  plexTv.addAccount(ACCOUNT_TOKEN, { uuid: "uuid-ana", username: "ana_watches", resources: [ownerServer()] });
  plexTv.serverAnswersAt(DIRECT_URI, OWNER_SERVER);
  plexTv.serverAnswersAt(RELAY_URI, OWNER_SERVER);
  ssm.reset();
  ssm.on(GetParameterCommand, { Name: "/test/plex-server-id" }).resolves({ Parameter: { Value: OWNER_SERVER } });
  vi.stubEnv("PLEX_SERVER_ID_PARAM", "/test/plex-server-id");
  vi.stubEnv("PLEX_TOKEN_KEY_ID", "arn:aws:kms:us-east-1:123456789012:key/plex-tokens");
  vi.stubEnv("PLEX_CLIENT_ID", "movie-date-test");
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test-key");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-secret");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  dynamo.restore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => {
  ssm.restore();
  kms.restore();
});

describe("startPlexSignIn", () => {
  it("asks plex.tv for a strong PIN as this app and returns where to approve it", async () => {
    const { authUrl } = await startPlexSignIn({}, ANA);

    const [request] = plexTv.requests;
    expect(request?.method).toBe("POST");
    expect(request?.url.href).toBe("https://plex.tv/api/v2/pins?strong=true");
    expect(request?.headers.get("X-Plex-Client-Identifier")).toBe("movie-date-test");
    expect(request?.headers.get("X-Plex-Product")).toBe("Movie Date");

    const url = new URL(authUrl);
    expect(`${url.origin}${url.pathname}`).toBe("https://app.plex.tv/auth");
    const params = new URLSearchParams(url.hash.replace(/^#\?/, ""));
    expect(params.get("clientID")).toBe("movie-date-test");
    expect(params.get("code")).toBe(plexTv.pinCode(plexTv.lastPinId));
    expect(params.get("context[device][product]")).toBe("Movie Date");
  });

  it("keeps the PIN under the caller's own partition, for as long as plex.tv does", async () => {
    const before = Math.floor(Date.now() / 1000);
    await startPlexSignIn({}, ANA);
    const { pin } = rowsOf("ana");
    expect(pin?.pinId).toBe(plexTv.lastPinId);
    expect(pin?.expiresAt).toBeGreaterThanOrEqual(before + 1800);
    expect(pin?.expiresAt).toBeLessThanOrEqual(before + 1802);
  });

  it("lets only the newest PIN finish", async () => {
    await startPlexSignIn({}, ANA);
    const first = plexTv.lastPinId;
    await startPlexSignIn({}, ANA);
    plexTv.approve(first, ACCOUNT_TOKEN);
    expect(await plexSignInStatus({}, ANA)).toBe("PENDING");
    expect(rowsOf("ana").account).toBeUndefined();
  });

  it("says plex.tv is down rather than failing obscurely", async () => {
    plexTv.outage = 503;
    await expect(startPlexSignIn({}, ANA)).rejects.toBeInstanceOf(UpstreamError);
    expect(rowsOf("ana").pin).toBeUndefined();
  });

  it("stops after 20 starts in an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T10:00:00Z") });
    for (let start = 0; start < 20; start += 1) await startPlexSignIn({}, ANA);
    await expect(startPlexSignIn({}, ANA)).rejects.toBeInstanceOf(RateLimitedError);
  });
});

describe("plexSignInStatus: the happy path", () => {
  it("goes from PIN to token to a stored PLEX_ACCOUNT row", async () => {
    await startPlexSignIn({}, ANA);
    expect(await plexSignInStatus({}, ANA)).toBe("PENDING");
    expect(rowsOf("ana").account).toBeUndefined();

    plexTv.approve(plexTv.lastPinId, ACCOUNT_TOKEN);
    expect(await plexSignInStatus({}, ANA)).toBe("SIGNED_IN");

    const { account, pin, profile } = rowsOf("ana");
    expect(pin).toBeUndefined();
    expect(account).toMatchObject({
      pk: "USER#sub-ana",
      sk: "PLEX_ACCOUNT",
      plexUuid: "uuid-ana",
      plexUsername: "ana_watches",
      serverId: OWNER_SERVER,
      serverUri: DIRECT_URI,
      serverTokenCiphertext: expect.any(String),
      connectedAt: expect.any(String),
    });
    expect(profile?.plexUsername).toBe("ana_watches");
    expect(await decryptPlexToken(ANA.userId, String(account?.serverTokenCiphertext))).toBe(SERVER_TOKEN);
  });

  it("puts only the server's token on the row, encrypted, never the account's", async () => {
    await approvedSignIn();
    await plexSignInStatus({}, ANA);
    const stored = JSON.stringify(dynamo.findByPkPrefix("USER#sub-ana"));
    expect(stored).not.toContain(SERVER_TOKEN);
    expect(stored).not.toContain(ACCOUNT_TOKEN);
  });

  it("binds the ciphertext to its owner", async () => {
    await approvedSignIn();
    await plexSignInStatus({}, ANA);
    const ciphertext = String(rowsOf("ana").account?.serverTokenCiphertext);
    await expect(decryptPlexToken(BEN.userId, ciphertext)).rejects.toThrow();
  });

  it("shows the profile only plexSignedIn and the username", async () => {
    await approvedSignIn();
    await plexSignInStatus({}, ANA);
    const profile = await me({}, ANA);
    expect(profile).toMatchObject({ plexSignedIn: true, plexUsername: "ana_watches", plexLinked: false });
    expect(Object.keys(profile).sort()).toEqual(
      ["avatarUrl", "displayName", "email", "id", "plexLinked", "plexSignedIn", "plexUsername", "restaurantMode"].sort(),
    );
  });

  it("answers SIGNED_IN afterwards without asking plex.tv again", async () => {
    await approvedSignIn();
    await plexSignInStatus({}, ANA);
    const asked = plexTv.requests.length;
    expect(await plexSignInStatus({}, ANA)).toBe("SIGNED_IN");
    expect(plexTv.requests).toHaveLength(asked);
  });

  it("never sends a token to an address before it has answered as the owner's server", async () => {
    await approvedSignIn();
    await plexSignInStatus({}, ANA);
    const probes = plexTv.requests.filter((request) => request.url.pathname === "/identity");
    expect(probes.map((request) => request.url.origin)).toEqual([DIRECT_URI]);
    expect(probes.every((request) => !request.headers.has("X-Plex-Token"))).toBe(true);
  });

  it("falls back to the relay when the direct address can't be reached, skipping local and plain http", async () => {
    plexTv.serverAnswersAt(DIRECT_URI, "someone-else");
    await approvedSignIn();
    expect(await plexSignInStatus({}, ANA)).toBe("SIGNED_IN");
    expect(rowsOf("ana").account?.serverUri).toBe(RELAY_URI);
    const probed = plexTv.requests.filter((request) => request.url.pathname === "/identity").map((r) => r.url.origin);
    expect(probed).not.toContain(LOCAL_URI);
    expect(probed.every((origin) => origin.startsWith("https://"))).toBe(true);
  });

  it("survives two polls that both see the approval", async () => {
    await approvedSignIn();
    const states = await Promise.all([plexSignInStatus({}, ANA), plexSignInStatus({}, ANA)]);
    expect(states).toEqual(["SIGNED_IN", "SIGNED_IN"]);
    expect(rowsOf("ana").account?.plexUsername).toBe("ana_watches");
  });
});

describe("plexSignInStatus: refusals store nothing", () => {
  it("refuses an account without access to the owner's server", async () => {
    plexTv.addAccount(OTHER_TOKEN, {
      uuid: "uuid-stranger",
      username: "stranger",
      resources: [ownerServer({ clientIdentifier: "their-own-server", accessToken: "their-token" })],
    });
    await approvedSignIn(ANA, OTHER_TOKEN);

    const failure = await plexSignInStatus({}, ANA).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ForbiddenError);
    expect((failure as Error).message).toBe(NO_SERVER_ACCESS_MESSAGE);

    const { account, pin, profile } = rowsOf("ana");
    expect(account).toBeUndefined();
    expect(pin).toBeUndefined();
    expect(profile?.plexUsername).toBeUndefined();
    expect((await me({}, ANA)).plexSignedIn).toBe(false);
    expect(await plexSignInStatus({}, ANA)).toBe("NONE");
  });

  it("refuses a listing of the owner's server that carries no token for it", async () => {
    plexTv.addAccount(OTHER_TOKEN, {
      uuid: "uuid-pending",
      username: "pending_invite",
      resources: [ownerServer({ accessToken: null })],
    });
    await approvedSignIn(ANA, OTHER_TOKEN);
    await expect(plexSignInStatus({}, ANA)).rejects.toThrow(NO_SERVER_ACCESS_MESSAGE);
    expect(rowsOf("ana").account).toBeUndefined();
  });

  it("refuses when no address of the owner's server can be reached", async () => {
    plexTv.serverAnswersAt(DIRECT_URI, "someone-else");
    plexTv.serverAnswersAt(RELAY_URI, "someone-else");
    await approvedSignIn();
    const failure = await plexSignInStatus({}, ANA).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UpstreamError);
    expect((failure as Error).message).toBe(SERVER_UNREACHABLE_MESSAGE);
    expect(rowsOf("ana").account).toBeUndefined();
    expect(rowsOf("ana").profile?.plexUsername).toBeUndefined();
  });

  it("stores nothing when plex.tv fails partway", async () => {
    await approvedSignIn();
    plexTv.outage = 500;
    await expect(plexSignInStatus({}, ANA)).rejects.toBeInstanceOf(UpstreamError);
    expect(rowsOf("ana").account).toBeUndefined();
  });

  it("ends a sign-in plex.tv has forgotten", async () => {
    await startPlexSignIn({}, ANA);
    plexTv.forget(plexTv.lastPinId);
    expect(await plexSignInStatus({}, ANA)).toBe("NONE");
    expect(rowsOf("ana").pin).toBeUndefined();
  });

  it("ends a sign-in past its time without asking plex.tv", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T10:00:00Z") });
    await approvedSignIn();
    vi.setSystemTime(new Date("2026-03-01T10:31:00Z"));
    const asked = plexTv.requests.length;
    expect(await plexSignInStatus({}, ANA)).toBe("NONE");
    expect(plexTv.requests).toHaveLength(asked);
    expect(rowsOf("ana").account).toBeUndefined();
  });

  it("won't let one person finish another's sign-in", async () => {
    await approvedSignIn(ANA);
    expect(await plexSignInStatus({}, BEN)).toBe("NONE");
    expect(rowsOf("ben").account).toBeUndefined();
    expect(rowsOf("ana").account).toBeUndefined();
  });
});

describe("disconnectPlex", () => {
  it("deletes the PLEX_ACCOUNT row and signs the profile out", async () => {
    await approvedSignIn();
    await plexSignInStatus({}, ANA);
    expect(rowsOf("ana").account).toBeDefined();

    const profile = await disconnectPlex({}, ANA);
    expect(profile).toMatchObject({ plexSignedIn: false, plexUsername: null });
    expect(rowsOf("ana").account).toBeUndefined();
    expect(rowsOf("ana").profile?.plexUsername).toBeUndefined();
    expect((await me({}, ANA)).plexSignedIn).toBe(false);
    expect(await plexSignInStatus({}, ANA)).toBe("NONE");
  });

  it("voids a sign-in still under way", async () => {
    await startPlexSignIn({}, ANA);
    await disconnectPlex({}, ANA);
    plexTv.approve(plexTv.lastPinId, ACCOUNT_TOKEN);
    expect(await plexSignInStatus({}, ANA)).toBe("NONE");
    expect(rowsOf("ana").account).toBeUndefined();
  });

  it("leaves the Plex Request link alone", async () => {
    await me({}, ANA);
    const { profile } = rowsOf("ana");
    dynamo.seed({ ...profile!, plexUserId: "plex-request-ana", plexEmail: ANA.email });
    await approvedSignIn();
    await plexSignInStatus({}, ANA);

    const after = await disconnectPlex({}, ANA);
    expect(after.plexLinked).toBe(true);
    expect(rowsOf("ana").profile?.plexUserId).toBe("plex-request-ana");
  });

  it("is a quiet no-op when not signed in", async () => {
    expect(await disconnectPlex({}, ANA)).toMatchObject({ plexSignedIn: false, plexUsername: null });
  });
});

describe("the Plex token never leaves the backend", () => {
  function call(fieldName: string, caller = ANA): Promise<unknown> {
    const event = {
      info: { fieldName, parentTypeName: fieldName === "plexSignInStatus" ? "Query" : "Mutation" },
      identity: { sub: caller.userId, claims: { email: caller.email } },
      arguments: {},
    };
    return handler(event as unknown as AppSyncResolverEvent<unknown>).catch((error: unknown) => ({
      error: { name: (error as Error).name, message: (error as Error).message },
    }));
  }

  function logged(): string {
    const spies = [console.error, console.warn, console.info, console.log];
    return JSON.stringify(spies.flatMap((spy) => vi.mocked(spy).mock.calls), (_key, value: unknown) =>
      value instanceof Error ? { ...value, name: value.name, message: value.message, stack: value.stack } : value,
    );
  }

  it("isn't in any response or log line, through success, refusal and failure", async () => {
    const responses: unknown[] = [];

    responses.push(await call("startPlexSignIn"));
    responses.push(await call("plexSignInStatus"));
    plexTv.approve(plexTv.lastPinId, ACCOUNT_TOKEN);
    responses.push(await call("plexSignInStatus"));
    responses.push(await call("me"));
    responses.push(await call("disconnectPlex"));

    // Refused: no access to the owner's server.
    plexTv.addAccount(OTHER_TOKEN, {
      uuid: "uuid-stranger",
      username: "stranger",
      resources: [ownerServer({ clientIdentifier: "their-own-server" })],
    });
    responses.push(await call("startPlexSignIn"));
    plexTv.approve(plexTv.lastPinId, OTHER_TOKEN);
    responses.push(await call("plexSignInStatus"));

    // Unreachable server.
    responses.push(await call("startPlexSignIn"));
    plexTv.approve(plexTv.lastPinId, ACCOUNT_TOKEN);
    plexTv.serverAnswersAt(DIRECT_URI, "someone-else");
    plexTv.serverAnswersAt(RELAY_URI, "someone-else");
    responses.push(await call("plexSignInStatus"));

    // plex.tv fails, and then KMS does.
    plexTv.serverAnswersAt(DIRECT_URI, OWNER_SERVER);
    responses.push(await call("startPlexSignIn"));
    plexTv.approve(plexTv.lastPinId, ACCOUNT_TOKEN);
    plexTv.outage = 500;
    responses.push(await call("plexSignInStatus"));
    plexTv.outage = null;
    kms.failNextEncrypt();
    responses.push(await call("plexSignInStatus"));

    const answered = JSON.stringify(responses);
    expect(answered).toContain("SIGNED_IN");
    expect(answered).toContain(NO_SERVER_ACCESS_MESSAGE);
    expect(answered).toContain(SERVER_UNREACHABLE_MESSAGE);
    expect(vi.mocked(console.error)).toHaveBeenCalled();

    for (const token of [ACCOUNT_TOKEN, SERVER_TOKEN, OTHER_TOKEN, "their-token"]) {
      expect(answered).not.toContain(token);
      expect(logged()).not.toContain(token);
    }
  });
});
