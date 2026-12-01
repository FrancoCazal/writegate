# Releasing

How a version of writegate goes from `main` to npm. 0.5.1, the first release on npm, went this
way on 2026-12-01.

The package is unscoped and public, and the npm account that owns it has two-factor
authentication on, so every publish asks for it. There is no CI release yet: a person publishes
from a clone.

## 1. Prepare the version

1. Set the version without a tag, so the tag can go on the commit that holds the docs too:

   ```bash
   npm version 0.6.0 --no-git-tag-version
   ```

2. Say it where the repository states it: the status line at the top of the README, a "Done in"
   section in [`roadmap.md`](roadmap.md), and [`setup.md`](setup.md) if installing changes.

## 2. Check

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run bench
```

Then look at what would be published:

```bash
npm publish --dry-run
```

The tarball holds `dist`, the README, the license and `package.json`, about 43 files and 53 kB
for 0.5.1. If npm says it "auto-corrected some errors" in `package.json`, run `npm pkg fix` and
commit the change: it means the published `package.json` would differ from the one in git.

## 3. Commit and tag

```bash
git commit -am "chore: writegate 0.6.0"
git tag v0.6.0
```

Tags are lightweight (`v0.5`, `v0.5.1`), so `git push --follow-tags` does not push them; push the
tag by name in step 5.

## 4. Publish

```bash
npm whoami        # if it fails: npm login
npm publish       # asks for two-factor authentication
```

npm scans every new version for malware before it can be installed. That usually takes a few
minutes and can take longer. Until it finishes, `npm view writegate version` shows the previous
version; on the first publish of the package it showed `0.0.0-stage`, a placeholder npm puts up
while the real version is processed. Wait until it shows the new version:

```bash
npm view writegate version
```

## 5. Push

Push after the version is live, so GitHub never says "on npm" before it is:

```bash
git push origin main v0.6.0
```

## If something is wrong

A version can be unpublished only within 72 hours of publishing, and its number can never be used
again, even after unpublishing. Fix forward: publish the next patch version.

## Not set up yet

- **Publishing from CI** with trusted publishing (OIDC), so no token lives anywhere.
- **Staged publishing** (`npm stage publish`, then `npm stage approve` with two-factor
  authentication), which needs npm 11.15 or later.

Both would replace step 4; the rest stays.
