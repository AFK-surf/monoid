// IndexedDB in memory, for a browser's core run in Node (cold-start-web.mjs): as much of it as the web's worker uses
// (`web/src/core/web-idb.ts` `WebStorage`: a database opened at a version, its stores made as it upgrades,
// transactions of one store that get, put, delete and look up keys, each request answered and its transaction
// completed after it, in order, off the caller's stack). Nothing is kept past the process; a store's values are kept
// as structured clones, as a browser's are. Not a general IndexedDB: what it lacks it refuses by throwing.

const later = (f) => setTimeout(f, 0);

class Request {
  result = undefined;
  error = null;
  onsuccess = null;
  onerror = null;
  onupgradeneeded = null;
  transaction = null;
}

class ObjectStore {
  #tx;
  #values;
  constructor(tx, values) {
    this.#tx = tx;
    this.#values = values;
  }
  #ask(work) {
    const request = new Request();
    this.#tx._queue(() => {
      request.result = work();
      request.onsuccess?.({ target: request });
    });
    return request;
  }
  #writing() {
    if (this.#tx.mode !== "readwrite") throw new DOMException("read-only transaction", "ReadOnlyError");
  }
  get(key) {
    return this.#ask(() => (this.#values.has(key) ? structuredClone(this.#values.get(key)) : undefined));
  }
  getKey(key) {
    return this.#ask(() => (this.#values.has(key) ? key : undefined));
  }
  put(value, key) {
    this.#writing();
    const copy = structuredClone(value);
    return this.#ask(() => {
      this.#tx._staged.push(() => this.#values.set(key, copy));
      return key;
    });
  }
  delete(key) {
    this.#writing();
    return this.#ask(() => {
      this.#tx._staged.push(() => this.#values.delete(key));
      return undefined;
    });
  }
}

class Transaction {
  oncomplete = null;
  onerror = null;
  onabort = null;
  error = null;
  _staged = [];
  #work = [];
  #ended = false;
  #stores;
  constructor(stores, names, mode, durability) {
    this.#stores = stores;
    this.names = names;
    this.mode = mode;
    this.durability = durability ?? "default";
    later(() => this.#run());
  }
  _queue(work) {
    if (this.#ended) throw new DOMException("transaction finished", "TransactionInactiveError");
    this.#work.push(work);
  }
  objectStore(name) {
    if (!this.names.includes(name)) throw new DOMException(`no store ${name} in this transaction`, "NotFoundError");
    return new ObjectStore(this, this.#stores.get(name));
  }
  abort() {
    if (this.#ended) return;
    this.#ended = true;
    this._staged = [];
    later(() => this.onabort?.({ target: this }));
  }
  #run() {
    if (this.#ended) return;
    for (const work of this.#work) work();
    this.#ended = true;
    for (const apply of this._staged) apply();
    this.oncomplete?.({ target: this });
  }
}

class Database {
  onversionchange = null;
  #stores;
  #closed = false;
  constructor(name, stores, version) {
    this.name = name;
    this.#stores = stores;
    this.version = version;
  }
  get objectStoreNames() {
    const names = [...this.#stores.keys()];
    return { contains: (n) => names.includes(n), length: names.length, item: (i) => names[i] ?? null };
  }
  createObjectStore(name) {
    if (this.#stores.has(name)) throw new DOMException(`store ${name} exists`, "ConstraintError");
    this.#stores.set(name, new Map());
    return new ObjectStore(new Transaction(this.#stores, [name], "versionchange"), this.#stores.get(name));
  }
  transaction(names, mode = "readonly", options = {}) {
    if (this.#closed) throw new DOMException("the connection is closed", "InvalidStateError");
    const list = Array.isArray(names) ? names : [names];
    for (const n of list) if (!this.#stores.has(n)) throw new DOMException(`no store ${n}`, "NotFoundError");
    return new Transaction(this.#stores, list, mode, options.durability);
  }
  close() {
    this.#closed = true;
  }
}

/// An `indexedDB` whose databases live in this object.
export function memoryIndexedDB() {
  const databases = new Map();
  return {
    open(name, version = 1) {
      const request = new Request();
      later(() => {
        const had = databases.get(name);
        const stores = had?.stores ?? new Map();
        const oldVersion = had?.version ?? 0;
        if (version < oldVersion) {
          request.error = new DOMException("a newer version is kept", "VersionError");
          request.onerror?.({ target: request });
          return;
        }
        const db = new Database(name, stores, version);
        request.result = db;
        if (version > oldVersion) {
          let aborted = false;
          request.transaction = { abort: () => { aborted = true } };
          request.onupgradeneeded?.({ target: request, oldVersion, newVersion: version });
          if (aborted) {
            request.error = new DOMException("the upgrade was aborted", "AbortError");
            request.onerror?.({ target: request });
            return;
          }
          databases.set(name, { stores, version });
        }
        request.onsuccess?.({ target: request });
      });
      return request;
    },
  };
}
