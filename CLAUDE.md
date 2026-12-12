# Working on this app

A video editor that runs entirely in the browser. [README.md](README.md) covers how it is built and deployed. This file covers how the interface should feel.

## Design: little on screen, act on the thing itself

**Keep visual clutter minimal.** Every button, label and hint has to earn its place. Before adding a control, ask whether someone editing a video would miss it if it were gone. When you touch a screen, look for things to remove as well as things to add.
- Don't add a toolbar button for something that applies to one clip, shape or track. Put it on that thing (see below).
- Show a control only when it applies: a menu lists what can be done right now, not greyed-out entries.
- Icons, not letters or abbreviations, for small repeated controls (mute, hide, record, play), each with a tooltip. They come from Google's Material Symbols via [src/icons.ts](src/icons.ts); add new ones there. Plain words for actions that have no obvious icon.
- No help or shortcut panels. A shortcut is shown where its action is: in the button's tooltip, or beside the entry in a right-click menu.

**Prefer direct manipulation.** If something is visible, the way to change it is to act on it where it is:
- Drag to move, drag an edge or corner to resize or trim, drag on empty space to draw.
- New things are made where they will live: the + under the track names adds a track (and asks which kind); double-clicking an empty stretch of an effect track adds a clip there.
- Right-click a clip (or shape, or track) for the actions that apply to it. This is where per-item actions such as merge, unmerge, detach audio and delete track live.
- Inspector fields and sliders are for values that can't be dragged (blur strength, colour, exact times), not a substitute for dragging.
- Keyboard shortcuts are a faster second route, never the only one.

## Rules that are not about design

- **Pushing to `master` deploys to production.** Don't push without being asked.
- **Every change bumps the version** in [package.json](package.json), following semver: patch for a fix, minor for something new, major for a change that breaks saved projects or habits. It is shown beside the name at the top of the page, so the owner can tell what is live.
- The page loads the built `dist/app.js`, so run `npm run build` (or `npm run watch`) after changing `src/`.

## Checking your work

- `npm run typecheck` must pass.
- For UI changes, build, open the app in a browser and try the change as a user would.
