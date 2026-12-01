import { listZipFromBuffer, extractZipFromBuffer } from "./zipCore";

self.onmessage = (e) => {
  const { id, action, buffer, targetPmxPath } = e.data;
  try {
    if (action === "list") {
      const entries = listZipFromBuffer(buffer);
      self.postMessage({ id, ok: true, entries });
      return;
    }

    if (action === "extract") {
      const { results, transferables } = extractZipFromBuffer(buffer, targetPmxPath);
      self.postMessage({ id, ok: true, entries: results }, transferables);
      return;
    }

    self.postMessage({ id, ok: false, error: `Unknown zip worker action: ${action}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
