// Runs the LFM3 download off the page (local.ts, downloadInWorker), so its memory goes when the worker ends.

import { downloadLocal, localFile } from "./local.ts";

onmessage = async ({ data: id }: MessageEvent<string>) => {
  try {
    await downloadLocal(localFile(id), (done, total) => postMessage({ progress: [done, total] }));
    postMessage({});
  } catch (err) {
    postMessage({ error: err instanceof Error ? err.message : String(err) });
  }
};
