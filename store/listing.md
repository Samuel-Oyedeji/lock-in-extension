# Chrome Web Store listing: Lock In

Copy each block into the matching field in the [Chrome Web Store developer dashboard](https://chrome.google.com/webstore/devconsole).

---

## Store listing tab

**Name** (from the manifest): `Lock In`

**Summary** (from the manifest, 132 characters max):
```
Tracks the time you actually spend on each site, sets daily limits, and locks sites when you hit them. History stays on your device.
```

**Category:** Productivity → Workflow & Planning (or the closest productivity category the form offers)

**Language:** English

**Description:**
```
Bro, you have to lock in.

Lock In tracks the time you actually spend on each website, lets you set a daily limit for any site, and locks the site the moment you hit it.

HONEST TRACKING
• Only the tab you're looking at counts: the active tab, in the focused window, while you're at the computer.
• Step away and the clock stops. A video that's playing still counts.
• Also shows how long tabs sat open, separately.

A DASHBOARD THAT ANSWERS "WHERE DID MY DAY GO?"
• Today, yesterday, 7 days, 30 days, all time, or any custom range down to the minute.
• A punch-card timeline of when you were on each site, daily charts, and your peak hours.
• Click any site for its last 14 days and every session.

LIMITS THAT ACTUALLY LOCK
• Set a daily limit for any site, make it weekdays only, or block a site completely.
• You get a heads-up 5 minutes before the limit.
• At the limit, every tab on that site is covered by a lock screen: "Bro, you have to lock in. You spent 47m on this site today, and you only wanted to spend 30m." Video pauses and the page stops responding.
• One 15-minute extension per site per day. That's it.
• Want to cancel the lock anyway? First you have to catch the cancel button. Then get through 5 "are you sure" screens, each one pushing harder and making you wait longer. Then enter your password.
• Loosening a limit, pausing tracking or deleting data also needs your password.
• Forgot your password? Reset it from the dashboard. It takes 24 hours, so it can't be used to dodge today's lock.

PRIVATE BY DESIGN
• Your browsing history stays on your device. No servers, no accounts, no analytics, no ads.
• Only site names and times are recorded. Never full addresses, page content or anything you type.
• Optional: sync your limits and settings to your other computers through your own Chrome account. History never syncs.
• Export everything as CSV or JSON, or delete it, any time.
• Compact storage: about 1 MB for a year of heavy browsing.

Works in Incognito too, once you allow it in the extension's settings, and only records Incognito time on sites you've limited.
```

**Graphic assets** (all in `store/images/`):

| Field | File | Size |
| --- | --- | --- |
| Store icon | `store-icon-128.png` | 128×128 (96×96 artwork, transparent padding) |
| Screenshot 1 | `screenshot-1-lock.jpg` | 1280×800 |
| Screenshot 2 | `screenshot-2-dashboard.jpg` | 1280×800 |
| Screenshot 3 | `screenshot-3-sites-limits.jpg` | 1280×800 |
| Screenshot 4 | `screenshot-4-friction.jpg` | 1280×800 |
| Screenshot 5 | `screenshot-5-settings.jpg` | 1280×800 |
| Small promo tile | `promo-small.jpg` | 440×280 |
| Marquee promo tile (optional) | `promo-marquee.jpg` | 1400×560 |

Regenerate them any time with `cd tools && node store-assets.mjs`.

**Homepage URL:** `https://samuel-oyedeji.github.io/lock-in-extension/`
**Support URL:** `https://github.com/Samuel-Oyedeji/lock-in-extension/issues`

---

## Privacy practices tab

**Single purpose:**
```
Lock In helps people control the time they spend on websites: it measures active time per site, lets the user set daily limits, and locks a site with an overlay when its limit is reached.
```

**Permission justifications** (one box per permission):

| Permission | Justification |
| --- | --- |
| `storage` | Stores the user's time-per-site history, daily limits and settings locally on the device. |
| `unlimitedStorage` | Keeps the user's full usage history on the device over months and years without hitting the default storage quota. Data is compacted (old days are reduced to hourly totals) so it stays small. |
| `tabs` | Reads which tab is active and the hostname of its URL, so that only time the user actually spends on a site is counted and the right site's limit is applied. |
| `idle` | Detects when the user has stepped away from the computer so that idle time is not counted toward a site's limit. |
| `alarms` | Saves tracked time every 30 seconds and wakes the extension at the exact moment a site's daily limit is reached so it can lock the site. |
| `notifications` | Warns the user 5 minutes before a site's limit and tells them when a site has been locked. |
| `scripting` | Injects the extension's own lock-screen script into tabs that were already open when the extension was installed or updated, so limits apply to them too. No remote code is injected. |
| `favicon` | Shows each site's icon next to its name on the dashboard, read from Chrome's local favicon cache. |
| Host permissions (`http://*/*`, `https://*/*`) | The user can put a daily limit on any website they choose, so the lock-screen content script must be able to run on any http/https page to cover that site when its limit is reached. The script stays dormant on sites without a limit and never reads page content. |

**Are you using remote code?** No. All JavaScript is packaged in the extension.

**Data usage** (what to tick):

- ✅ **Web history.** Hostnames of sites visited and time spent on them. It's stored only on the user's device and used only to show the user their own usage and enforce their own limits.
- ✅ **Authentication information.** The lock-in password the user creates, stored only as a salted PBKDF2 hash. It's used only to confirm unlocking or loosening a limit.
- Leave the rest unticked. Lock In doesn't record page content, keystrokes, clicks, location, communications, or personal, health or financial information. The idle check only asks Chrome "active or idle?" and stores nothing.

Ticking these is the honest reading even though nothing leaves the device. Over-disclosing never gets an extension rejected, and under-disclosing can.

**Certifications** (tick all three):
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL:**
```
https://samuel-oyedeji.github.io/lock-in-extension/privacy.html
```

---

## Distribution tab

- **Visibility:** Public (or Unlisted first if you want a soft launch with a link only)
- **Regions:** All regions
- **Pricing:** Free
