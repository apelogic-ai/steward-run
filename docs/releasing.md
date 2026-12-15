# Releasing steward-run

A release is four pull-request and workflow steps, in this order. The tag comes last: the tag-push release
workflow publishes only an image whose version label equals the tag, and that image exists only after the
bootstrap and pin steps. A tag pushed earlier fails to publish and stays an incomplete publication; the fix then
ships as the next patch version (see [AGENTS.md](../AGENTS.md)).

## 1. Version pull request

Bump every release surface to `X.Y.Z`:

- `package.json` and `package-lock.json`;
- `charts/steward-run-arc/Chart.yaml` (`version` and `appVersion`) and `charts/steward-run/Chart.yaml` (`appVersion`);
- the README, the ARC chart README, `docs/installation.md` and `THIRD_PARTY_NOTICES.md`.

Also add `docs/release-notes-vX.Y.Z.md` and the `## [X.Y.Z]` changelog section, and update the version tests
(`test/image-contract.test.ts`, `test/arc-chart.test.ts`, `test/install-docs.test.ts`). Leave the governed
job-container pin as it is, then merge. Don't tag.

## 2. Bootstrap the job container

On `main`, dispatch **Portable OSS release** with `operation=bootstrap` and the version:

```sh
gh workflow run portable-release.yml --ref main -f operation=bootstrap -f version=X.Y.Z
```

It builds both native platform images from `main`, publishes the `job-container-X.Y.Z-<commit>` index, signs its
digest with the default-branch workflow identity, and prints the digest in the run summary.

## 3. Pin pull request

On a branch named `release/pin-vX.Y.Z-job-container`, replace the governed job container in
`.github/workflows/steward-task.yml` (`jobs.governed.container.image`) with the printed `IMAGE@sha256:…`, and set
the same digest in `test/workflow-contract.test.ts`. Run `npm run check`.

Then dispatch the non-publishing preflight on that branch:

```sh
gh workflow run portable-release.yml --ref release/pin-vX.Y.Z-job-container -f operation=preflight -f version=X.Y.Z
```

It checks the package, chart and image coordinates, both platform images' version and repository labels, the
bootstrap signature, and that the bootstrapped Dockerfile revision is an ancestor of the branch with no later
Dockerfile change. Link the successful run from the pull request, and merge.

## 4. Tag

Create `vX.Y.Z` on the pin pull request's merge commit, only after CI is green on that exact commit. The
tag-push release workflow then publishes the runner image, the chart and the signed release manifest, promoting
the pinned digest unchanged.

The self-hosted and vendored workflows declare no job container, so they have nothing to pin. A fork follows the
same sequence with its own coordinates; see [Customer rebuild](customer-rebuild.md).
