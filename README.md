# Lock In

A Chrome extension that tracks the time you actually spend on each website, lets you set a daily limit per site, and locks the site when you hit it.

Everything stays in your browser. There are no servers, accounts, analytics or network requests. If you switch on sync, your limits and settings travel through your own Chrome account; your browsing history never does.

## Install (2 minutes)

1. Open `chrome://extensions` in Chrome (Edge, Brave and Arc work too).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `extension` folder inside this project.
4. The dashboard opens and asks you to set your **lock-in password**. You need it to cancel a lock. Pick one you won't type on impulse, or have a friend set it.
5. Pin the padlock icon to the toolbar so the popup is one click away.

On macOS, allow notifications from Chrome (System Settings → Notifications → Google Chrome) so you see the "5 minutes left" and "locked" alerts.

## What it does

**Tracking across the whole browser**
- Counts time only for the tab you're actually looking at: the active tab, in the focused Chrome window, while you're not idle. Switch to another app and the clock stops.
- After 2 minutes with no activity it stops counting. Moving the mouse, scrolling, touching the trackpad and typing all count as activity (Chrome reads this from macOS, so it works in any app, but time only counts while Chrome is the window in front). A tab that is playing audio or video still counts, so watching a video counts.
- It also records how long each site sat open in any tab ("Tab open" on the dashboard), separately from active time.
- If the computer sleeps, the gap isn't counted.

**Dashboard** (click the icon → Open dashboard)
- Today, Yesterday, 7 days, 30 days, All time, or a **Custom** range from any date and time to any other ("you spent X on the web between A and B").
- Punch-card timeline showing when you were on each site, a stacked daily chart for longer ranges, an hour-of-day chart, and a per-site breakdown. Click a site for its last 14 days and every session.
- Set a daily limit for any site. A limit on `youtube.com` also covers `m.youtube.com`, `music.youtube.com` and so on.
- **Block completely:** set 0 hours 0 minutes and the site is locked all day.
- **Weekdays only:** tick the box and the limit only applies Monday to Friday. Weekends are free.
- **Export CSV** gives one row per site per day (`date,site,active_minutes,tab_open_minutes`) for spreadsheets. JSON export/import is still there for full backups.

**Locking**
- You get a notification 5 minutes before a limit, and another when the site locks.
- Every open tab on that site gets a full-screen overlay: "Bro, you have to lock in. You spent X on this site today, and you only wanted to spend Y." Video and audio pause, scrolling and the page's keyboard shortcuts are blocked, and the overlay comes back if the page tries to remove it.
- **Give me 15 more minutes** adds 15 minutes from now. You get it **once per site per day**. When those 15 minutes run out the site locks again, and the button is gone.
- **Cancel the lock** isn't on the card. The card says "Since you've decided not to lock in, you have to find the cancel button." The button shows up in a random corner of the screen for 2 seconds, disappears for 2.5 seconds, then shows up in a different corner. Catching it starts 5 confirmation screens that push harder each time ("Bro, are you sure…", "You wanted to lock in…", "Your future depends on how much you lock in", "Habits are formed by what you do repeatedly", "The you that set this limit was right"). Each confirm button waits longer before you can click it (3, 3, 4, 5, then 6 seconds). Then it asks for your password, and the right one unlocks that site for the rest of the day.
- **"You're right. I'll lock in"** on any of those screens, and "Never mind, I'll lock in" on the password screen, close the tab, the same as "I'll lock in. Close this tab". They don't take you back to the lock screen.
- Time on a locked site isn't counted.
- Limits reset at midnight.

