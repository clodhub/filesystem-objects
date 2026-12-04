import { createHash } from "node:crypto";

export const MAX_OBJECT_BYTES = 16 * 1024 * 1024;
export type StorageErrorCode = "INVALID_INPUT" | "NOT_CONFIGURED" | "IO_ERROR" | "PROVIDER_ERROR" | "UNAVAILABLE" | "CORRUPT_OBJECT" | "CLOSED";

export class ObjectStorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, message: string) {
    super(message);
    this.name = "ObjectStorageError";
    this.code = code;
  }
}

export interface PutOptions {
  contentType?: string;
  metadata?: Record<string, string>;
}
export interface StorageOptions {
  simulate?: boolean;
  directory?: string;
  env?: Record<string, string | undefined>;
}
export interface ObjectHead {
  key: string;
  size: number;
  digest: string;
  contentType: string;
  metadata: Record<string, string>;
}
export interface StoredObject extends ObjectHead { body: Uint8Array }
export interface ObjectExport extends ObjectHead { format: 1; body: string }
export interface ListOptions { prefix?: string; cursor?: string; limit?: number }
export interface ObjectPage { keys: string[]; cursor: string | null }
export interface ObjectStorage {
  readonly mode: "live" | "simulated";
  put(key: string, body: Uint8Array, options?: PutOptions): Promise<ObjectHead>;
  get(key: string): Promise<StoredObject | null>;
  head(key: string): Promise<ObjectHead | null>;
  delete(key: string): Promise<void>;
  list(options?: ListOptions): Promise<ObjectPage>;
  exportObjects(): AsyncGenerator<ObjectExport>;
  importObjects(records: Iterable<ObjectExport> | AsyncIterable<ObjectExport>): Promise<{ objects: number; bytes: number }>;
  close(): Promise<void>;
}
export type StorageCore = Pick<ObjectStorage, "mode" | "put" | "get" | "delete" | "list">;
const text = (value: unknown): value is string => typeof value === "string" && !/[\u0000-\u001f\u007f-\u009f]|\p{Surrogate}/u.test(value);
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object"
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const invalid = (message: string): never => { throw new ObjectStorageError("INVALID_INPUT", message); };
export function creationOptions(value: unknown, additional: readonly string[] = []): asserts value is StorageOptions {
  if (!plain(value) || Object.keys(value).some(name => !["simulate", "directory", "env", ...additional].includes(name))
    || value.simulate !== undefined && typeof value.simulate !== "boolean"
    || value.directory !== undefined && (typeof value.directory !== "string" || !value.directory || value.directory.includes("\0"))
    || value.env !== undefined && (!value.env || typeof value.env !== "object" || Array.isArray(value.env)
      || Object.values(value.env).some(item => item !== undefined && typeof item !== "string"))) {
    invalid("Invalid object storage options");
  }
}
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const compareKeys = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function key(value: unknown): asserts value is string {
  if (!text(value) || !value || Buffer.byteLength(value) > 1024 || value.includes("\\")
    || value.split("/").some(part => part === "" || part === "." || part === "..")) invalid("Invalid object key");
}

export function putInput(name: string, bytes: Uint8Array, options: PutOptions = {}): StoredObject {
  key(name);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_OBJECT_BYTES) invalid("Object bytes exceed the supported limit or are not bytes");
  if (!plain(options) || Object.keys(options).some(name => !["contentType", "metadata"].includes(name))) invalid("Invalid object options");
  const contentType = options.contentType ?? "application/octet-stream";
  if (typeof contentType !== "string" || contentType.length > 256
    || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:[; ][\x20-\x7e]*)?$/.test(contentType)) invalid("Invalid object content type");
  const metadata = options.metadata ?? {};
  if (!plain(metadata) || Object.entries(metadata).some(([name, value]) => !/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(name) || !text(value))) {
    invalid("Invalid object metadata");
  }
  const copy = Object.fromEntries(Object.entries(metadata).sort(([a], [b]) => compareKeys(a, b))) as Record<string, string>;
  if (Buffer.byteLength(JSON.stringify(copy)) > 512) invalid("Object metadata exceeds the supported limit");
  const body = Uint8Array.from(bytes);
  return { key: name, size: body.length, digest: sha256(body), contentType, metadata: copy, body };
}

export function listing(options: ListOptions = {}): { prefix: string; cursor?: string; limit: number } {
  if (!plain(options) || Object.keys(options).some(name => !["prefix", "cursor", "limit"].includes(name))) invalid("Invalid listing options");
  const prefix = options.prefix ?? "";
  if (typeof prefix !== "string") invalid("Invalid object prefix");
  if (prefix) key(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix);
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) invalid("Invalid listing limit");
  if (options.cursor !== undefined && (typeof options.cursor !== "string" || !/^[A-Za-z0-9_-]{1,8192}$/.test(options.cursor))) {
    invalid("Invalid listing cursor");
  }
  return { prefix, limit, ...(options.cursor !== undefined ? { cursor: options.cursor } : {}) };
}

