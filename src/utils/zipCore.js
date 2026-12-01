import { inflateSync, unzipSync } from "fflate";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const sjisDecoder = new TextDecoder("shift_jis");
const utf8LooseDecoder = new TextDecoder("utf-8");

const ASSET_EXT_RE = /\.(pmx|pmd|vmd|png|jpe?g|bmp|tga|dds|webp|gif|sph|spa|mp3|wav|ogg|m4a)$/i;
const TEXTURE_OR_MEDIA_EXT_RE = /\.(png|jpe?g|bmp|tga|dds|webp|gif|sph|spa|vmd|mp3|wav|ogg|m4a)$/i;

function decodeZipFileName(bytes, gpFlags) {
  if ((gpFlags & 0x0800) !== 0) {
    return utf8LooseDecoder.decode(bytes);
  }
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch (_) {
    try {
      return sjisDecoder.decode(bytes);
    } catch (_) {
      return utf8LooseDecoder.decode(bytes);
    }
  }
}

function normalizeZipPath(rawPath) {
  return rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function parseCentralDirectory(data) {
  const len = data.length;
  if (len < 22) return null;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const minPos = Math.max(0, len - 65557);
  let eocdOffset = -1;
  for (let i = len - 22; i >= minPos; i--) {
    if (
      data[i] === 0x50 &&
      data[i + 1] === 0x4b &&
      data[i + 2] === 0x05 &&
      data[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return null;
  }

  const entries = [];
  let pos = cdOffset;
  const cdEnd = Math.min(len, cdOffset + cdSize);

  for (let i = 0; i < totalEntries && pos + 46 <= cdEnd; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) {
      return null;
    }
    const gpFlags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      return null;
    }

    const nameBytes = data.subarray(pos + 46, pos + 46 + nameLen);
    const decoded = normalizeZipPath(decodeZipFileName(nameBytes, gpFlags));
    pos += 46 + nameLen + extraLen + commentLen;

    if (!decoded || decoded.endsWith("/") || decoded.startsWith("__MACOSX/")) {
      continue;
    }

    const lowerPath = decoded.toLowerCase();
    const name = lowerPath.split("/").pop() || "";
    entries.push({
      path: lowerPath,
      name,
      method,
      compSize,
      uncompSize,
      localHeaderOffset
    });
  }

  return entries;
}

export function listZipFromBuffer(buffer) {
  const data = new Uint8Array(buffer);
  const parsed = parseCentralDirectory(data);
  if (parsed) {
    return parsed.map((ent) => ({ path: ent.path, name: ent.name }));
  }

  const fallbackList = [];
  unzipSync(data, {
    filter(file) {
      const p = normalizeZipPath(file.name).toLowerCase();
      if (p && !p.endsWith("/") && !p.startsWith("__macosx/")) {
        fallbackList.push({ path: p, name: p.split("/").pop() || "" });
      }
      return false;
    }
  });
  return fallbackList;
}

export function extractZipFromBuffer(buffer, targetPmxPath = null) {
  const data = new Uint8Array(buffer);
  const targetLower = targetPmxPath ? targetPmxPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase() : null;
  const parsed = parseCentralDirectory(data);

  if (parsed) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const results = [];
    const transferables = [];

    for (const entry of parsed) {
      if (!ASSET_EXT_RE.test(entry.name)) continue;
      if (targetLower && entry.name.endsWith(".pmx") && entry.path !== targetLower && entry.name !== targetLower) {
        continue;
      }
      if (targetLower && !entry.name.endsWith(".pmx") && !TEXTURE_OR_MEDIA_EXT_RE.test(entry.name)) {
        continue;
      }

      const lh = entry.localHeaderOffset;
      if (lh + 30 > data.length || view.getUint32(lh, true) !== 0x04034b50) continue;
      const lhNameLen = view.getUint16(lh + 26, true);
      const lhExtraLen = view.getUint16(lh + 28, true);
      const dataStart = lh + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + entry.compSize;
      if (dataEnd > data.length) continue;

      const compressed = data.subarray(dataStart, dataEnd);
      let outBytes;
      if (entry.method === 0) {
        outBytes = compressed.slice();
      } else if (entry.method === 8) {
        outBytes = inflateSync(compressed, { out: new Uint8Array(entry.uncompSize) });
      } else {
        continue;
      }

      transferables.push(outBytes.buffer);
      results.push({ path: entry.path, name: entry.name, buffer: outBytes.buffer });
    }

    return { results, transferables };
  }

  // フォールバック（ZIP64 等）
  const unzipped = unzipSync(data, {
    filter(file) {
      const p = normalizeZipPath(file.name).toLowerCase();
      if (!p || p.endsWith("/") || p.startsWith("__macosx/")) return false;
      const n = p.split("/").pop() || "";
      if (!ASSET_EXT_RE.test(n)) return false;
      if (targetLower && n.endsWith(".pmx") && p !== targetLower && n !== targetLower) return false;
      return true;
    }
  });

  const results = [];
  const transferables = [];
  for (const [rawPath, u8] of Object.entries(unzipped)) {
    const p = normalizeZipPath(rawPath).toLowerCase();
    const name = p.split("/").pop() || "";
    const copy = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8 : u8.slice();
    transferables.push(copy.buffer);
    results.push({ path: p, name, buffer: copy.buffer });
  }
  return { results, transferables };
}
