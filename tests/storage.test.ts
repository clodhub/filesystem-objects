import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createObjectStorage, MAX_OBJECT_BYTES, ObjectStorageError } from "../implementation/server/index.ts";

const bytes = (value: string) => new TextEncoder().encode(value);
const digest = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const storedName = (name: string) => digest(bytes(name)) + ".json";
const code = (expected: string) => (error: unknown) => error instanceof ObjectStorageError && error.code === expected;

function fixture(t: { after: (callback: () => void) => void }) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "filesystem-objects-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "store");
  return { root, directory, store: createObjectStorage({ directory }) };
}

test("the common bootstrap context is accepted without identifying the provider", async () => {
  const store = createObjectStorage({ simulate: true, directory: "/example/unused",
    env: { EXAMPLE: "value", OPTIONAL: undefined } });
  assert.equal(store.mode, "simulated");
  await store.close();
  for (const options of [{ directory: "" }, { directory: null }, { env: null }, { env: [] }, { env: { EXAMPLE: 1 } }]) {
    assert.throws(() => createObjectStorage({ ...options, simulate: true } as any), code("INVALID_INPUT"));
  }
});

for (const simulated of [false, true]) {
  test(`bytes, metadata, copies and replacement work in ${simulated ? "simulated" : "filesystem"} mode`, async t => {
    const { directory, store: filesystem } = fixture(t);
    const store = simulated ? createObjectStorage({ simulate: true }) : filesystem;
    const body = Uint8Array.of(0, 255, 17, 128);
    const metadata = { purpose: "Example attachment", author: "José" };
    const pending = store.put("examples/attachment.bin", body, { contentType: "application/octet-stream", metadata });
    body[0] = 99;
    metadata.author = "Changed";
    const head = await pending;
    assert.deepEqual(head, {
      key: "examples/attachment.bin", size: 4, digest: digest(Uint8Array.of(0, 255, 17, 128)),
      contentType: "application/octet-stream", metadata: { author: "José", purpose: "Example attachment" },
    });
    head.metadata.author = "Changed again";
    const got = (await store.get(head.key))!;
    assert.deepEqual(got.body, Uint8Array.of(0, 255, 17, 128));
    got.body[0] = 42;
    got.metadata.author = "Changed from a read";
    assert.equal((await store.head(head.key))?.metadata.author, "José");
    assert.equal((await store.get(head.key))?.body[0], 0);
    await store.put(head.key, bytes("Replacement"), { contentType: "text/plain; charset=utf-8", metadata: { revision: "two" } });
    assert.equal(new TextDecoder().decode((await store.get(head.key))!.body), "Replacement");
    assert.deepEqual((await store.head(head.key))?.metadata, { revision: "two" });
    if (!simulated) {
      const reopened = createObjectStorage({ directory });
      assert.equal(new TextDecoder().decode((await reopened.get(head.key))!.body), "Replacement");
      assert.deepEqual(readdirSync(directory), [storedName(head.key)]);
    }
  });
}

test("missing objects and repeated deletion have the same meaning after reopening", async t => {
  const { directory, store } = fixture(t);
  assert.equal(await store.get("missing"), null);
  assert.equal(await store.head("missing"), null);
  await store.delete("missing");
  await store.put("empty", new Uint8Array());
  assert.equal((await store.get("empty"))?.size, 0);
  await store.delete("empty");
  await store.delete("empty");
  assert.equal(await createObjectStorage({ directory }).get("empty"), null);
});

