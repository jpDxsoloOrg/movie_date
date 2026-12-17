import { useEffect, useState } from "react";
import { useRoom } from "../../hooks/useRoom";
import { useToast } from "../../hooks/useToast";
import { api, errorMessage } from "../../services/api";
import { Button } from "../Button";
import { Card } from "../Card";
import { Icon } from "../Icon";
import "./PlexSignInCard.css";

export const PLEX_POLL_INTERVAL_MS = 2_000;
/** plex.tv forgets a PIN by then, and the server would answer NONE anyway. */
const PLEX_POLL_LIMIT_MS = 30 * 60_000;

function SignedInPanel(): JSX.Element {
  const toast = useToast();
  const { me, setMe } = useRoom();
  const [disconnecting, setDisconnecting] = useState(false);

  const disconnect = async (): Promise<void> => {
    setDisconnecting(true);
    try {
      setMe(await api.disconnectPlex());
      toast.success("Disconnected from Plex");
    } catch (error) {
      toast.error(errorMessage(error));
      setDisconnecting(false);
    }
  };

  return (
    <div className="plex-sign-in__step">
      <p className="plex-sign-in__signed-in">
        <span className="plex-sign-in__mark-small">
          <Icon name="check" />
        </span>
        <span>
          Signed in as <strong className="plex-sign-in__name">{me.plexUsername}</strong>
        </span>
      </p>
      <Button variant="secondary" className="plex-sign-in__disconnect" loading={disconnecting} onClick={() => void disconnect()}>
        Disconnect
      </Button>
    </div>
  );
}

function SignInFlow(): JSX.Element {
  const toast = useToast();
  const { setMe } = useRoom();
  const [starting, setStarting] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);

  // A chain of timeouts rather than an interval, so a slow answer never overlaps the next poll.
  useEffect(() => {
    if (!authUrl) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const giveUpAt = Date.now() + PLEX_POLL_LIMIT_MS;

    const poll = async (): Promise<void> => {
      try {
        const state = await api.plexSignInStatus();
        if (stopped) return;
        if (state === "SIGNED_IN") {
          setMe(await api.me());
          toast.success("Signed in with Plex");
          return;
        }
        if (state === "NONE" || Date.now() > giveUpAt) {
          setAuthUrl(null);
          toast.error("That Plex sign-in has ended. Please start again.");
          return;
        }
        timer = setTimeout(() => void poll(), PLEX_POLL_INTERVAL_MS);
      } catch (error) {
        if (stopped) return;
        setAuthUrl(null);
        toast.error(errorMessage(error));
      }
    };

    timer = setTimeout(() => void poll(), PLEX_POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [authUrl, setMe, toast]);

  const start = async (): Promise<void> => {
    setStarting(true);
    try {
      setAuthUrl((await api.startPlexSignIn()).authUrl);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setStarting(false);
    }
  };

  if (!authUrl) {
    return (
      <div className="plex-sign-in__step">
        <p className="plex-sign-in__copy">Sign in with the Plex account our server is shared with.</p>
        <Button className="plex-sign-in__start" loading={starting} onClick={() => void start()}>
          Sign in with Plex
        </Button>
      </div>
    );
  }

  // A link, not window.open after the await: a pop-up blocker would stop that.
  return (
    <div className="plex-sign-in__step">
      <p className="plex-sign-in__copy" role="status">
        Approve the sign-in on plex.tv. This page carries on by itself once you have.
      </p>
      <div className="plex-sign-in__actions">
        <a className="md-button md-button--primary" href={authUrl} target="_blank" rel="noopener noreferrer">
          <span className="md-button__label">Open Plex</span>
        </a>
        <Button variant="ghost" onClick={() => setAuthUrl(null)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Sign in with Plex. Sits beside the Plex Request link and doesn't replace it. */
export function PlexSignInCard(): JSX.Element {
  const { me } = useRoom();

  return (
    <Card
      as="section"
      className="plex-sign-in"
      title="Plex"
      subtitle={me.plexSignedIn ? undefined : "Use your own Plex account."}
      action={
        <span className="plex-sign-in__mark">
          <Icon name="play" />
        </span>
      }
    >
      {me.plexSignedIn ? <SignedInPanel /> : <SignInFlow />}
    </Card>
  );
}
