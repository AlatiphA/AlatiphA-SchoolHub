# SchoolHub releases

## Current release and deployment checks

Use the latest `main` checkout. The read-only Phase 5 gates are:

```sh
node scripts/prepare-release.cjs --check
npm run test:final
npm run verify:release
```

`verify:release` checks the release metadata and every file in `public/`
against its root counterpart. If application content has changed, mirror the
affected root/public files and run `node scripts/prepare-release.cjs` once
before the checks. Do not use a ZIP from an older release as the source.

Before an approved Hosting publication, commit the prepared files and push the
commit to GitHub `main`. The preferred command runs the regression suite,
checks that the checkout is a clean `main` matching GitHub, deploys Hosting
only, checks that predeploy did not alter the committed files, and compares
the live files:

```sh
npm run deploy:hosting
```

The existing Firebase predeploy hook still runs `prepare-release.cjs`. If it
changes tracked files during deployment, stop and reconcile the release before
claiming GitHub and Hosting match. `verify:hosting` reads the live release
metadata, checks update-critical cache headers, and compares every deployed
public file byte for byte. It never
changes Firebase data. These checks require `curl`; the publish check also
requires GitHub access. The live check can target a test server with
`node scripts/verify-release.cjs --live --url http://127.0.0.1:PORT/`.

For an incorrect Hosting release, first identify the last working commit and
the affected app and worker versions. Prefer a reviewed forward correction
with a new release version, then run the same gates. A Hosting rollback through
Firebase release history is an emergency option only after checking that its
client remains compatible with current backend rules and Functions. Neither
approach restores school data. Do not clear site storage or pending offline
records, and do not roll back security rules as part of a Hosting correction.

Tooling-only changes outside `public/`, Functions, rules and `firebase.json`
do not require an application version increment or Hosting redeployment.

The first unified release is 40.1.0. `release.json` is the canonical metadata;
`public/release.json`, APP_VERSION, the About fallback and worker RELEASE_VERSION
are generated together by `node scripts/prepare-release.cjs`.

The Hosting predeploy hook runs this preparation automatically. Changed hosted
app assets, Functions source or security rules advance the patch number once.
Redeploying unchanged files keeps the same version. The content fingerprint
excludes generated version fields so repeated preparation is stable.

When hosted content changes, prepare it before local release checks with
`node scripts/prepare-release.cjs`.
`node scripts/final-regression.cjs` rejects stale release metadata. Root/public
app, worker and index must match before preparing. Commit and push the reviewed
release before deploying from the main repo.

The in-app update flow shows the loaded page version. Check for updates fetches
uncached release metadata, checks the worker, and distinguishes downloading,
ready, current, offline and failed checks. Install update activates the complete
waiting worker and reloads this window after controller change. Other open
windows are offered a reload rather than forced to abandon unsaved forms.

Initial installation may activate immediately. Subsequent updates wait for the
Install update action, or for all old app windows to close. Save unsubmitted form
entries before installing; saved records, image storage, account sessions and
pending queues are not cleared. Activation removes only old app-shell caches;
existing notification and push-binding caches remain separate.

After the first deployment of this patch, reload once while online to load the
new About controls. No browser-data reset or uninstall is required.
