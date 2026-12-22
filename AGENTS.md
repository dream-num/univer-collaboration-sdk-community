# Univer Collaboration SDK Community Guide

This file applies to the whole repository.

## What this repository is

This repository is the published, read-only copy of the open-source part of the Univer Collaboration
SDK. The packages under `packages/*` and `testkits/*` are developed in the Univer Collaboration SDK
repository, in its `packages-community/*` and `testkits-community/*` directories, next to the
closed-source Service and Endpoint packages. Whenever a public release is promoted to npm, the SDK's
sync workflow replaces `packages/*` and `testkits/*` here with that release's source on a
`sync/<version>` branch and opens a pull request against the target branch:

- `main`: stable releases (`X.Y.Z`)
- `next`: public prereleases (`X.Y.Z-alpha.*`, `X.Y.Z-beta.*`, `X.Y.Z-rc.*`)

Both `main` and `next` are protected and only receive merges that passed CI; nothing is pushed to
either branch directly.

Consequences:

- Do not edit anything under `packages/*` or `testkits/*` here; the next sync overwrites it. Propose
  the change through an issue or pull request instead, see `CONTRIBUTING.md`.
- The root files are maintained here: `README.md`, `README.zh-CN.md`, `AGENTS.md`, `CONTRIBUTING.md`,
  `LICENSE`, `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json` and `.github/`. Because
  `main` and `next` enforce linear history and evolve independently, root-file updates (such as
  adding a new package row to `README.md` before a sync) must be applied to whichever branch will
  receive that release (`next` before a prerelease, `main` before a stable release).
- Package names and versions match the SDK: every promoted SDK release has a matching state of
  `main` (stable) or `next` (prerelease) with the same version in every manifest. Closed-source SDK
  packages and `@univerjs/protocol` are exact version dependencies installed from the public npm
  registry; this repository never carries an `.npmrc`, so `pnpm install` here is the same install a
  user does.

## Repository layout

- `packages/*` holds every published package in a flat list, named after the SDK convention
  `collaboration-<domain>-<kind>-<backend>`, for example `collaboration-database-sqlite` and
  `collaboration-file-blob-s3`.
- `testkits/*` holds the contract tests of each SPI, named `collaboration-<domain>-<kind>-testkit`.
  They are private workspace packages: their source is public here, but they are not published to
  npm.
- Domains are grouped only in the package table of `README.md`.

## Verification

`pnpm install`, `pnpm check` and `pnpm test` must pass on `main` after every sync; CI runs them on
Node.js 22 and 24 with a PostgreSQL service. The testkit of an SPI is its single acceptance
criterion: `test/contract.test.mts` of every implementing package runs it.