export function cursorFor(prefix: string, token: string): string {
  return Buffer.from(JSON.stringify({ prefix, token })).toString("base64url");
}

export function cursorToken(prefix: string, cursor?: string): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    const value = JSON.parse(bytes.toString("utf8"));
    if (bytes.toString("base64url") !== cursor || !plain(value) || Object.keys(value).sort().join(",") !== "prefix,token"
      || value.prefix !== prefix || !text(value.token) || !value.token || Buffer.byteLength(value.token) > 4096) invalid("Invalid listing cursor");
    return value.token;
  } catch {
    return invalid("Invalid listing cursor");
  }
}

export function page(names: string[], options: ListOptions = {}): ObjectPage {
  const { prefix, limit, cursor } = listing(options);
  const after = cursorToken(prefix, cursor);
  if (after !== undefined) key(after);
  const available = names.filter(name => name.startsWith(prefix) && (after === undefined || compareKeys(name, after) > 0)).sort(compareKeys);
  const keys = available.slice(0, limit);
  return { keys, cursor: available.length > limit ? cursorFor(prefix, keys.at(-1)!) : null };
}

export function exportEntry(value: StoredObject): ObjectExport {
  const { body, ...head } = value;
  return { format: 1, ...structuredClone(head), body: Buffer.from(body).toString("base64") };
}

export function importEntry(record: ObjectExport): StoredObject {
  if (!plain(record) || Object.keys(record).sort().join(",") !== "body,contentType,digest,format,key,metadata,size" || record.format !== 1
    || typeof record.body !== "string" || record.body.length > Math.ceil(MAX_OBJECT_BYTES / 3) * 4
    || record.body.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(record.body)) invalid("Invalid object export record");
  const bytes = Buffer.from(record.body, "base64");
  if (bytes.toString("base64") !== record.body) invalid("Invalid exported bytes");
  const value = putInput(record.key, bytes, { contentType: record.contentType, metadata: record.metadata });
  if (record.size !== value.size || record.digest !== value.digest) invalid("Exported object digest or size differs");
  return value;
}

export function complete(core: StorageCore & { close?: () => void | Promise<void> }): ObjectStorage {
  let closed = false;
  const guard = <A extends unknown[], T>(call: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
    if (closed) throw new ObjectStorageError("CLOSED", "Object storage is closed");
    return call(...args);
  };
  const actions = { put: guard(core.put), get: guard(core.get), delete: guard(core.delete), list: guard(core.list) };
  return {
    ...core,
    ...actions,
    async close() {
      if (closed) return;
      closed = true;
      await core.close?.();
    },
    async head(name) {
      const value = await actions.get(name);
      if (!value) return null;
      const { body, ...head } = value;
      return head;
    },
    async *exportObjects() {
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const result = await actions.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const name of result.keys) {
          const value = await actions.get(name);
          if (!value) throw new ObjectStorageError("PROVIDER_ERROR", "An object disappeared during export");
          yield exportEntry(value);
        }
        cursor = result.cursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new ObjectStorageError("PROVIDER_ERROR", "The listing cursor repeated");
        if (cursor) seen.add(cursor);
      } while (cursor);
    },
    async importObjects(records) {
      if (closed) throw new ObjectStorageError("CLOSED", "Object storage is closed");
      if (!records || typeof records[Symbol.iterator as keyof typeof records] !== "function"
        && typeof records[Symbol.asyncIterator as keyof typeof records] !== "function") invalid("Object imports must be iterable");
      let objects = 0, bytes = 0;
      try {
        for await (const record of records) {
          const value = importEntry(record);
          await actions.put(value.key, value.body, { contentType: value.contentType, metadata: value.metadata });
          objects++;
          bytes += value.size;
        }
      } catch (error) {
        if (error instanceof ObjectStorageError) throw error;
        invalid("The object import source failed");
      }
      return { objects, bytes };
    },
  };
}

export function simulatedStorage(): ObjectStorage {
  const objects = new Map<string, StoredObject>();
  return complete({
    mode: "simulated",
    async put(name, bytes, options) {
      const value = putInput(name, bytes, options);
      objects.set(name, value);
      const { body, ...head } = value;
      return structuredClone(head);
    },
    async get(name) { key(name); return structuredClone(objects.get(name) ?? null); },
    async delete(name) { key(name); objects.delete(name); },
    async list(options) { return page([...objects.keys()], options); },
  });
}
