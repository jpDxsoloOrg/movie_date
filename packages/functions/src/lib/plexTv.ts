/**
 * Sign in with Plex, from the Lambda's side: plex.tv's PIN flow, the account's
 * resources, and a reachability check on the owner's server.
 *
 * Tokens travel only in the X-Plex-Token header, never in a URL, and no error
 * raised here carries a response body, so nothing a caller logs can hold one.
 */
import { UpstreamError } from "./errors.js";

export const PLEX_TV = "https://plex.tv";
const PLEX_APP_AUTH = "https://app.plex.tv/auth";
const PRODUCT = "Movie Date";

/** plex.tv answers in well under this; the resolver has 30 seconds in all. */
const PLEX_TV_TIMEOUT_MS = 5_000;
/** One unreachable address mustn't use up the resolver's time for the rest. */
const PROBE_TIMEOUT_MS = 3_000;
const MAX_PROBES = 4;

const UNAVAILABLE = "Plex isn't answering right now. Please try again.";

export interface PlexPin {
  id: number;
  code: string;
  /** Seconds until plex.tv forgets the PIN. */
  expiresIn: number | null;
}

export interface PlexConnection {
  uri: string;
  local: boolean;
  relay: boolean;
}

export interface PlexResource {
  name: string;
  clientIdentifier: string;
  provides: string;
  accessToken: string | null;
  connections: PlexConnection[];
}

export interface PlexUser {
  uuid: string;
  username: string;
}

function clientIdentifier(): string {
  const id = process.env.PLEX_CLIENT_ID;
  if (!id) throw new Error("PLEX_CLIENT_ID is not set");
  return id;
}

function plexHeaders(token?: string): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Plex-Product": PRODUCT,
    "X-Plex-Client-Identifier": clientIdentifier(),
    ...(token ? { "X-Plex-Token": token } : {}),
  };
}

/** Swaps whatever went wrong for a fixed message: a raw failure could quote the request. */
async function plexTv(path: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${PLEX_TV}${path}`, {
      ...init,
      signal: AbortSignal.timeout(PLEX_TV_TIMEOUT_MS),
    });
  } catch {
    throw new UpstreamError(UNAVAILABLE);
  }
  return response;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new UpstreamError(UNAVAILABLE);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A strong PIN is long and random, and only works through the auth URL. */
export async function createPin(): Promise<PlexPin> {
  const response = await plexTv("/api/v2/pins?strong=true", {
    method: "POST",
    headers: plexHeaders(),
  });
  if (!response.ok) throw new UpstreamError(UNAVAILABLE);
  const body = await readJson(response);
  if (!isRecord(body) || typeof body.id !== "number" || !text(body.code)) {
    throw new UpstreamError(UNAVAILABLE);
  }
  return {
    id: body.id,
    code: String(body.code),
    expiresIn: typeof body.expiresIn === "number" ? body.expiresIn : null,
  };
}

export function authUrl(code: string): string {
  const params = new URLSearchParams({
    clientID: clientIdentifier(),
    code,
    "context[device][product]": PRODUCT,
  });
  return `${PLEX_APP_AUTH}#?${params.toString()}`;
}

/**
 * The PIN's token once the person has approved, an empty string while they haven't,
 * or null once plex.tv has forgotten the PIN.
 */
export async function pinToken(pinId: number): Promise<string | null> {
  const response = await plexTv(`/api/v2/pins/${pinId}`, { headers: plexHeaders() });
  if (response.status === 404) return null;
  if (!response.ok) throw new UpstreamError(UNAVAILABLE);
  const body = await readJson(response);
  if (!isRecord(body)) throw new UpstreamError(UNAVAILABLE);
  return text(body.authToken) ?? "";
}

export async function getUser(token: string): Promise<PlexUser> {
  const response = await plexTv("/api/v2/user", { headers: plexHeaders(token) });
  if (!response.ok) throw new UpstreamError(UNAVAILABLE);
  const body = await readJson(response);
  const username = isRecord(body) ? (text(body.username) ?? text(body.title)) : null;
  const uuid = isRecord(body) ? text(body.uuid) : null;
  if (!username || !uuid) throw new UpstreamError(UNAVAILABLE);
  return { uuid, username };
}

function toConnection(value: unknown): PlexConnection[] {
  if (!isRecord(value)) return [];
  const uri = text(value.uri);
  return uri ? [{ uri, local: value.local === true, relay: value.relay === true }] : [];
}

function toResource(value: unknown): PlexResource[] {
  if (!isRecord(value)) return [];
  const clientId = text(value.clientIdentifier);
  if (!clientId) return [];
  return [
    {
      name: text(value.name) ?? "",
      clientIdentifier: clientId,
      provides: text(value.provides) ?? "",
      accessToken: text(value.accessToken),
      connections: Array.isArray(value.connections) ? value.connections.flatMap(toConnection) : [],
    },
  ];
}

/** Every server and player the account can reach, each with the account's token for it. */
export async function getResources(token: string): Promise<PlexResource[]> {
  const response = await plexTv("/api/v2/resources?includeHttps=1&includeRelay=1", {
    headers: plexHeaders(token),
  });
  if (!response.ok) throw new UpstreamError(UNAVAILABLE);
  const body = await readJson(response);
  if (!Array.isArray(body)) throw new UpstreamError(UNAVAILABLE);
  return body.flatMap(toResource);
}

/**
 * The Lambda can't see anyone's home network, and a plain-http address would send
 * the token in the clear, so only remote https addresses count. Direct ones go
 * first, because a relay is slow and capped.
 */
export function candidateUris(resource: PlexResource): string[] {
  const remote = resource.connections.filter(
    (connection) => !connection.local && connection.uri.startsWith("https://"),
  );
  return [
    ...remote.filter((connection) => !connection.relay),
    ...remote.filter((connection) => connection.relay),
  ].map((connection) => connection.uri);
}

/** /identity needs no token, so a probe never sends one to an address not yet proven. */
async function answersAs(uri: string, machineId: string): Promise<boolean> {
  try {
    const response = await fetch(`${uri.replace(/\/+$/, "")}/identity`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    const container = isRecord(body) ? body.MediaContainer : undefined;
    return isRecord(container) && container.machineIdentifier === machineId;
  } catch {
    return false;
  }
}

/** The first address that really is the server, or null if none answers. */
export async function reachableUri(resource: PlexResource): Promise<string | null> {
  for (const uri of candidateUris(resource).slice(0, MAX_PROBES)) {
    if (await answersAs(uri, resource.clientIdentifier)) return uri;
  }
  return null;
}
