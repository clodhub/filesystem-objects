import { createObjectStorage } from "../implementation/server/index.ts";

const store = createObjectStorage({ simulate: true });
await store.put("examples/note.txt", new TextEncoder().encode("Example note"), { contentType: "text/plain", metadata: { language: "en" } });
console.log(await store.head("examples/note.txt"));
for await (const record of store.exportObjects()) console.log(record);
await store.close();
