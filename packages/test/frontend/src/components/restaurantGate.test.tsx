import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";
import { RestaurantGate } from "@movie-date/frontend/components/Guards";
import { NAV_RESTAURANTS, modeNavItems } from "@movie-date/frontend/components/navigation";
import { RoomContext } from "@movie-date/frontend/context/RoomProvider";
import { HomeRoute, ModeProvider, useMode } from "@movie-date/frontend/mode/ModeProvider";
import { fakeRoomContext, makeProfile } from "../support/roomHarness";

function Where({ label }: { label: string }): JSX.Element {
  const { appMode } = useMode();
  return (
    <p data-testid="where">
      {label} {useLocation().pathname} {appMode}
    </p>
  );
}

function renderAt(path: string, restaurantMode: boolean) {
  return render(
    <MemoryRouter initialEntries={[path]} future={{ v7_startTransition: false, v7_relativeSplatPath: true }}>
      <ModeProvider>
        <RoomContext.Provider value={fakeRoomContext({ me: makeProfile({ restaurantMode }) })}>
          <Routes>
            <Route
              path="/"
              element={
                <HomeRoute>
                  <Where label="movies" />
                </HomeRoute>
              }
            />
            <Route element={<RestaurantGate />}>
              <Route path="/eat/*" element={<Where label="restaurants" />} />
            </Route>
          </Routes>
        </RoomContext.Provider>
      </ModeProvider>
    </MemoryRouter>,
  );
}

const where = () => screen.getByTestId("where").textContent;

beforeEach(() => localStorage.clear());

describe("the restaurant mode flag", () => {
  it("opens Restaurants for an account that has them", () => {
    renderAt("/eat", true);
    expect(where()).toBe("restaurants /eat PLACE");
  });

  it("sends anyone else to Movies", () => {
    renderAt("/eat/filters", false);
    expect(where()).toBe("movies / MOVIE");
  });

  it("brings someone back to Movies if the flag goes off while they were in Restaurants", () => {
    localStorage.setItem("movieDateMode", "PLACE");
    renderAt("/", false);
    expect(where()).toBe("movies / MOVIE");
  });

  it("lists Restaurants in the navigation only with the flag", () => {
    expect(modeNavItems("MOVIE", false)).not.toContain(NAV_RESTAURANTS);
    expect(modeNavItems("MOVIE", true)).toContain(NAV_RESTAURANTS);
    expect(modeNavItems("PLACE", true)[0]).toMatchObject({ label: "Movies" });
  });
});
