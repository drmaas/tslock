---
name: tslock-release
description: Admin release workflow for TSLock using GitHub Actions and npm OIDC trusted publishing. Use this skill only when a repository admin explicitly asks to cut or publish a TSLock release, run the Release workflow, merge a release PR, or verify a published release. Do not use it for adding changesets in normal pull requests, preparing unreleased code, or changing release automation unless that automation is blocking an approved release; route workflow defects to tslock-bugfix or tslock-sdd.
---

# TSLock Release

Publishing to npm is irreversible. Run this workflow only when a repository admin explicitly asks for a release. Read [`RELEASE.md`](../../../RELEASE.md) and [`.github/workflows/release.yml`](../../../.github/workflows/release.yml) before acting.

## 1. Confirm scope and preflight

- Confirm the requested bump: `patch`, `minor`, or `major`. If the admin asks for the next release without naming a bump, derive the bump from pending changesets and state the expected version before dispatching.
- Inspect pending changesets:

  ```bash
  find .changeset -maxdepth 1 -type f -name '*.md' ! -name 'README.md' -print
  rg -n '"@tslock/[^"]+": (patch|minor|major)' .changeset/*.md
  ```

  Pending changesets control the bump when present because all `@tslock/*` packages are in a fixed group. The `bump` input only selects the bump when no changeset is pending or when `force_changeset=true`.

- Use `force_changeset=false` for a normal release. Set it to `true` only when the admin wants to force that bump or asks for a breaking release without a major changeset.
- Ensure local `main` is clean and synced:

  ```bash
  git status --short
  git fetch origin
  git switch main
  git pull --ff-only
  ```

- Confirm the GitHub CLI is authenticated with permission to dispatch workflows and merge to `main`. Releases are admin only.
- Confirm `.changeset/config.json` has `"format": false`. The workflow runs `pnpm format` after versioning; Changesets 3.2's auto-formatter fails here because it invokes `@biomejs/biome` directly.
- Do not edit or push release changes by hand. The workflow creates a GitHub-signed release commit.

## 2. Dispatch the Release workflow

Use the requested bump and leave `force_changeset=false` unless it was requested:

```bash
gh workflow run release.yml --ref main -f bump=minor -f force_changeset=false
```

Find the new dispatch run and watch it. Confirm the run URL or creation time matches this dispatch; if it is not listed yet, wait briefly and list again:

```bash
gh run list --workflow release.yml --branch main --event workflow_dispatch --limit 1 \
  --json databaseId,status,conclusion,url,headSha,createdAt
gh run watch <run-id> --exit-status --compact
```

The prepare job verifies `main`, bumps all `@tslock/*` packages in lockstep, pushes branch `release/vX.Y.Z`, opens or updates PR `chore: release vX.Y.Z`, and dispatches CI on that branch. If the run fails, inspect it with `gh run view <run-id> --log-failed`. Fix workflow defects through a normal PR to `main`, then dispatch again. Do not patch the release branch by hand.

## 3. Review the release PR and its CI

Find the PR and capture its head commit:

```bash
gh pr list --base main --state open \
  --json number,title,headRefName,headRefOid,url \
  --jq '.[] | select(.title | startswith("chore: release v"))'
gh pr view <pr-number> --json title,headRefName,headRefOid,mergeStateStatus,url
gh pr diff <pr-number> --name-only
```

Check that:

- the title is `chore: release vX.Y.Z` and the branch is `release/vX.Y.Z`;
- the changed paths are only `packages/*/package.json`, `packages/*/CHANGELOG.md`, and removed `.changeset/*.md` files;
- the new version matches the intended bump.

Wait for the explicitly dispatched CI run on the release branch. Confirm that its `headSha` matches the PR `headRefOid`, and allow a short delay if the run has not appeared yet:

```bash
gh run list --workflow ci.yml --branch release/vX.Y.Z --event workflow_dispatch --limit 5 \
  --json databaseId,headSha,status,conclusion,url,createdAt
gh run watch <ci-run-id> --exit-status --compact
```

Do not merge if CI is missing, still pending, failed, or attached to a different commit. Stop and report if the diff, title, or version is wrong.

## 4. Squash-merge with the release title

Merge only after the PR has been reviewed and CI passed. If the admin asked only to prepare the release, stop and report the PR and CI status. Otherwise squash-merge using the exact title and the reviewed head commit:

```bash
gh pr merge <pr-number> --squash --subject "chore: release vX.Y.Z" \
  --match-head-commit <head-oid> --delete-branch
```

Do not use `--admin` to bypass branch rules. The publish job publishes only when the merged commit subject starts with `chore: release vX.Y.Z`.

Confirm the merge commit on `main`:

```bash
git fetch origin
git log origin/main -1 --oneline
```

## 5. Wait for publish and verify the release

Find the push-triggered Release run whose `headSha` matches the release merge commit, then watch it:

```bash
gh run list --workflow release.yml --branch main --event push --limit 5 \
  --json databaseId,headSha,status,conclusion,url,createdAt
gh run watch <publish-run-id> --exit-status --compact
```

The publish job publishes all `@tslock/*` packages to npm over OIDC, creates tag `vX.Y.Z`, and creates the GitHub Release. Confirm the run log lists every workspace package under `Successfully published:`.

Verify the tag, GitHub Release, and npm visibility:

```bash
VERSION=X.Y.Z
git ls-remote --tags origin "refs/tags/v${VERSION}"
gh release view "v${VERSION}" --json tagName,isDraft,isPrerelease,publishedAt,url
npm view "@tslock/core@${VERSION}" version --prefer-online
npm view "@tslock/hono@${VERSION}" version --prefer-online
npm view @tslock/core dist-tags --json --prefer-online
```

Confirm the tag SHA matches the release merge commit, the GitHub Release is not a draft or prerelease, and `dist-tags.latest` is `${VERSION}`.

Registry metadata can lag about a minute after the publish log reports success. If the version or `latest` dist-tag is initially missing, retry for up to two minutes before treating the publish as failed:

```bash
for attempt in $(seq 1 24); do
  if [ "$(npm view "@tslock/core@${VERSION}" version --prefer-online 2>/dev/null)" = "${VERSION}" ]; then break; fi
  sleep 5
done
```

If publish succeeded but the tag or GitHub Release is missing, rerun the failed publish run with `gh run rerun <publish-run-id> --failed`. The workflow detects that the version is already on npm and only ensures the tag and GitHub Release. If publish failed partway through, check npm for partially published packages before rerunning.

## 6. Report

Report the version, bump source, PR and CI links, publish run link, npm `latest` status, tag, and GitHub Release URL. Mention any registry lag, manual retry, or remaining limitation.

## Guardrails

- Never use the emergency local publish path in `RELEASE.md` unless OIDC publishing is broken and an admin explicitly approves it. It still requires interactive `npm login` and 2FA, with no committed or long-lived tokens.
- Do not trigger a release to test the workflow. Validate workflow changes with local checks or a dry run where possible.
