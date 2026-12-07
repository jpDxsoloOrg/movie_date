# Restaurant mode plan: Love at First Bite

Status: ticket 22 (terms and cost) researched on 2026-11-27. Ticket 23 (the mode shell
behind a flag) is built. The rest is mock-first: see Build order.

## Idea

A third mode alongside Movies and Going Steady. A room swipes through local restaurants
within a configurable radius. Everyone agreeing on one is a match, as with titles. Filters
narrow the deck, and the main one is the ability to exclude types of food.

Restaurants are a separate deck, not mixed with movies. It works the way Going Steady
(TV) sits beside Movies: same room, members and threshold, but its own deck, filters,
swipes, matches and round.

## What carries over unchanged

- Rooms, members, join codes and the match threshold.
- Swipes, the exactly-once match sentinel and the round counter.
- Privacy: no one learns what anyone else liked until there's a match (CLAUDE.md, decisions 83–87).
- Clear history, Members, Profile and Settings.

## Rollout

Behind a feature flag. The app isn't on an app store, so the flag is a plain server-side
setting: `restaurantMode: true` on an account's `USER#<sub> PROFILE` row, set by the owner,
off by default. The API reports it as `Profile.restaurantMode`. Without it, the mode
switch has no Restaurants option and `/eat` goes to Movies. Every place provider call
will check it too.

## Data source: Google Places API (New)

Chosen over Yelp. Yelp's Places API has no free tier: plans start at $229 a month after a
30-day trial, it caps search at 240 results, it only lists businesses with reviews, and it
has no category exclusion that the docs show.

### What Google's terms allow us to store

Sources: Places API policies page, Place Photos page. The Service Specific Terms page
didn't load in research, so anything it adds is unconfirmed and the design takes the
strict reading.

- **Place IDs: may be stored indefinitely.**
- **Latitude and longitude: may be cached for up to 30 days**, then deleted.
- **Everything else may not be stored**: name, address, rating, price, hours, photos.
  "Don't pre-fetch, index, store, or redistribute Google Maps Content outside the
  Services." Photo names can't be cached either, and they expire.

**Consequence: restaurant rows store place IDs only.** Movie rows save a title snapshot on
each swipe, tally and match row. Restaurant rows can't, so every screen fetches names and
details live from Google. That includes the deck, the match screen, History and Matches.
The `CACHE#` table can't hold Places responses.

### Attribution, since there's no Google map

- Show the Google Maps logo (16–19dp tall, official file, unmodified), or the text
  "Google Maps" where space is short. Put it near the top or bottom of the Google content,
  inside the same container, and set Google content apart with a border, background or
  whitespace.
- Photos: credit the author. Thumbnails can skip the credit if tapping opens a larger
  version that shows it.
- Link each place to its `googleMapsUri`.
- Reviews need author credit and more rules, so the plan shows no reviews.

### Searching

- **Nearby Search (New)**: an exact circle up to 50 km, server-side `includedTypes` and
  `excludedTypes` (up to 50 each), ranked by popularity or distance. **At most 20 results,
  and no paging.**
- **Text Search (New)**: pages to 60 results, with server-side `priceLevels`, `minRating`
  and `openNow`. But the area is only a rectangle restriction or a circle bias, and there's
  only one `includedType` with no exclusion.

**Recommendation: Nearby Search, twice per deck** (ranked by popularity, then by distance),
merged and de-duplicated. That gives up to about 40 places, all inside the exact radius,
with food-type exclusion done by Google. Price, rating and open-now are filtered after the
fetch. A smaller deck is natural here: a 5-mile radius doesn't hold hundreds of places
worth swiping.

**Recommendation: search on each deck request, and store nothing but IDs.** Each member's
deck request runs the searches and returns cards with details straight from Google, minus
the IDs that member already swiped. That's the cheapest legal option. Fetching Place
Details per card for every member would cost about ten times more. The order may shift a
little between requests, which a deck can live with.

Food types for the filter come from Google's Table A list, which has about 170
food-and-drink types, for example `pizza_restaurant`, `sushi_restaurant`,
`fast_food_restaurant`, `vegan_restaurant`, `bar` and `cafe`.

### Pricing (Google Maps Platform global price list, USD)

Source: https://developers.google.com/maps/billing-and-pricing/pricing, read 2026-11-27.
The page shows no date. Prices are per 1,000 requests by monthly volume, with free usage
per SKU each month.

| SKU | Free per month | 0–100k | 100k–500k |
|---|---|---|---|
| Nearby Search Pro | 5,000 | $32.00 | $25.60 |
| Nearby Search Enterprise | 1,000 | $35.00 | $28.00 |
| Place Details Essentials | 10,000 | $5.00 | $4.00 |
| Place Details Pro | 5,000 | $17.00 | $13.60 |
| Place Details Enterprise | 1,000 | $20.00 | $16.00 |
| Place Details Photos | 1,000 | $7.00 | $5.60 |
| Geocoding | 10,000 | $5.00 | $4.00 |
| Autocomplete Requests | 10,000 | $2.83 | $2.27 |

