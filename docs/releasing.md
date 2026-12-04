# Releasing DS9

A release is a tag. Pushing `v<version>` runs `.github/workflows/release.yml`.
It has two jobs.

The build job can only read the repo. It:

1. checks the tag matches the version in `package.json`, and that the version
   is plain digits and dots,
2. runs the typecheck and the unit tests,
3. builds `ds9-<version>.tar.gz` with `scripts/release-tarball` and checks that
   its `bin/ds9 version` and `bin/ds9 --help` run,
4. hands the tarball to the publish job.

The publish job can write releases, and runs no npm. It:

5. makes the GitHub release `v<version>` with the tarball,
6. renders `Formula/ds9.rb` with `scripts/render-formula` and pushes it to
   `dgoings/homebrew-tap`.

Then `brew upgrade ds9` gets the new version.

## Cut a release

1. Bump the version in `package.json` and `package-lock.json`, on `main`:

   ```sh
   npm version 0.2.0 --no-git-tag-version
   git commit -am "Release 0.2.0"
   git push origin main
   ```

2. Tag that commit and push the tag:

   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. Watch the run in the repo's Actions tab, or with `gh run watch`.

Versions are plain `1.2.3`. The release fails before anything is published
if the tag and `package.json` differ, or if the version is not plain, like
`0.2.0-rc1`.

To run it again, for example after adding the tap token, rerun the workflow
in Actions. If the release already has its tarball, a rerun keeps that one and
renders the formula from it, so the sha256 in the tap stays right. Only a
release without its tarball gets the new build.

Push one tag at a time, and wait for its run to finish. Publish jobs share
one queue, since each pushes to the tap. If a second tag is pushed while one
waits, GitHub cancels the waiting one. Rerun a cancelled run.

## Try the tarball before you tag

```sh
scripts/release-tarball /tmp/ds9-release
scripts/render-formula 0.2.0 /tmp/ds9-release/ds9-0.2.0.tar.gz /tmp/ds9-release/ds9.rb
```

The tarball holds what is committed at `HEAD`, not edits you haven't
committed. `brew style /tmp/ds9-release/ds9.rb` checks the formula's style.

## The tap token (once)

The workflow pushes to `dgoings/homebrew-tap` with the repo secret
`HOMEBREW_TAP_TOKEN`. To make it:

1. On GitHub, make a fine-grained personal access token. Give it access to
   `dgoings/homebrew-tap` only, with **Contents: Read and write**.
2. Add it to `dgoings/ds9` as a repository secret named `HOMEBREW_TAP_TOKEN`:

   ```sh
   gh secret set HOMEBREW_TAP_TOKEN --repo dgoings/ds9
   ```

   It asks for the token, so it never lands in your shell history.

Without the secret the release still publishes. The run warns that the
formula wasn't updated, and its summary has the rendered formula to copy into
the tap by hand. When the token expires, make a new one and set the secret
again.