**Things that need your password** (so a weak moment can't undo them)
- Cancelling a lock
- Editing or removing a limit (after 3 "are you sure" screens)
- Pausing tracking while you have limits
- Making extensions longer
- Deleting your data
- Changing the password (needs the current one)

**Forgot your password?** Use "Forgot your password?" in Settings, "Forgot it?" in any password prompt, or the link on the lock screen's password step. That starts a 24-hour wait. Your limits and locks keep working the whole time, and you can cancel it. After 24 hours the dashboard lets you set a new password without the old one.

**Incognito.** Chrome doesn't run extensions in Incognito unless you allow it, so until then a locked site is one Incognito window away. The dashboard points this out and opens the right settings page. Once allowed, Lock In only records Incognito time on sites you've put a limit on; nothing else from Incognito is saved.

**Sync (opt-in).** Settings → Sync shares your limits, preferences and hashed password with your other computers through Chrome sync. Turning it on never loosens anything: if another computer already synced, limits are merged and the stricter one wins wherever they differ. Tracking on/off stays per computer, and history stays local.

## How storage stays small

Data lives in `chrome.storage.local`. With the `unlimitedStorage` permission there's no quota, but it's still kept compact:

| Key | What | Kept |
| --- | --- | --- |
| `dom` | Every hostname seen, stored once; everything else refers to it by index | forever |
| `t:YYYYMMDD` | Active seconds per site for the day | forever |
| `o:YYYYMMDD` | Seconds a tab was open per site | forever |
| `s:YYYYMMDD` | Every session, as a flat list of numbers: site index, seconds since the last session ended, duration | 90 days (configurable) |
| `h:YYYYMMDD` | After 90 days, sessions are compressed into per-hour totals | forever |
| `ls:YYYYMMDD` | That day's lock state (extensions, overrides) | 14 days |
| `syncOn` | Whether this computer syncs settings | — |

With sync on, a copy of `settings` (limits, weekdays-only flags, preferences, password hash, pending reset) also lives in `chrome.storage.sync`.

Back-to-back stretches on the same site are merged into one session. A heavy day of browsing comes to roughly 0.5–3 KB, so a full year is about 1 MB. Nothing is ever thrown away except detail: old days keep hourly resolution and exact daily totals. Set the retention to 0 in Settings to keep every session forever.

You can export everything as JSON from Settings and import it back, for example on another computer.

## Project layout

```
extension/
  manifest.json
  background.js        tracking engine, limits, notifications (service worker)
  content/overlay.js   the lock screen injected into locked sites
  dashboard/           the homepage
  popup/               the toolbar popup
  lib/core.js          shared date, storage and format helpers
  lib/password.js      PBKDF2 password hashing (only salt and hash are stored)
  lib/tokens.css       colors and type
  icons/
tools/
  e2e.mjs              end-to-end test in a real Chrome
  icons.mjs            regenerates the icons
```

## Publishing

`store/RELEASE.md` walks through the Chrome Web Store release. `store/listing.md` has the text for every field, `store/images/` has the screenshots and promo tiles, and `docs/` holds the privacy policy served by GitHub Pages at https://samuel-oyedeji.github.io/lock-in-extension/privacy.html. Build the upload zip with `cd tools && npm run package`.

## Testing

```bash
cd tools && npm install && npm test
```

The test loads the extension into Chrome for Testing (regular Chrome no longer accepts `--load-extension`), browses two local sites, and checks tracking, locking, the one-per-day extension, the 5 confirmation steps, the password, compaction and the dashboard. Screenshots go to `tools/shots/`. If Chrome for Testing isn't installed, run `npx @puppeteer/browsers install chrome@stable` first.

Two more suites run against real websites:

- `npm run test:real-sites`: locks YouTube, Reddit, x.com, Wikipedia and GitHub, then checks that the overlay sits on top, media stays paused, site shortcuts are blocked, and the whole cancel flow works with the real mouse and keyboard. A site that redirects to a bot check or login wall is reported as skipped.
- `npm run test:live`: a visible Chrome window with no stubs at all, so it uses real idle detection and window focus. Keep the Mac unlocked while it runs, because a locked screen correctly stops all tracking.

To debug the live extension, open `chrome://extensions` → Lock In → "service worker". `lockIn.reconcile()` saves the current time immediately and `lockIn.compact()` runs compaction.

## Known limits

- An extension can always be removed at `chrome://extensions`. Lock In adds friction; it can't stop you if you really want out.
- Pages Chrome doesn't let extensions touch can't be locked. That means the Chrome Web Store and `chrome://` pages; time on the Web Store is still tracked.
- Incognito windows aren't covered unless you allow the extension in Incognito (the dashboard shows how).
- Sync needs Chrome sync turned on. Chrome caps each synced item at 8 KB, which fits a few hundred limits.
