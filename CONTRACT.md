# Filesystem object storage component

## Purpose and facilities
Stores object bytes, content types and metadata in local files. Each replacement writes a complete temporary envelope before renaming it over the previous object. The object class supplies bounded input, listing, deletion and streamed export/import.

Facilities: `object-storage` (Filesystem-backed objects).

## User inputs
No installation settings. createObjectStorage accepts simulate:true or an owner-supplied directory. The default directory is data beside the installed server folder.

## Artefacts and dependencies
`component.json` maps every `implementation/` source into `components/filesystem-objects/`:

- `implementation/server/common.ts` -> `components/filesystem-objects/server/common.ts`
- `implementation/server/index.ts` -> `components/filesystem-objects/server/index.ts`

Dependencies: none.
`tools.lock.json` pins verification tools: node 26.5. Licence: `Apache-2.0` (`LICENCE`, `NOTICE`).

## Provided interfaces
- `interfaces/object-storage.json` defines `object-storage` (com.clodhub/object-storage) version 1.0.0.

## Required interfaces
None.

## Integration
Use createObjectStorage from server/index.ts. The returned handle provides put, get, head, delete, list, exportObjects, importObjects and close. Keys never become filesystem paths: each key selects a digest-named envelope. Caller inputs and returned data are copied.

## Visual definition and connected examples
`visual/definition.json` maps its ports to the provided and required interfaces. `visual/examples/connected.json` connects the component to an illustrative application consumer. Both image formats and a text description are retained under `visual/output/`.

## Infrastructure
Needs writable local storage. The default data folder is declared runtime storage and survives application updates. A custom directory is supplied by the application owner; it does not authorize additional installer exclusions.

## Verification
Ten tests cover real local files, simulated storage, copied inputs, replacement, empty and maximum-sized objects, pagination, export/import, corrupt data, links and closure. Execution is verified on macOS; Windows and Linux execution remain unverified.

- `node --test tests/storage.test.ts` (storage, required-local; tools: node 26.5)

## Scenarios and presentation
An application keeps example attachments locally, then streams its objects into another class provider.

## Updates and removal
Owned code updates independently from the declared data directory. Export and verify imported objects before changing providers. Imports can be partial; concurrent exports are not snapshots.
