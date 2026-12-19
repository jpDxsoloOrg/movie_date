import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  startPlexSignIn: vi.fn(),
  plexSignInStatus: vi.fn(),
  disconnectPlex: vi.fn(),
  me: vi.fn(),
}));
vi.mock("@movie-date/frontend/services/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@movie-date/frontend/services/api")>()),
  api,
}));

import { PLEX_POLL_INTERVAL_MS, PlexSignInCard } from "@movie-date/frontend/components/room/PlexSignInCard";
import { ApiError } from "@movie-date/frontend/services/api";
import { makeProfile, renderWithRoom } from "../../support/roomHarness";

const AUTH_URL = "https://app.plex.tv/auth#?clientID=movie-date&code=abc";

async function nextPoll(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(PLEX_POLL_INTERVAL_MS);
  });
}

async function startSignIn(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Sign in with Plex" }));
  await screen.findByRole("link", { name: "Open Plex" });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api.startPlexSignIn.mockResolvedValue({ authUrl: AUTH_URL });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PlexSignInCard", () => {
  it("offers Sign in with Plex without calling the API on its own", () => {
    renderWithRoom(<PlexSignInCard />);
    expect(screen.getByRole("heading", { name: "Plex" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with Plex" })).toBeInTheDocument();
    expect(api.startPlexSignIn).not.toHaveBeenCalled();
  });

  it("links to plex.tv in a new tab and polls until signed in", async () => {
    const signedIn = makeProfile({ plexSignedIn: true, plexUsername: "ana_watches" });
    api.plexSignInStatus.mockResolvedValueOnce("PENDING").mockResolvedValueOnce("SIGNED_IN");
    api.me.mockResolvedValue(signedIn);
    const { context } = renderWithRoom(<PlexSignInCard />);

    await startSignIn();
    const link = screen.getByRole("link", { name: "Open Plex" });
    expect(link).toHaveAttribute("href", AUTH_URL);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));

    await nextPoll();
    expect(api.plexSignInStatus).toHaveBeenCalledTimes(1);
    expect(context.setMe).not.toHaveBeenCalled();

    await nextPoll();
    expect(api.plexSignInStatus).toHaveBeenCalledTimes(2);
    expect(context.setMe).toHaveBeenCalledWith(signedIn);
    expect(await screen.findByText("Signed in with Plex")).toBeInTheDocument();

    await nextPoll();
    expect(api.plexSignInStatus).toHaveBeenCalledTimes(2);
  });

  it("stops polling and shows the server's reason when the sign-in is refused", async () => {
    api.plexSignInStatus.mockRejectedValue(new ApiError("That Plex account doesn't have access to our Plex server.", "FORBIDDEN"));
    renderWithRoom(<PlexSignInCard />);

    await startSignIn();
    await nextPoll();

    expect(await screen.findByText("That Plex account doesn't have access to our Plex server.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with Plex" })).toBeEnabled();
    await nextPoll();
    expect(api.plexSignInStatus).toHaveBeenCalledTimes(1);
  });

  it("starts over when the sign-in has ended", async () => {
    api.plexSignInStatus.mockResolvedValue("NONE");
    renderWithRoom(<PlexSignInCard />);

    await startSignIn();
    await nextPoll();

    expect(await screen.findByText(/sign-in has ended/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in with Plex" })).toBeInTheDocument();
  });

  it("stops polling on Cancel", async () => {
    api.plexSignInStatus.mockResolvedValue("PENDING");
    renderWithRoom(<PlexSignInCard />);

    await startSignIn();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await nextPoll();

    expect(api.plexSignInStatus).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Sign in with Plex" })).toBeInTheDocument();
  });

  it("shows the username and disconnects", async () => {
    const me = makeProfile({ plexSignedIn: true, plexUsername: "ana_watches" });
    const signedOut = makeProfile();
    api.disconnectPlex.mockResolvedValue(signedOut);
    const { context } = renderWithRoom(<PlexSignInCard />, { me });

    expect(screen.getByText("ana_watches")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));

    expect(await screen.findByText("Disconnected from Plex")).toBeInTheDocument();
    expect(api.disconnectPlex).toHaveBeenCalledTimes(1);
    expect(context.setMe).toHaveBeenCalledWith(signedOut);
  });
});
