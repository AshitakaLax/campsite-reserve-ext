# campsite-reserve-ext

Timed, single-account campsite helper for Recreation.gov and Utah State Parks: a Manifest V3 Chrome extension (fast
path), a Playwright fallback, and a small local coordinator.

> **Read first.** Booking sites such as Recreation.gov restrict automated access and third-party automated
> purchasing. Using this against the live site can get your account suspended or your
> reservations cancelled. It does not bypass CAPTCHAs or rate limits: it stops and alerts you.
> `CART_ONLY` is the default.

## What is and isn't verified

| Piece | Status |
| :--- | :--- |
| Waterfall, checkout gates, handoff, extension, coordinator | Tested against the local mock, in Chromium |
| Right-click scheduling, opening time, availability feed, calendar date selection | Checked against the live public pages, 2027-01-02 |
| Utah State Parks: grid squares, booking window, opening time, date selection, signed-out detection | Checked against the live public pages, 2027-01-02 |
| Utah State Parks: what follows **Book these Dates** when signed in, and the cart page | **Not verified**; an unrecognized page stops the run and alerts you |
| Live `Add to Cart` result, signed-in cart, checkout and pay selectors | **Not verified** (need a signed-in session); see `extension/core/ui.js` |
| Live fast-path endpoints | **Not included.** You supply them (below) |

For coordinator runs, without `contracts/live.json` the extension does no fast path: at T-0 it hands straight to
Playwright, which drives the page. That needs the coordinator running.

## Install from a release (Chrome or Edge)

Download `campsite-reserve-extension-<version>.zip` from the repository's Releases page and
unzip it into a folder you keep. Open `chrome://extensions` or `edge://extensions`, turn on
Developer mode, choose **Load unpacked** and pick that folder. The popup shows the version at
the bottom. The coordinator and fallback run from the source code of the same release.

For Edge, use `msedge` in place of `google-chrome` below and add `--edge` to `install-host`.

## Schedule a site from the availability grid

1. On a campground's availability page, right-click an **NR** square.
2. Set the number of nights. The opening time is read from Recreation.gov's own NR message,
   in your timezone; correct it if needed. Click **Schedule**.
3. Open **Scheduled reservations** from the popup (or the panel) to see, reorder or cancel.

When the site opens, the extension adds it to your cart and alerts you. **You check out and
pay within 15 minutes**; scheduled sites never pay automatically. No coordinator is needed.

- The browser must be open, the computer awake, and you must be signed in with an empty cart.
  Use **Check sign-in and cart** on the schedules page beforehand. The run takes over your
  Recreation.gov tab from five minutes before opening.
- Sites opening at the same moment are tried top to bottom, and only the first success is held.
- After installing or updating the extension, refresh open Recreation.gov tabs.

### Utah State Parks

On a park's **Date Range Availability** grid at utahstateparks.reserveamerica.com, right-click an
**X**, or a small **a** in a triangle. The opening time is worked out from that site's own
"Max Reservation Window" (4 months for campsites, 11 for some group areas) and is midnight
Mountain Time. An X inside the window means closed or taken, and is refused.

- It retries every 2 seconds for 3 minutes, then checks once a minute for 12 hours in case
  the dates open late.
- It presses **Book these Dates** once and leaves the tab on the page that follows. **Finish and pay
  there yourself, right away.** An unrecognized page counts as a possible hold: nothing else is
  tried on that website for 15 minutes.
- The cart page cannot be confirmed as empty yet, so check it yourself beforehand.

The schedules page has a separate section for each website.

## Updates

The extension checks this repository's latest release every six hours. When there is a newer
one, the icon shows **NEW** and the popup and schedules page show an **Update** button. Click
it, then **Download and install**. The first time, your browser asks you to choose the folder
the extension is loaded from and allow changes to it. The zip is verified against GitHub's
SHA-256 checksum, written into that folder, and the extension restarts itself.

Nothing installs without your click, and updating is refused while a reservation is running
or opens within 15 minutes. Leave Developer mode on, or the
browser turns the extension off when it restarts. Keep the folder where it is: moving it makes the browser treat it
as a different extension, without your scheduled reservations. If your browser refuses the
folder (for example, directly inside Downloads), use the manual steps shown on the page.

## Releasing

1. Set the same new version in `extension/manifest.json` and `package.json`.
2. Publish a GitHub release tagged `v<version>`. The `Release` workflow checks that the tag
   matches, runs the tests, and attaches the extension zip to the release.

## Try it (dry run, no real site)

```bash
npm install
```

```bash
npm test
```

```bash
npm run mock -- waterfall
```

Then load `extension/` at `chrome://extensions` (Developer mode → Load unpacked), open its
popup, and paste `config/config.example.json` (with `release_time_iso` a minute ahead) and
`contracts/mock.json`.

## Set up for real

1. Copy `config/config.example.json` to `config/config.json` and set the facility, dates,
   `release_time_iso` and shortlist. Campsite IDs are the number in
   `/camping/campsites/<id>`; `site_label` should match the site name shown in the cart.
   **Check the release time on the campground's page**; some release monthly, not daily.
2. Start Chrome with remote debugging. Chrome requires a separate profile directory for
   this, so sign in to Recreation.gov once in that profile:

   ```bash
   google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.campsite-reserve/chrome"
   ```

   While this port is open, any program on your computer can control that browser. Close it
   after the release.
3. Load `extension/` unpacked in that profile and note its ID.
4. Register the native host (macOS/Linux; on Windows run without `--dir` and follow the
   printed `reg add` line):

   ```bash
   npm run install-host -- <extension-id> --dir "$HOME/.campsite-reserve/chrome/NativeMessagingHosts"
   ```

5. Set `timing.dry_run` to `false` and start the coordinator well before the release:

   ```bash
   npm run coordinator
   ```

6. Keep one Recreation.gov tab, signed in, with an empty cart, and stop the machine sleeping.

### Fast-path contract (optional)

Copy `contracts/live.example.json` to `contracts/live.json`. In DevTools → Network, add a
campsite to your cart by hand (then remove it) and record the add-to-cart request and the
cart read request; in Application → Local Storage, find where the login token is kept.
Fill in the paths and field names. Never paste a token or password into the file. If the
site later changes, the extension reports a schema mismatch and hands off to Playwright.

## Checkout modes

- `CART_ONLY`: focus the cart, alert, count down 15 minutes.
- `PREFILL_AND_HOLD`: also fill non-payment fields; you click Pay. Needs the coordinator.
- `AUTO_PAY`: needs `auto_pay.enabled: true` and a price cap. Pays only if site, dates and
  total are all readable and within limits; submits at most once. A timeout is reported as
  ambiguous: check My Reservations, never resubmit blindly. A marker file in
  `~/.campsite-reserve/` blocks a second submission.

## Safety behavior

- After any unclear add-to-cart result the cart is checked before anything else happens.
  If it can't be read, the run stops for you.
- CAPTCHA, expired login, unexplained 403, long rate limits: stop and alert.
- One handoff per run, and the extension stops sending requests before it.

## Layout

`extension/core/` shared logic (endpoint adapter, waterfall, clock, checkout gates) ·
`extension/` MV3 shell · `coordinator/` daemon and native host · `fallback/` Playwright ·
`mock/` stub server · `test/`

Logs go to `logs/run_<date>.jsonl`. `webhook_url` and OS notifications need the coordinator.
