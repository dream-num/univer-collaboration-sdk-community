# Univer Collaboration SDK Community Guide

This file applies to the whole repository.

## What this repository is

This repository is the published, read-only copy of the open-source part of the Univer Collaboration
SDK. The packages under `packages/*` and `testkits/*` are developed in the Univer Collaboration SDK
repository, in its `packages-community/*` and `testkits-community/*` directories, next to the
closed-source Service and Endpoint packages. Whenever a public release is promoted to npm, the SDK's
sync workflow replaces `packages/*` and `testkits/*` here with that release's source on a
`sync/<version>` branch and opens a pull request against the target branch:

- `main`: the only long-lived branch, tracking public stable releases (`X.Y.Z`)
- `next`: an ephemeral prerelease branch (`X.Y.Z-alpha.*`, `X.Y.Z-beta.*`, `X.Y.Z-rc.*`) created
  automatically from `main` on the first public prerelease of a cycle and deleted automatically once
  the corresponding stable release merges into `main`

Both `main` and `next` (when present) enforce CI status checks and linear history; sync updates
land via pull requests rather than direct pushes.

Consequences:

- Do not edit anything under `packages/*` or `testkits/*` here; the next sync overwrites it. Propose
  the change through an issue or pull request instead, see `CONTRIBUTING.md`.
- The root files are maintained on `main`: `README.md`, `README.zh-CN.md`, `AGENTS.md`,
  `CONTRIBUTING.md`, `LICENSE`, `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json` and
  `.github/`. Because `next` is created from `main` at the start of each prerelease cycle, root-file
  updates (such as adding a new package row to `README.md`) land on `main` first; only if a new
  package is added mid-cycle while `next` already exists should the same root-file update also be
  applied to `next`.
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
