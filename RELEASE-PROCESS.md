# Release Process (maintainers)

Pushing a `v*` tag makes GitHub Actions ([release.yml](./.github/workflows/release.yml)) build on Windows and
publish a GitHub Release with the four files teammates need. Nothing is uploaded by hand.

## Steps

```powershell
node scripts/set-version.mjs 0.10.0   # sets the version everywhere (packages, manifest, lockfile, version.ts)
npm run build
npm test
npm run lint
git commit -am "Release v0.10.0: <what changed>"
git tag v0.10.0
git push origin master --tags
```

Then watch https://github.com/JamesBayford/bell-a11y-tester/actions until the run is green, and check that the
release at https://github.com/JamesBayford/bell-a11y-tester/releases/latest has these assets:

| Asset | What it is |
|---|---|
| `bell-a11y-setup.cmd` | What teammates double-click. Downloads and runs the latest `bell-a11y-setup.ps1`. |
| `bell-a11y-setup.ps1` | Installer/updater ([scripts/team-setup.ps1](./scripts/team-setup.ps1)). |
| `bell-a11y-helper.zip` | Prebuilt helper + production `node_modules` ([scripts/build-installer.mjs](./scripts/build-installer.mjs)). |
| `bell-a11y-extension.zip` | The Chrome extension ([scripts/build-extension.mjs](./scripts/build-extension.mjs)). |

## Testing the installer locally before tagging

```powershell
node scripts/build-extension.mjs
npm run build-installer
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\team-setup.ps1 -SourceDir "$PWD\dist" -InstallRoot "$env:TEMP\bell-a11y-test" -NoPause
```

`-InstallRoot` keeps it away from your real install, but it still re-registers the Chrome helper. Afterwards, point
Chrome back at your dev build with:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-host.ps1
```

## If a release run fails

Fix the problem, then move the tag to the fixed commit (no release was published, so this is safe):

```powershell
git push origin :refs/tags/v0.10.0
git tag -f v0.10.0
git push origin master --tags
```

## How teammates get updates

The extension checks the latest GitHub release daily and shows a Chrome notification when it is newer than the
installed version. Teammates run `bell-a11y-setup.cmd` again and restart Chrome.