**A request is billed once, at the highest tier of any field it asks for.**

- Pro fields: `id`, `displayName`, `formattedAddress`, `location`, `types`,
  `primaryType`, `photos`, `googleMapsUri`.
- Enterprise fields: `priceLevel`, `rating`, `userRatingCount`, `currentOpeningHours`,
  `regularOpeningHours`.

Showing rating, price or hours, or filtering on them, makes every search Enterprise.

**Rough cost per session.** A room of 3 swiping a 40-place deck makes about 6 searches and
about 120 photo views, if each card shows a photo.

| | Searches | Photos | Total after free use |
|---|---|---|---|
| Enterprise fields, with photos | about $0.21 | about $0.84 | about $1.05 |
| Pro fields only, no photos | about $0.19 | none | about $0.19 |

Free use each month covers about 160 Enterprise searches and 1,000 photo views, which is
roughly 8 to 25 sessions a month. Photos are most of the cost. Showing one only when
someone opens a place's details would cut it sharply.

Match screen, History and Matches each need a live Place Details call per restaurant shown
(Pro is $17 per 1,000 after 5,000 free a month). That's small.

## Design changes from the first draft

### IDs are strings

Every swipe, undo, match, watch and Plex field takes an integer `movieId`. Google place IDs
are strings like `ChIJ...`. Restaurant mode therefore needs its own API fields, for example
`placeDeck`, `swipePlace(placeId: String!)` and `placeMatches`. The movie fields can't be
reused with a third mode value.

### How much to share with the title modes

`MediaType` appears in about 60 files, and much of the code is a two-way
`mediaType === "TV" ? … : …` check. Adding a third value would quietly send restaurants
down the movie path in hundreds of places.

**Recommendation:** add `PLACE` to the room-level mode plumbing only, meaning routes,
theme, mode switch, round counter, filters slot and room events. Keep restaurant data and
handlers separate from TMDB titles. Share the swipe, tally and match core by generalising
it to a string item key, using the existing `place:<id>` form beside `movie:<id>` and
`tv:<id>`.

## Location and radius

- **Default: the device's location.** The room creator's browser asks for location, and the
  search centre is set from that. It's stored at about 1 km precision, and dropped after 30
  days per Google's coordinate rule unless it's refreshed.
- **Or an address**, geocoded once to a centre. Google's Geocoding costs $5 per 1,000 after
  10,000 free a month, which is negligible.
- One centre per room, set by its creator, so everyone sees the same deck. Members never
  see each other's locations.
- Radius is a room setting: 1, 3, 5, 10 or 25 miles, default 5. Google caps it at 50 km.

## Filters

| Filter | How | Tier |
|---|---|---|
| Radius | room setting | — |
| Exclude food types | `excludedTypes` on Nearby Search | Pro |
| Include only food types | `includedTypes` | Pro |
| Price | `priceLevel`, filtered after fetch | Enterprise |
| Minimum rating | `rating`, filtered after fetch | Enterprise |
| Open now | `currentOpeningHours`, filtered after fetch | Enterprise |

Filters live on `ROOM#<id> META` in their own slot, like `filters` and `tvFilters`.

## Match screen

The place's name, address, price and rating, a Google Maps link, directions, and the Google
Maps attribution. Details are fetched live. No booking.

## Build order

Restaurant data is a service behind a `PlaceProvider` interface. The first version is fully
mocked, so the whole mode can be built and tried before a real provider is chosen or paid
for. The real provider plugs in last, behind the same interface.

1. Room-level `PLACE` mode: routes, theme, copy and mode switch, behind the flag. No data
   yet. **Done (ticket 23).**
2. `PlaceProvider` interface and a deterministic mock that honours centre, radius and food
   types, picked by `PLACES_PROVIDER` (default `mock`). Ticket 24.
3. Generalise the swipe, tally and match core to string item keys, with IDs only for places.
4. Search centre: device location with the address fallback, plus radius. Ticket 25.
5. Place deck from the provider, minus the caller's swipes.
6. Filters: food-type exclusion and inclusion, then price, rating and open-now. Ticket 26.
7. Match screen, History and Matches with live details and attribution. Ticket 27.
8. The real provider: Google Places as described above, or another service. The key goes
   in SSM, and nothing but place IDs is stored. Ticket 28.
9. Tests in `packages/test`, a live check with `scripts/e2e-live.mjs`, and docs.

## Decisions for the owner

- **Photos**: show one on every card (about 80% of the cost), or only in a place's
  details?
- **Rating, price and hours**: worth the Enterprise tier on every search? It costs about 10%
  more per search, but the free allowance drops from 5,000 to 1,000 searches a month.
- **Strict reading of the terms**: the Service Specific Terms didn't load during research.
  The plan stores IDs only. Read the Places section of
  https://cloud.google.com/maps-platform/terms/maps-service-terms if you want to confirm.
- **A Google Cloud project with billing and a Places API key** is needed before anything
  can run live. It also needs a budget alert.
