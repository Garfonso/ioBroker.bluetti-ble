# Project notes for Claude

## Commit workflow

- **One commit per feature or fix.** Keep commits small and focused; do not batch
  unrelated changes.
- A commit does **not** need to build or run successfully on its own — work in
  progress is fine to commit.
- **Before committing:** run `npm run lint` (Oxlint + an Oxfmt format check) and
  clean up all errors and warnings - `npx oxlint --fix` and `npm run format` fix
  most of them - then run the tests (`npm run test:ts` and `npm run test:package`;
  also `npm run check` for types).
- Use [Conventional Commits](https://www.conventionalcommits.org/) style subjects
  (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`).

## Admin UI

- **`admin/jsonConfig.json` is schema-checked by `npm run test:package`** - the
  test is called "Check JSON config file" and downloads the schema from
  [ioBroker/json-config](https://github.com/ioBroker/json-config/blob/main/schemas/jsonConfig.json)
  (`@iobroker/testing` 6.3.5, `tests/packageFiles`). The repo checker validates the
  same file against the same schema (`W5513`/`W5515`). So a wrong `type` or a
  misspelled property fails locally already - no extra step needed. The check
  downloads the schema, so it needs network; `ignoreJsonConfigValidation: true`
  would turn it off, and we do not set it.
  The schema sets `additionalProperties: false` per item type, so it catches
  unknown keys as well as unknown types - verified by feeding it a deliberately
  broken copy. To see the errors without the whole suite:
  ```bash
  curl -sfLO https://raw.githubusercontent.com/ioBroker/json-config/main/schemas/jsonConfig.json
  npx -y ajv-cli@5 validate -s jsonConfig.json -d admin/jsonConfig.json --strict=false
  ```

  Every label and help text needs an entry in **all 11** `admin/i18n/*.json`
  files, and no value may be identical to the English one: the repository check
  reads that as an untranslated copy. Where a word is genuinely the same in that
  language, reword it (nl "Rechtstreeks", fr "Liaison directe").

## Releasing

- Run the ioBroker repo checker periodically and **before every release**; fix
  all reported errors:
  ```bash
  OWN_GITHUB_TOKEN="$(gh auth token)" \
    npx @iobroker/repochecker@latest https://github.com/Garfonso/ioBroker.bluetti-ble/ --local
  ```
  It queries the GitHub API, so it needs network access and a pushed `main`.
  **Always pass the token**: the variable is `OWN_GITHUB_TOKEN` (not
  `GITHUB_TOKEN`). Without it the checker runs unauthenticated, cannot download
  workflow job logs and reports phantom `W3039`/`W3050`/`W3052` warnings; after
  a few runs the anonymous rate limit (60/h) turns those into a `403`
  `E9999 GLOBAL ERROR`.

- **Pre-fill the release news** in `io-package.json` before running
  `npm run release <bump>`, under the key of the *upcoming* version (e.g.
  `"0.2.1"`), translated into all 11 languages. The release-script iobroker
  plugin then logs "current news is already in io-package.json, not changing
  it" and does **not** call the online translator
  (`translator.iobroker.in`/DeepL), which would otherwise abort the release
  with `cli.fatal` when unreachable.
  Do **not** use the plugin's `"NEXT"` shortcut: since `@iobroker/testing` 6
  validates `io-package.json` against the js-controller schema, which allows
  only semver keys, a committed `NEXT` fails `npm run test:package` with
  `/common/news: must NOT have additional properties "NEXT"`.
  Side effect: until that version is on npm, the repo checker reports `E2004`
  ("version listed at common.news does not exist at NPM") - that resolves
  itself with the release.

- **Keep the required versions in sync** whenever one of them is bumped. The
  adapter review checklist wants the minimum node.js version documented in the
  README, so these three must always agree:
  - `package.json` -> `engines.node`
  - `io-package.json` -> `common.dependencies` (`js-controller`) and
    `common.globalDependencies` (`admin`)
  - `README.md` -> first bullet of the "Requirements" section

## Module system: stay CommonJS — do NOT migrate to ESM

The package is CommonJS (no `"type": "module"`), `tsconfig` uses
`module: node18` with `moduleResolution: nodenext` (extending `@tsconfig/node22`).
Because the package is CommonJS, nodenext resolves our `.ts` files with
`require()` semantics, so relative imports need **no** `.js` extension.
**Keep it that way.** A full ESM migration was attempted (2026-06-15) and
**proven to break the adapter in production** — `npm run test:integration`
failed where CommonJS passed.

Why (so it can be re-explained):

- An adapter installed normally lives under `node_modules/iobroker.<name>/`.
- js-controller runs a `.ts` main by forking it with `-r @alcalzone/esbuild-register`
  (see `getDefaultNodeArgs` in `@iobroker/js-controller-common-db`). That is a
  **CommonJS `require` hook** — it transpiles `.ts` only when loaded via `require()`.
- A CommonJS adapter is `require()`d → the hook transpiles it → it starts. ✅
- An ESM adapter (`"type": "module"`) is loaded via Node's `import`, which the
  `-r` require hook does NOT intercept. Node then falls back to its **native type
  stripping**, which **refuses any `.ts` under `node_modules`** →
  `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` → the adapter process exits 1. ❌
- `@alcalzone/esbuild-register` ships **no ESM loader**, so there is no drop-in fix
  on our side. ESM TS adapters would require js-controller to register an ESM
  loader (`--import`/`register()`), which it currently does not.

Consequences:
- The runtime constraint is about the **module format**, not the TypeScript
  version. TypeScript 7 removed the classic `node`/node10 resolution
  (`error TS5108`), which is why the tsconfig moved to `node18`/`nodenext`
  (2026-12-28). That keeps CommonJS output and was verified with
  `npm run test:integration` against js-controller 8.0.3-alpha.5.
- The local TS runner is irrelevant to production — **production does not use
  ts-node or tsx** (it uses esbuild-register). `tsx` is only our test/dev runner;
  it replaced `ts-node`, which cannot work with TypeScript 7 (no classic
  compiler API any more).

## Dependency: `node-ble` is an alias to a fork

`package.json` pulls the BLE library as

```json
"node-ble": "npm:@naugehyde/node-ble@^1.13.5"
```

The alias keeps the import specifier `node-ble`, so `src/lib/bluetoothClient.ts`
imports it unchanged. **Do not "clean this up"** to a plain `node-ble`
dependency.

Why: upstream `node-ble` -> `dbus-next@0.10.2` declares `usocket` as an
*optionalDependency*, and `usocket@0.3.0` lists `node-gyp: ^7.1.2` in its
regular `dependencies` (node-gyp is a build tool and does not belong there).
Consequences on a user's machine:

- **`npm rebuild` / `iobroker rebuild` breaks.** npm prefers the nested
  node-gyp 7 over the system one (12.x), and node-gyp 7 cannot build with a
  modern Python - `distutils` was removed in 3.12. Users had to add a manual
  `overrides` entry to get rebuilds working again.
- node-gyp 7 drags in `request@2.88.2` (deprecated since 2020) and with it
  3 critical + several further advisories.

`usocket` is never used by this adapter: `node-ble` calls `systemBus()` without
options, so `negotiateUnixFd` is false and the bus address is
`unix:path=/var/run/dbus/system_bus_socket`. `dbus-next` takes the `params.path`
branch, `require('usocket')` throws (no bindings built) and it falls back to
`net.createConnection()`. So the whole subtree is dead weight that only breaks
installs.

The fork differs from upstream 1.13.0 in exactly two things: three
`require('dbus-next')` changed to `require('@jellybrick/dbus-next')`, and an
added `Adapter.setPowered()`. `@jellybrick/dbus-next` drops `usocket`
altogether and ships `xml2js ^0.6.2` (upstream pins the vulnerable `^0.4.17`).
Effect: the `node-ble` subtree goes from **122 to 17 packages**, and
`npm audit --omit=dev` from **16 to 4** findings - the remaining 4 are
`node-forge` via `@iobroker/adapter-core` and not ours to fix.

**`overrides` is not a fix here.** npm honours `overrides` only in the *root*
package.json. Ours is ignored as soon as the adapter is installed as a
dependency under `/opt/iobroker`, so it would clean up this repo and CI while
leaving every user's install broken.

Bonus: unlike upstream 1.13.0 the fork ships its own type declarations
(`node_modules/node-ble/src/index.d.ts`), so the hand-written
`src/lib/node-ble.d.ts` was dropped. Keeping both was a trap - an ambient
`declare module 'node-ble'` wins in a full `tsc` run, while the TS test runner
resolves the shipped ones, so `npm run check` and `npm run test:ts` disagreed
about the type.
Two signatures in the shipped types are wrong (`readValue(offset?: number)` and
`isConnected(): Promise<string>`); we do not use either, but check before
reaching for them.

Switch back when upstream fixes it: issue
[chrvadala/node-ble#64](https://github.com/chrvadala/node-ble/issues/64) has
been open since 2024-01-31 and the last upstream code commit is 2025-01-19, so
do not hold the release for it. Should `node-ble` ever ship without `usocket`,
drop the alias and verify with `npm ls node-gyp`.

## Code style

- **Keep `type` and value specifiers in separate import statements:**
  `import { Foo } from './x';` + `import type { Bar } from './x';`, not
  `import { Foo, type Bar } from './x'`.
  This used to be a hard requirement because the ts-node setup could not parse
  the inline form. Since the move to Oxlint/tsx (2026-12-28) that is no longer
  true - it was measured, with an inline `type` specifier in a module that
  `src/main.ts` pulls in: `npm run test:ts` passes under tsx and
  `npm run test:integration` passes under esbuild-register, which is the
  production loader. So the split is now a **style** rule for consistency with
  the existing code, not a technical one.

## Environment quirks

- Repo lives on a VirtualBox `vboxsf` shared folder (no symlinks, root-owned):
  - `npm install` must use `--no-bin-links`.
  - Side effect: a newly installed package gets **no wrapper in
    `node_modules/.bin`**, so its CLI is "command not found" even though the
    package is there (hit after bumping `@iobroker/testing` to 6: `mocha:
    command not found`). A manual `ln -s` into `.bin` does work, so relink by
    hand, e.g. `ln -s ../mocha/bin/mocha.js node_modules/.bin/mocha`. CI is
    unaffected (`npm ci` there links normally). The ox-config toolchain needs
    these, run from `node_modules/.bin`:
    ```bash
    ln -sf ../typescript/bin/tsc tsc
    ln -sf ../oxlint/bin/oxlint oxlint
    ln -sf ../oxfmt/bin/oxfmt oxfmt
    ln -sf ../oxlint-tsgolint/bin/tsgolint.js tsgolint
    ln -sf ../tsx/dist/cli.mjs tsx
    ```
  - git has `core.fileMode false` set locally to avoid spurious exec-bit diffs.
- Local npm is 12.x, which **does not run dependency install scripts**. That
  used to break `npm run test:integration` for every adapter, because the
  harness dir `/tmp/test-iobroker.bluetti-ble` never got js-controller's
  `setup first` (no `iobroker-data/`) nor esbuild's binary. `@iobroker/testing`
  handles both since 6.3.5, so **no manual workaround is needed any more** - do
  not re-add one. If the old symptoms (`iobroker-data/iobroker.json: ENOENT`,
  `esbuild: Failed to install correctly`) ever come back, check the installed
  testing version first:
  - 6.3.1 lists js-controller and esbuild in `allowScripts`,
  - 6.3.2 replaced `@alcalzone/esbuild-register` with `tsx` for TS adapters,
  - 6.3.4 calls `setup first` itself (js-controller 8 dropped its install
    script), and 6.3.5 picks js-controller 7.2.5 on Node.js < 22.22.2, where
    the js-controller 8 dev build fails `engine-strict`.

  Delete the harness dir before testing a dependency bump; otherwise the run
  reuses the previously installed js-controller and tsx.

## Project

ioBroker adapter for Bluetti power stations. TypeScript port of the BLE/MODBUS
protocol from [bluetti_mqtt](https://github.com/warhammerkid/bluetti_mqtt).
Runs TS directly, no build step: js-controller transpiles via
`@alcalzone/esbuild-register` (CommonJS); our local tests/dev use `tsx`.
Lint and format come from `@iobroker/ox-config` (Oxlint + Oxfmt), which also
provides the TypeScript used by `npm run check`.
BLE via `node-ble` (BlueZ/D-Bus). One device per adapter instance. See
`src/lib/` for the protocol layer. See the module-system note above before
touching `tsconfig`/`package.json` module settings.
