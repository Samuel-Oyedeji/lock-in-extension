# Releasing Lock In to the Chrome Web Store

Everything the store asks for is in this folder. `listing.md` has the text for each field, and `images/` has every image at the exact required size.

## One-time setup

1. **Turn on GitHub Pages** for the privacy policy. The site is already pushed to the `gh-pages` branch.
   - Open https://github.com/Samuel-Oyedeji/lock-in-extension/settings/pages
   - Under **Build and deployment → Source**, pick **Deploy from a branch**.
   - Branch: **gh-pages**, folder: **/ (root)**, then **Save**.
   - After a minute or two, check that https://samuel-oyedeji.github.io/lock-in-extension/privacy.html loads.
2. **Register as a Chrome Web Store developer** at https://chrome.google.com/webstore/devconsole. There's a one-time registration fee, and you'll verify a contact email.

## Each release

1. Bump `"version"` in `extension/manifest.json`. Every upload needs a higher version than the last one.
2. Run the tests:
   ```bash
   cd tools && npm test
   ```
3. Build the zip:
   ```bash
   cd tools && npm run package
   ```
   This writes `dist/lock-in-<version>.zip`.
4. In the developer dashboard, click **New item** (or **Package → Upload new package** for an update) and upload the zip.
5. Fill in the **Store listing**, **Privacy practices** and **Distribution** tabs from `listing.md`. You only need to do this on the first release; after that, only change what changed.
6. Click **Submit for review**. Reviews usually take a few days. Extensions that run on every website can take longer.

## If you change the website

The privacy policy source lives in `docs/`. To republish after editing it:

```bash
git worktree add /tmp/gh-pages gh-pages
cp docs/index.html docs/privacy.html docs/style.css docs/.nojekyll /tmp/gh-pages/
cd /tmp/gh-pages && git add -A && git commit -m "Update site" && git push
cd - && git worktree remove /tmp/gh-pages
```

If the privacy policy changes in a meaningful way, update its "Last updated" date too.
