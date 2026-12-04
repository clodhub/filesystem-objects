import { assert, load } from './runtime.mjs';
import { createHash } from 'node:crypto';

const m = await load('server/index.ts');
assert.equal(m.MAX_OBJECT_BYTES, 16 * 1024 * 1024);
const store = m.createObjectStorage({ simulate: true });
assert.equal(store.mode, 'simulated');
const contextual = m.createObjectStorage({ simulate: true, directory: '/example/unused-in-simulation',
  env: { EXAMPLE_STORAGE_VALUE: 'example', EXAMPLE_OPTIONAL: undefined } });
assert.equal(contextual.mode, 'simulated');
await contextual.close();
for (const options of [{ directory: '' }, { directory: null }, { directory: 'bad\0path' },
  { env: null }, { env: [] }, { env: { EXAMPLE: 1 } }]) {
  assert.throws(() => m.createObjectStorage({ ...options, simulate: true }),
    error => error instanceof m.ObjectStorageError && error.code === 'INVALID_INPUT');
}
assert.throws(() => m.createObjectStorage({ simulate: 'true' }),
  error => error instanceof m.ObjectStorageError && error.code === 'INVALID_INPUT');
for (const name of ['put', 'get', 'head', 'delete', 'list', 'exportObjects', 'importObjects', 'close']) assert.equal(typeof store[name], 'function');
assert.equal(await store.get('missing'), null);
assert.equal(await store.head('missing'), null);
await store.delete('missing');
const body = Uint8Array.of(0, 255, 17, 128);
const metadata = { language: 'es', label: 'Archivo de José' };
const sent = store.put('examples/attachment.bin', body, { contentType: 'application/octet-stream', metadata });
body[0] = 77;
metadata.label = 'Changed';
const head = await sent;
assert.deepEqual(head, {
  key: 'examples/attachment.bin', size: 4,
  digest: createHash('sha256').update(Uint8Array.of(0, 255, 17, 128)).digest('hex'),
  contentType: 'application/octet-stream', metadata: { label: 'Archivo de José', language: 'es' },
});
head.metadata.label = 'Changed again';
const got = await store.get(head.key);
assert.deepEqual(got.body, Uint8Array.of(0, 255, 17, 128));
got.body[0] = 99;
got.metadata.label = 'Changed from a read';
assert.equal((await store.get(head.key)).body[0], 0);
assert.equal((await store.head(head.key)).metadata.label, 'Archivo de José');
await store.put(head.key, new TextEncoder().encode('Replacement'), { contentType: 'text/plain', metadata: { revision: 'two' } });
assert.deepEqual((await store.head(head.key)).metadata, { revision: 'two' });
await store.put('empty', new Uint8Array());
assert.equal((await store.get('empty')).size, 0);
const names = ['folder/z', 'folder/é', 'folder/\ue000', 'folder/𐐀'];
for (const name of [...names].reverse()) await store.put(name, new Uint8Array());
const first = await store.list({ prefix: 'folder/', limit: 2 });
assert.deepEqual(first.keys, names.slice(0, 2));
assert.equal(typeof first.cursor, 'string');
const second = await store.list({ prefix: 'folder/', limit: 2, cursor: first.cursor });
assert.deepEqual(second.keys, names.slice(2));
assert.equal(second.cursor, null);
const invalid = error => error instanceof m.ObjectStorageError && error.code === 'INVALID_INPUT';
await assert.rejects(store.list({ prefix: 'other/', cursor: first.cursor }), invalid);
for (const key of ['', '../private', '/private', 'a//b', 'a/../b', 'a\\b', 'bad\u0000key', '\ud800', 'x'.repeat(1025)]) {
  await assert.rejects(store.put(key, Uint8Array.of(1)), invalid);
  await assert.rejects(store.get(key), invalid);
  await assert.rejects(store.delete(key), invalid);
}
for (const options of [{ limit: 0 }, { limit: 1001 }, { limit: 1.5 }, { prefix: '../' }, { cursor: 'invalid' }]) {
  await assert.rejects(store.list(options), invalid);
}
for (const options of [{ contentType: 'text/plain\r\nOther: value' }, { metadata: { Upper: 'value' } },
  { metadata: { key: 'x'.repeat(513) } }, { metadata: { key: '\u0000' } }, { unknown: true }]) {
  await assert.rejects(store.put('kept', Uint8Array.of(1), options), invalid);
}
await assert.rejects(store.put('oversized', new Uint8Array(m.MAX_OBJECT_BYTES + 1)), invalid);
const exported = [];
for await (const record of store.exportObjects()) exported.push(record);
assert.ok(exported.every(record => record.format === 1 && typeof record.body === 'string'));
const replacement = m.createObjectStorage({ simulate: true });
const imported = await replacement.importObjects(exported);
assert.equal(imported.objects, exported.length);
for (const record of exported) assert.deepEqual(await replacement.get(record.key), await store.get(record.key));
await assert.rejects(replacement.importObjects([{ ...exported[0], digest: '0'.repeat(64) }]), invalid);
await store.delete(head.key);
await store.delete(head.key);
assert.equal(await store.get(head.key), null);
assert.notEqual(await replacement.get(head.key), null);
await Promise.all([store.close(), replacement.close()]);
await store.close();
for (const action of [() => store.get('example'), () => store.put('example', Uint8Array.of(1)),
  () => store.list(), () => store.importObjects([])]) {
  await assert.rejects(action(), error => error instanceof m.ObjectStorageError && error.code === 'CLOSED');
}
console.log('object storage class: all checks passed');
