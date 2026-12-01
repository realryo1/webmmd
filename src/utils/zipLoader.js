import ZipWorker from "./zipWorker.js?worker";
import { listZipFromBuffer, extractZipFromBuffer } from "./zipCore";

// fflate + Web Worker による高速 ZIP 目次取得・選択解凍・LRU キャッシュ
// Worker 起動に失敗する環境では自動的にメインスレッドの fflate へフォールバックする

let _worker = null;
let _workerBroken = false;
let _reqId = 1;
const _pending = new Map();

const MAX_CACHE_ENTRIES = 4;
const _extractCache = new Map(); // cacheKey -> Array<{ path, blob, name }>

function getZipWorker() {
  if (_workerBroken) return null;
  if (!_worker) {
    try {
      _worker = new ZipWorker();
      _worker.onmessage = (e) => {
        const { id, ok, entries, error } = e.data;
        const p = _pending.get(id);
        if (!p) return;
        _pending.delete(id);
        if (ok) {
          p.resolve(entries);
        } else {
          p.reject(new Error(error || "ZIP worker failed"));
        }
      };
      _worker.onerror = (err) => {
        console.warn("ZIP worker failed, falling back to main thread:", err?.message || err);
        _workerBroken = true;
        for (const p of _pending.values()) {
          p.reject(new Error("WORKER_FALLBACK"));
        }
        _pending.clear();
        try {
          _worker?.terminate();
        } catch (_) {}
        _worker = null;
      };
    } catch (err) {
      console.warn("ZIP worker init failed, using main thread:", err);
      _workerBroken = true;
      return null;
    }
  }
  return _worker;
}

async function runWorkerOrFallback(action, zipFile, extra = {}) {
  const worker = getZipWorker();
  if (worker) {
    const arrayBuffer = await zipFile.arrayBuffer();
    try {
      return await new Promise((resolve, reject) => {
        const id = _reqId++;
        _pending.set(id, { resolve, reject });
        worker.postMessage({ id, action, buffer: arrayBuffer, ...extra }, [arrayBuffer]);
      });
    } catch (err) {
      if (err?.message !== "WORKER_FALLBACK") {
        throw err;
      }
      // Worker が失敗した場合はメインスレッドで再読込してフォールバック
    }
  }

  const fallbackBuffer = await zipFile.arrayBuffer();
  if (action === "list") {
    return listZipFromBuffer(fallbackBuffer);
  }
  return extractZipFromBuffer(fallbackBuffer, extra.targetPmxPath).results;
}

function makeZipCacheKey(zipFile, targetPmxPath) {
  const name = zipFile?.name || "";
  const size = zipFile?.size ?? 0;
  const mod = zipFile?.lastModified ?? 0;
  const target = targetPmxPath ? targetPmxPath.toLowerCase() : "*";
  return `${name}|${size}|${mod}|${target}`;
}

function putCache(key, value) {
  if (_extractCache.has(key)) {
    _extractCache.delete(key);
  }
  _extractCache.set(key, value);
  while (_extractCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = _extractCache.keys().next().value;
    _extractCache.delete(oldestKey);
  }
}

/**
 * ZIP 内のファイル一覧（目次）だけを解凍なしで超高速取得（通常 1〜5ms）
 * @param {File|Blob} zipFile
 * @returns {Promise<Array<{ path: string, name: string }>>}
 */
export async function listZipEntries(zipFile) {
  return await runWorkerOrFallback("list", zipFile);
}

/**
 * ZIP 内の必要なアセットファイルのみを Web Worker + fflate で高速解凍する。
 * @param {File|Blob} zipFile
 * @param {{ targetPmxPath?: string }} [options]
 * @returns {Promise<Array<{ path: string, blob: Blob, name: string }>>}
 */
export async function extractZipEntries(zipFile, options = {}) {
  const targetPmxPath = options?.targetPmxPath || null;
  const cacheKey = makeZipCacheKey(zipFile, targetPmxPath);

  if (_extractCache.has(cacheKey)) {
    const cached = _extractCache.get(cacheKey);
    putCache(cacheKey, cached);
    return cached;
  }

  if (targetPmxPath) {
    const allKey = makeZipCacheKey(zipFile, null);
    if (_extractCache.has(allKey)) {
      const cached = _extractCache.get(allKey);
      putCache(allKey, cached);
      return cached;
    }
  }

  const rawEntries = await runWorkerOrFallback("extract", zipFile, { targetPmxPath });

  const entries = rawEntries.map((item) => ({
    path: item.path,
    name: item.name,
    blob: new Blob([item.buffer])
  }));

  putCache(cacheKey, entries);
  return entries;
}
