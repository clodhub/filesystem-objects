# Filesystem object storage instructions

## For the agent
Use for server-side object storage on writable local disk. Connect object-storage and preserve its declared data directory. Do not select it for an ephemeral server filesystem without an approved persistence arrangement.

- Select package `pkg:clod/com.clodhub/filesystem-objects` version `0.1.0`.
- No installer settings.
- Connect the provided `object-storage` (com.clodhub/object-storage 1.0.0) to the consumer that needs it.
- No accounts or keys are needed.

## For the developer
Keep the data directory on durable local storage and back it up. Use simulate:true for network-free trials. Existing directory links and object-file links are refused; concurrent hostile filesystem changes are outside the verified contract.

## How to check
From the component directory:

- `node --test tests/storage.test.ts` (storage, required-local; tools: node 26.5)
- `python3 -m clod review <digest> --store STORE --policy POLICY --trusted --allow-network` runs the packaged checks.
