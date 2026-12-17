import { DecryptCommand, EncryptCommand, KMSClient, type DecryptCommandInput, type EncryptCommandInput } from "@aws-sdk/client-kms";
import { mockClient } from "aws-sdk-client-mock";
import { jsonResponse, stubFetch } from "../fetchStub";

export interface FakeConnection {
  uri: string;
  local?: boolean;
  relay?: boolean;
}

export interface FakeResource {
  clientIdentifier: string;
  name?: string;
  provides?: string;
  accessToken: string | null;
  connections: FakeConnection[];
}

export interface FakeAccount {
  uuid: string;
  username: string;
  resources: FakeResource[];
}

export interface PlexTvRequest {
  url: URL;
  method: string;
  headers: Headers;
}

interface FakePin {
  code: string;
  authToken: string | null;
}

/**
 * plex.tv, as much of it as Sign in with Plex touches: PINs, the signed-in user,
 * their resources, and each server's unauthenticated /identity. Accounts are
 * keyed by their token, and every request is recorded.
 */
export class FakePlexTv {
  readonly requests: PlexTvRequest[] = [];
  private pins = new Map<number, FakePin>();
  private accounts = new Map<string, FakeAccount>();
  /** uri -> machine identifier it answers /identity with. Anything else can't be reached. */
  private servers = new Map<string, string>();
  private nextPinId = 4000;
  /** Answer every plex.tv call with this status instead, as during an outage. */
  outage: number | null = null;

  install(): void {
    stubFetch((url, init) => this.route(url, init));
  }

  addAccount(token: string, account: FakeAccount): void {
    this.accounts.set(token, account);
  }

  serverAnswersAt(uri: string, machineId: string): void {
    this.servers.set(uri, machineId);
  }

  /** The person approves the PIN on plex.tv, which then carries this token. */
  approve(pinId: number, token: string): void {
    const pin = this.pins.get(pinId);
    if (!pin) throw new Error(`No PIN ${pinId}`);
    pin.authToken = token;
  }

  forget(pinId: number): void {
    this.pins.delete(pinId);
  }

  get lastPinId(): number {
    return this.nextPinId - 1;
  }

  pinCode(pinId: number): string | undefined {
    return this.pins.get(pinId)?.code;
  }

  private route(url: URL, init: RequestInit): Response {
    const headers = new Headers(init.headers);
    this.requests.push({ url, method: init.method ?? "GET", headers });

    if (url.pathname === "/identity") {
      const machineId = this.servers.get(url.origin);
      // An address nothing answers at fails the way fetch does.
      if (!machineId) throw new TypeError("fetch failed");
      return jsonResponse({ MediaContainer: { machineIdentifier: machineId } });
    }
    if (url.origin !== "https://plex.tv") throw new Error(`Unstubbed request: ${url.origin}`);
    if (this.outage) return new Response("plex.tv is down", { status: this.outage });
    if (!headers.get("X-Plex-Client-Identifier")) return new Response("no client id", { status: 400 });

    if (url.pathname === "/api/v2/pins" && init.method === "POST") {
      const id = this.nextPinId;
      this.nextPinId += 1;
      const strong = url.searchParams.get("strong") === "true";
      const pin = { code: strong ? `strongcode${id}abcdefghijklmnop` : `C${id}`, authToken: null };
      this.pins.set(id, pin);
      return jsonResponse({ id, code: pin.code, expiresIn: 1800, authToken: null }, 201);
    }
    const pinMatch = /^\/api\/v2\/pins\/(\d+)$/.exec(url.pathname);
    if (pinMatch) {
      const pin = this.pins.get(Number(pinMatch[1]));
      if (!pin) return jsonResponse({ errors: [{ code: 1020, message: "Not found" }] }, 404);
      return jsonResponse({ id: Number(pinMatch[1]), code: pin.code, authToken: pin.authToken });
    }

    const account = this.accounts.get(headers.get("X-Plex-Token") ?? "");
    if (!account) return jsonResponse({ errors: [{ code: 1001, message: "User could not be authenticated" }] }, 401);
    if (url.pathname === "/api/v2/user") {
      return jsonResponse({ id: 1, uuid: account.uuid, username: account.username, title: account.username });
    }
    if (url.pathname === "/api/v2/resources") {
      return jsonResponse(
        account.resources.map((resource) => ({
          name: resource.name ?? "Server",
          provides: resource.provides ?? "server",
          clientIdentifier: resource.clientIdentifier,
          accessToken: resource.accessToken,
          connections: resource.connections.map((connection) => ({
            protocol: connection.uri.split(":")[0],
            uri: connection.uri,
            local: connection.local ?? false,
            relay: connection.relay ?? false,
          })),
        })),
      );
    }
    throw new Error(`Unstubbed plex.tv path: ${url.pathname}`);
  }
}

/**
 * KMS that really transforms the plaintext and binds it to its encryption context,
 * so a test can tell a stored token from a stored ciphertext, and a ciphertext
 * moved to another user fails to decrypt.
 */
export function fakeKms() {
  const client = mockClient(KMSClient);
  let failures = 0;
  const scramble = (bytes: Uint8Array): string => Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString("hex");
  const unscramble = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex").map((byte) => byte ^ 0x5a));

  client.on(EncryptCommand).callsFake(async (input: EncryptCommandInput) => {
    if (failures > 0) {
      failures -= 1;
      throw Object.assign(new Error("KMS is unavailable"), { name: "KMSInternalException" });
    }
    return {
      KeyId: input.KeyId,
      CiphertextBlob: new TextEncoder().encode(
        JSON.stringify({ key: input.KeyId, context: input.EncryptionContext, data: scramble(input.Plaintext as Uint8Array) }),
      ),
    };
  });
  client.on(DecryptCommand).callsFake(async (input: DecryptCommandInput) => {
    const sealed = JSON.parse(new TextDecoder().decode(input.CiphertextBlob)) as {
      key: string;
      context: Record<string, string>;
      data: string;
    };
    if (JSON.stringify(sealed.context) !== JSON.stringify(input.EncryptionContext) || sealed.key !== input.KeyId) {
      throw Object.assign(new Error("InvalidCiphertextException"), { name: "InvalidCiphertextException" });
    }
    return { KeyId: input.KeyId, Plaintext: unscramble(sealed.data) };
  });
  return {
    /** The next encrypt fails, as during a KMS outage. */
    failNextEncrypt(): void {
      failures += 1;
    },
    restore(): void {
      client.restore();
    },
  };
}
