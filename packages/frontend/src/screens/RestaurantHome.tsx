import { EmptyState } from "../components/StateMessage";
import { ModeSwitch } from "../components/ModeSwitch";
import { useMode } from "../mode/ModeProvider";
import "./RestaurantHome.css";

/**
 * Love at First Bite's home. The deck arrives with the place provider (tickets 24–26);
 * until then this holds the mode's place so its routes, theme and switch can ship.
 */
export default function RestaurantHome(): JSX.Element {
  const { copy } = useMode();
  return (
    <div className="restaurant-home md-page-full">
      <ModeSwitch className="restaurant-home__mode" />
      <div className="restaurant-home__body">
        <EmptyState
          icon={copy.icon}
          title="Restaurants are on the way"
          message="Soon your room can swipe through places to eat nearby, and everyone agreeing on one is a match."
          onGradient
        />
      </div>
    </div>
  );
}