test("prefix listing uses bounded pages and byte-sorted keys with prefix-bound cursors", async t => {
  const { store } = fixture(t);
  const names = ["folder/z", "folder/é", "folder/\ue000", "folder/𐐀", "other/item"];
  for (const name of [...names].reverse()) await store.put(name, bytes(name));
  const first = await store.list({ prefix: "folder/", limit: 2 });
  assert.deepEqual(first.keys, names.slice(0, 2));
  assert.ok(first.cursor);
  const last = await store.list({ prefix: "folder/", limit: 2, cursor: first.cursor! });
  assert.deepEqual(last.keys, names.slice(2, 4));
  assert.equal(last.cursor, null);
  await assert.rejects(store.list({ prefix: "other/", cursor: first.cursor! }), code("INVALID_INPUT"));
  for (const options of [{ limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { prefix: "../" }, { cursor: "invalid" }]) {
    await assert.rejects(store.list(options), code("INVALID_INPUT"));
  }
});

test("exports move bytes and metadata between the filesystem and a fresh simulated provider", async t => {
  const { store } = fixture(t);
  await store.put("example/a.txt", bytes("Example text"), { contentType: "text/plain", metadata: { language: "en" } });
  await store.put("example/empty", new Uint8Array());
  const exported = [];
  for await (const record of store.exportObjects()) exported.push(record);
  assert.equal(exported.length, 2);
  assert.equal(exported[0].format, 1);
  const other = createObjectStorage({ simulate: true });
  assert.deepEqual(await other.importObjects(exported), { objects: 2, bytes: 12 });
  for (const record of exported) assert.deepEqual(await other.get(record.key), await store.get(record.key));
  const second = fixture(t).store;
  assert.deepEqual(await second.importObjects(other.exportObjects()), { objects: 2, bytes: 12 });
  assert.deepEqual(await second.get("example/a.txt"), await store.get("example/a.txt"));
  await assert.rejects(second.importObjects([{ ...exported[0], digest: "0".repeat(64) }]), code("INVALID_INPUT"));
});

test("invalid inputs do not change existing objects", async t => {
  const { store } = fixture(t);
  await store.put("kept", bytes("Keep"));
  for (const name of ["", "../secret", "/secret", "a//b", "a/../b", "a\\b", "nul\0name", "\ud800", "x".repeat(1025)]) {
    await assert.rejects(store.put(name, bytes("x")), code("INVALID_INPUT"));
    await assert.rejects(store.get(name), code("INVALID_INPUT"));
    await assert.rejects(store.delete(name), code("INVALID_INPUT"));
  }
  for (const options of [{ contentType: "text/plain\r\nOther: value" }, { metadata: { Upper: "value" } },
    { metadata: { key: "x".repeat(513) } }, { metadata: { key: "\0" } }, { unknown: true }]) {
    await assert.rejects(store.put("kept", bytes("Changed"), options as any), code("INVALID_INPUT"));
  }
  await assert.rejects(store.put("kept", new Uint8Array(MAX_OBJECT_BYTES + 1)), code("INVALID_INPUT"));
  assert.equal(new TextDecoder().decode((await store.get("kept"))!.body), "Keep");
});

test("the largest supported object can be stored, exported and imported", async t => {
  const { store } = fixture(t);
  const body = new Uint8Array(MAX_OBJECT_BYTES);
  body[0] = 1;
  body[body.length - 1] = 255;
  const head = await store.put("large", body);
  assert.equal(head.size, MAX_OBJECT_BYTES);
  const other = createObjectStorage({ simulate: true });
  assert.deepEqual(await other.importObjects(store.exportObjects()), { objects: 1, bytes: MAX_OBJECT_BYTES });
  assert.deepEqual((await other.get("large"))!.body, body);
});

test("redirected roots and redirected object files are refused without changing their targets", async t => {
  const { root, directory, store } = fixture(t);
  await store.put("kept", bytes("Keep"));
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "Outside");
  const object = join(directory, storedName("kept"));
  rmSync(object);
  symlinkSync(outside, object);
  await assert.rejects(store.get("kept"), code("CORRUPT_OBJECT"));
  await assert.rejects(store.put("kept", bytes("Changed")), code("IO_ERROR"));
  await assert.rejects(store.delete("kept"), code("IO_ERROR"));
  assert.equal(readFileSync(outside, "utf8"), "Outside");
  const linked = join(root, "linked");
  symlinkSync(directory, linked, "dir");
  const redirected = createObjectStorage({ directory: linked });
  await assert.rejects(redirected.put("new", bytes("x")), code("IO_ERROR"));
  assert.ok(!existsSync(join(directory, storedName("new"))));
});

test("corrupt envelopes and mismatched keys are not accepted as objects", async t => {
  const { directory, store } = fixture(t);
  await store.put("kept", bytes("Keep"));
  const file = join(directory, storedName("kept"));
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, digest: "0".repeat(64) }));
  await assert.rejects(store.get("kept"), code("CORRUPT_OBJECT"));
  await assert.rejects(store.list(), code("CORRUPT_OBJECT"));
  const valid = { ...record, key: "other" };
  writeFileSync(file, JSON.stringify(valid));
  await assert.rejects(store.get("kept"), code("CORRUPT_OBJECT"));
});

test("close is idempotent and refuses later operations without creating files", async t => {
  const { store, directory } = fixture(t);
  await store.close();
  await store.close();
  await assert.rejects(store.put("example", bytes("x")), code("CLOSED"));
  await assert.rejects(store.get("example"), code("CLOSED"));
  await assert.rejects(store.list(), code("CLOSED"));
  await assert.rejects(store.importObjects([]), code("CLOSED"));
  assert.ok(!existsSync(directory));
});

test("import source failures preserve completed records and use a bounded public error", async t => {
  const { store } = fixture(t);
  const original = createObjectStorage({ simulate: true });
  await original.put("example", bytes("Example"));
  async function* records() {
    yield* original.exportObjects();
    throw new Error("Example import source failure");
  }
  await assert.rejects(store.importObjects(records()), code("INVALID_INPUT"));
  assert.equal(new TextDecoder().decode((await store.get("example"))!.body), "Example");
});

test("directory permission failures become storage errors", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const { root, store } = fixture(t);
  await store.put("example", bytes("Example"));
  chmodSync(root, 0o000);
  try { await assert.rejects(store.get("example"), code("IO_ERROR")); }
  finally { chmodSync(root, 0o700); }
});
