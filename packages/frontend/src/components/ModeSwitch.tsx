import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { AppMode } from "../mode/appMode";
import { useMode } from "../mode/ModeProvider";
import { MODE_COPY } from "../mode/modeCopy";
import { homePath, type ModeRouteState } from "../mode/modeRoutes";
import { useRestaurantMode } from "../mode/useRestaurantMode";
import { SegmentedControl, type SegmentOption } from "./SegmentedControl";

const option = (value: AppMode): SegmentOption<AppMode> => ({ value, label: MODE_COPY[value].switchLabel });
const TITLE_OPTIONS: readonly SegmentOption<AppMode>[] = [option("MOVIE"), option("TV")];
const ALL_OPTIONS: readonly SegmentOption<AppMode>[] = [...TITLE_OPTIONS, option("PLACE")];

/** Replaces the history entry: flipping between modes shouldn't stack up for Back to undo. */
export function ModeSwitch({ className }: { className?: string }): JSX.Element {
  const { appMode: mode } = useMode();
  const restaurantMode = useRestaurantMode();
  const navigate = useNavigate();
  const { state } = useLocation();
  const wrapper = useRef<HTMLDivElement>(null);
  const cameFromSwitch = (state as ModeRouteState | null)?.focusSwitch === true;

  // The screen remounts with the path, which would drop keyboard focus onto the body.
  useEffect(() => {
    if (cameFromSwitch) wrapper.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [cameFromSwitch]);

  const change = (next: AppMode): void => {
    if (next === mode) return;
    const nextState: ModeRouteState = { movies: next === "MOVIE", focusSwitch: true };
    navigate(homePath(next), { replace: true, state: nextState });
  };

  return (
    <div ref={wrapper} className={className} data-tour="mode-switch">
      <SegmentedControl
        label={restaurantMode ? "Movies, shows or restaurants" : "Movies or shows"}
        options={restaurantMode ? ALL_OPTIONS : TITLE_OPTIONS}
        value={mode}
        onChange={change}
        onGradient
      />
    </div>
  );
}
