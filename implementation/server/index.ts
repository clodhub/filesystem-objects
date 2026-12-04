import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { complete, creationOptions, exportEntry, importEntry, key, MAX_OBJECT_BYTES, ObjectStorageError, page, putInput, sha256, simulatedStorage,
  type ObjectExport, type ObjectStorage, type StorageOptions, type StoredObject } from "./common.ts";
export { MAX_OBJECT_BYTES, ObjectStorageError } from "./common.ts";
export type { ObjectExport, ObjectHead, ObjectPage, ObjectStorage, PutOptions, StorageOptions, StoredObject } from "./common.ts";

export type FilesystemOptions = StorageOptions;
const MAX_FILE_BYTES = Math.ceil(MAX_OBJECT_BYTES / 3) * 4 + 8192;
const missing = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";

async function ordinaryDirectory(path: string): Promise<void> {
  const root = parse(path).root;
  let current = root;
  for (const part of path.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new ObjectStorageError("IO_ERROR", "Storage directories must not be links or files");
    } catch (error) {
      if (!missing(error)) throw error;
      try { await mkdir(current, { mode: 0o700 }); }
      catch (created) { if (!(created && typeof created === "object" && "code" in created && created.code === "EEXIST")) throw created; }
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new ObjectStorageError("IO_ERROR", "Storage directories must not be links or files");
    }
  }
}

function failure(error: unknown): never {
  if (error instanceof ObjectStorageError) throw error;
  throw new ObjectStorageError("IO_ERROR", "The filesystem object operation failed");
}

export function createObjectStorage(options: FilesystemOptions = {}): ObjectStorage {
  creationOptions(options);
  if (options.simulate) return simulatedStorage();
  const root = resolve(options.directory ?? join(dirname(fileURLToPath(import.meta.url)), "../data"));
  const filename = (name: string) => sha256(Buffer.from(name)) + ".json";
  async function read(name: string, expected?: string): Promise<StoredObject | null> {
    let handle;
    try {
      await ordinaryDirectory(root);
      const path = join(root, name);
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_FILE_BYTES) {
        throw new ObjectStorageError("CORRUPT_OBJECT", "The stored object is not an ordinary bounded file");
      }
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_FILE_BYTES) throw new ObjectStorageError("CORRUPT_OBJECT", "The stored object is not an ordinary bounded file");
      let value;
      try { value = importEntry(JSON.parse(await handle.readFile("utf8")) as ObjectExport); }
      catch { throw new ObjectStorageError("CORRUPT_OBJECT", "The stored object data is invalid"); }
      if (filename(value.key) !== name || expected !== undefined && value.key !== expected) {
        throw new ObjectStorageError("CORRUPT_OBJECT", "The stored object key differs");
      }
      return value;
    } catch (error) {
      if (missing(error)) return null;
      return failure(error);
    } finally { await handle?.close(); }
  }
  return complete({
    mode: "live",
    async put(name, bytes, settings) {
      const value = putInput(name, bytes, settings);
      const destination = join(root, filename(name));
      const temporary = join(root, ".object-" + randomBytes(16).toString("hex"));
      let handle;
      try {
        await ordinaryDirectory(root);
        try {
          const info = await lstat(destination);
          if (!info.isFile() || info.isSymbolicLink()) throw new ObjectStorageError("IO_ERROR", "The object destination must be an ordinary file");
        } catch (error) { if (!missing(error)) throw error; }
        handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await handle.writeFile(JSON.stringify(exportEntry(value)) + "\n");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await ordinaryDirectory(root);
        await rename(temporary, destination);
        const { body, ...head } = value;
        return head;
      } catch (error) { return failure(error); }
      finally {
        await handle?.close();
        try { await unlink(temporary); } catch (error) { if (!missing(error)) failure(error); }
      }
    },
    async get(name) { key(name); return read(filename(name), name); },
    async delete(name) {
      key(name);
      try {
        await ordinaryDirectory(root);
        const path = join(root, filename(name));
        const info = await lstat(path);
        if (!info.isFile() || info.isSymbolicLink()) throw new ObjectStorageError("IO_ERROR", "The object destination must be an ordinary file");
        await unlink(path);
      } catch (error) { if (!missing(error)) failure(error); }
    },
    async list(options) {
      page([], options);
      try {
        await ordinaryDirectory(root);
        const names: string[] = [];
        for (const entry of await readdir(root, { withFileTypes: true })) {
          if (!/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
          const value = await read(entry.name);
          if (value) names.push(value.key);
        }
        return page(names, options);
      } catch (error) { return failure(error); }
    },
  });
}
