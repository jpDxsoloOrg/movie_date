import { useState } from "react";
import { NavLink } from "react-router-dom";
import { useMode } from "../mode/ModeProvider";
import { filtersPath, homePath } from "../mode/modeRoutes";
import JoinRoomDialog from "./JoinRoomDialog";
import { Icon } from "./Icon";
import "./BottomNav.css";

export function BottomNav(): JSX.Element {
  const { appMode: mode } = useMode();
  const [joinOpen, setJoinOpen] = useState(false);

  return (
    <>
      <nav className="md-bottom-nav" aria-label="Main">
        <NavLink to={homePath(mode)} end className="md-bottom-nav__item">
          <Icon name="home" />
          Home
        </NavLink>
        <button type="button" className="md-bottom-nav__item" data-tour="nav-join" onClick={() => setJoinOpen(true)}>
          <Icon name="door" />
          Join Room
        </button>
        <NavLink to={filtersPath(mode)} className="md-bottom-nav__item" data-tour="nav-search">
          <Icon name="search" />
          Search
        </NavLink>
      </nav>
      <JoinRoomDialog open={joinOpen} onClose={() => setJoinOpen(false)} />
    </>
  );
}
