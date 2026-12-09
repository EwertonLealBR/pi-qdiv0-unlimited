# PI WEB virtual-model fallback — rollback

The alias fallback (v1.8.1) exists because PI WEB rejects
`pi.registerVirtualModel` by policy (upstream: jmfederico/pi-web#549).
When PI WEB ships support for virtual models, undo it with the steps
below — nothing else in the package depends on it.

## What to revert, file by file

1. **`src/index.ts`** — in `registerProviderCompat`, restore the plain
   factory call:

   ```ts
   native = await createQdiv0CompatibleProvider(config);
   ```

   (remove the `shortIdAliases: isPiWebHost()` argument, its comment
   block, and the `import { isPiWebHost } from "./pi-web-host.ts";`
   import).

2. **Delete `src/pi-web-host.ts`** — the `PI_WEB_SESSION` marker reader.
   No other module imports it once step 1 is done
   (`rg -l "pi-web-host" src/ test/` must return nothing).

3. **`src/virtual-models.ts`** — remove the `isPiWebHost()` import and
   the PI WEB branch at the top of `registerQdiv0VirtualModels`
   (the `if (isPiWebHost()) { console.warn(...); return 0; }` block, and
   its doc-bullet about PI WEB). `qdiv0AliasModels`/`aliasIdOf` may stay
   or go; nothing outside this file and the fallback tests uses them
   (`rg -l "qdiv0AliasModels|aliasIdOf" src/ test/`).

4. **`src/provider-factory.ts`** — three edits:
   - remove the `shortIdAliases?: boolean;` option from
     `Qdiv0CompatibleProviderOptions`;
   - remove the `aliasIdOf` field from `ServedSetDeps` and restore
     `DEFAULT_SERVED_SET_DEPS` to `{ attributionEnabled: providerAttributionEnabled }`;
   - in `createServedSetComposer`, drop the alias stage after the
     `composed` line (restore `return composed;` semantics: when
     `deps.aliasIdOf` is gone the composer returns `composed`
     unconditionally), delete `withAliasRows`, the `aliasIdOf` import,
     and pass no third argument to `withStaleCatalogOverlay`.
   - in `createQdiv0CompatibleProvider`, remove the `servedSetDeps`
     construction and the third argument of `withStaleCatalogOverlay`;
   - in `filterModels`, restore the plain filter:
     `return current ? models.filter((model) => current.has(model.id)) : models;`
     and remove the `QDIV0_VIRTUAL_MODEL_IDS` import.

5. **`src/fetch-models.ts`** — remove the optional `aliases` parameter
   from `mergeLiveWithGenerated` and its appending block (the
   `if (aliases.length > 0) { ... }` loop); restore the original
   doc comment. `resolveCatalog` never passed it — callers need no
   change.

6. **`test/pi-web-alias-fallback.test.ts`** — delete the file.

7. **`test/qdiv0-virtual-models.test.ts`** — remove the
   `beforeEach`/`afterEach` `PI_WEB_SESSION` pin and the explanatory
   comment above `savedPiWebSession` (keep everything else; the pin is
   harmless but meaningless once the dispatch is gone).

8. **Ledger row** — in the unit's `path-protection-records@1` block
   (docs/fix/qdiv0-port/decisions.md), append a `justification` row with
   authority `execute-phase` for
   `test/pi-web-alias-fallback.test.ts` (delete) and
   `test/qdiv0-virtual-models.test.ts` (modify), citing this document.

## Docs and metadata

- `CHANGELOG.md`: fold the `[1.8.1]` entry away (or note the revert).
- `README.md` / `README.es.md`: delete the "**PI WEB fallback.**" /
  "**Fallback PI WEB.**" paragraph after the short-ids table, restore
  the `src/virtual-models.ts` architecture bullet, and set the version
  badge back.
- `package.json`: bump the version (never reuse 1.8.1).

## Gate

```bash
bun test        # 575 → 563 tests, 0 fail
bun run typecheck
```

The count drops by the twelve cases of
`test/pi-web-alias-fallback.test.ts`.
