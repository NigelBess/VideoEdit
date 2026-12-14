# Working on this app

A video editor that runs entirely in the browser. [README.md](README.md) covers how it is built and deployed. This file covers how the interface should feel.

## Design: little on screen, act on the thing itself

**Keep visual clutter minimal.** Every button, label and hint has to earn its place. Before adding a control, ask whether someone editing a video would miss it if it were gone. When you touch a screen, look for things to remove as well as things to add.
- Don't add a toolbar button for something that applies to one clip, shape or track. Put it on that thing (see below).
- Show a control only when it applies: a menu lists what can be done right now, not greyed-out entries.
- Icons, not letters or abbreviations, for small repeated controls (mute, hide, record, play), each with a tooltip. They come from Google's Material Symbols via [src/icons.ts](src/icons.ts); add new ones there. Plain words for actions that have no obvious icon.
- No help or shortcut panels. A shortcut is shown where its action is: in the button's tooltip, or beside the entry in a right-click menu.

**Prefer direct manipulation.** If something is visible, the way to change it is to act on it where it is:
- Drag to move, drag an edge or corner to resize or trim, drag on empty space to draw. A track's name is its handle: drag it sideways to slide the whole track, up or down to change which track is on top.
- New things are made where they will live: the + under the track names adds a track (and asks which kind); double-clicking an empty stretch of an effect track adds a clip there.
- Right-click a clip (or shape, or track) for the actions that apply to it. This is where per-item actions such as merge, unmerge, detach audio and delete track live.
- Anything on the timeline can be selected by clicking it: a clip, or a track by its name. The right-hand panel shows the controls for whatever is selected, and nothing when nothing is.
- Inspector fields and sliders are for values that can't be dragged (blur strength, colour, exact times), not a substitute for dragging.
- Keyboard shortcuts are a faster second route, never the only one.

## Rules that are not about design

- **Playback is the export, frame for frame.** Never play with a track missing, silent or out of step with the others. If a clip under the playhead is not ready, the playhead waits for it (see `syncMedia` in [src/app.ts](src/app.ts)); it is never skipped or left to catch up.
- **Pushing to `master` deploys to production.** Don't push without being asked.
- **The version must be ahead of what is live whenever the code is.** The version in [package.json](package.json) is shown beside the name at the top of the page, so the owner can tell what is live. Every time you change the app, check the last pushed version with `git fetch origin && git show origin/master:package.json` and compare:
  - If the local version is the same as the pushed one, a change has been made since the last pushed version: increment it now, as part of the same change. Don't wait to be asked, and don't leave it for the commit.
  - If the local version is already ahead, it has been incremented for this batch of work. Leave it, unless your change is bigger than the increment already made (a patch bump followed by a new feature becomes a minor bump).
  - Follow semver: patch for a fix, minor for something new, major for a change that breaks saved projects or habits.
  - The owner commits and pushes themselves, often between your changes, so check every time; never assume nothing has been pushed since you last looked.
- The page loads the built `dist/app.js`, so run `npm run build` (or `npm run watch`) after changing `src/`.

## Checking your work

- `npm run typecheck` must pass.
- For UI changes, build, open the app in a browser and try the change as a user would.
