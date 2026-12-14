# Wryshot

A video editor that runs entirely in the browser: imported media, the project and the export never leave your machine.

Live at https://dw7m7jzqesk3x.cloudfront.net

## Project files

Save writes a `.wryshot` file; Open (or dropping the file on the page) loads one. It is an ordinary ZIP archive, so any archive tool can get the media back out:

- `project.json`: the canvas size, the tracks and clips, and a list of the media with the path of each inside the archive. `formatVersion` goes up when a change would stop older versions of the app from opening the file.
- `media/<id>.<ext>`: each imported or recorded file, unchanged.

[src/projectFile.ts](src/projectFile.ts) defines the format; [src/zip.ts](src/zip.ts) reads and writes the archive without loading the media into memory.

## Working on it

```
npm install
npm run watch       # rebuilds dist/app.js whenever src/ changes
```

Then open `index.html`. `npm run typecheck` checks the types; `npm run build` builds once.

- [src/app.ts](src/app.ts): the editor (timeline, playback).
- [src/compose.ts](src/compose.ts): draws one frame of the timeline; the preview and the export both go through it.
- [src/exportEngine.ts](src/exportEngine.ts): export. Renders every frame at the project's size and frame rate, faster than real time, and mixes the sound offline, using WebCodecs through [mediabunny](https://mediabunny.dev). Browsers without WebCodecs fall back to recording the timeline as it plays (in app.ts).
- [src/shapes.ts](src/shapes.ts): the blur, highlight and solid colour effects.
- [src/types.ts](src/types.ts): the shape of a saved project.

## Deploying

The site is three static files served from a private S3 bucket through CloudFront, in AWS account 076548329375, region us-east-2. [infra/app.ts](infra/app.ts) defines it with the AWS CDK.

Every push to `master` runs [.github/workflows/deploy.yml](.github/workflows/deploy.yml) on GitHub Actions: typecheck, build, then `cdk deploy`. A failed check stops the deploy. It can also be started by hand from the repository's Actions tab.

No AWS keys are stored in GitHub. The job signs in as the IAM role `github-deploy-videoedit`, which only accepts GitHub's sign-in token for the `master` branch of this repository and can do nothing except hand off to the deploy roles that `cdk bootstrap` created. The role was created once by hand (not by the stack); if the repository is renamed or moved, update the role's trust policy to match.

To deploy from your own machine instead: `aws login`, then `npm run deploy`.
