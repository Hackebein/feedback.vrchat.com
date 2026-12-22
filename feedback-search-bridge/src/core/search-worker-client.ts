import {
  runLocalSearch,
  type LocalQuery,
  type LocalResult,
  type PrepareMerge,
  type WorkerReply,
} from "./local-search";

declare const __SEARCH_WORKER__: string;

let worker: Worker | undefined;
let disabled = false;
const pending = new Map<MessagePort, (error: Error) => void>();

function stopWorker(error: Error): void {
  disabled = true;
  worker?.terminate();
  worker = undefined;
  for (const reject of pending.values()) reject(error);
  pending.clear();
}

function startWorker(): Worker {
  const url = URL.createObjectURL(new Blob([__SEARCH_WORKER__], { type: "text/javascript" }));
  try {
    const instance = new Worker(url);
    instance.onerror = () => stopWorker(new Error("Search worker failed"));
    instance.onmessageerror = () => stopWorker(new Error("Cannot read search request"));
    return instance;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function dispatch(
  instance: Worker,
  query: LocalQuery,
  prepareMerge: PrepareMerge,
): Promise<LocalResult> {
  const { port1, port2 } = new MessageChannel();
  const watch = () => setTimeout(() => stopWorker(new Error("Search worker timed out")), 30_000);
  let timer = watch();
  try {
    return await new Promise<LocalResult>((resolve, reject) => {
      pending.set(port1, reject);
      port1.onmessageerror = () => reject(new Error("Cannot read search results"));
      port1.onmessage = async ({ data }: MessageEvent<WorkerReply>) => {
        clearTimeout(timer);
        if ("result" in data) {
          resolve(data.result);
        } else if ("error" in data) {
          reject(new Error(data.error));
        } else {
          // Don't charge network latency against the worker's timeout.
          try {
            const input = await prepareMerge(data.votes);
            if (!pending.has(port1)) return;
            timer = watch();
            port1.postMessage(input);
          } catch (error) {
            reject(error);
          }
        }
      };
      instance.postMessage(query, [port2]);
    });
  } finally {
    clearTimeout(timer);
    pending.delete(port1);
    port1.close();
  }
}

export async function searchLocalIndex(
  target: Window & typeof globalThis,
  query: LocalQuery,
  prepareMerge: PrepareMerge,
): Promise<LocalResult> {
  if (!disabled && typeof __SEARCH_WORKER__ !== "undefined" && typeof Worker !== "undefined") {
    try {
      worker ??= startWorker();
      return await dispatch(worker, query, prepareMerge);
    } catch (error) {
      stopWorker(new Error("Search worker unavailable"));
      console.warn("[vrcfb] using in-page private search", error);
    }
  }
  return runLocalSearch(query, prepareMerge, target);
}
