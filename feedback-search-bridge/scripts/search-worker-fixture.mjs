import { parentPort, workerData } from "node:worker_threads";

export function fixtureDatabase(posts) {
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  }
  const db = {
    transaction: () => ({ objectStore: () => ({
      get: () => request({ key: "viewer", viewerId: "viewer" }),
      getAll: () => request(posts),
    }) }),
  };
  return { open: () => request(db) };
}

if (parentPort) {
  globalThis.self = globalThis;
  globalThis.indexedDB = fixtureDatabase(workerData.rows);
  await import(workerData.url);
  parentPort.on("message", (e) => self.onmessage(e));
}
