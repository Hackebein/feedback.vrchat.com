import { runLocalSearch, type LocalQuery, type MergeInput, type WorkerReply } from "./local-search";

// Each search owns a port. A later request can finish first without borrowing
// another request's gateway page, vote overlay or private matches.
self.onmessage = async ({ data, ports }: MessageEvent<LocalQuery>) => {
  const [port] = ports;
  const reply = (message: WorkerReply) => port.postMessage(message);
  try {
    const result = await runLocalSearch(data, (votes) => new Promise<MergeInput>((resolve, reject) => {
      port.onmessage = (event: MessageEvent<MergeInput>) => resolve(event.data);
      port.onmessageerror = () => reject(new Error("Cannot read gateway hits"));
      reply({ votes });
    }));
    reply({ result });
  } catch (error) {
    reply({ error: String(error) });
  } finally {
    port.close();
  }
};
