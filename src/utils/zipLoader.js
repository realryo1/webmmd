import JSZip from "jszip";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const sjisDecoder = new TextDecoder("shift_jis");

export async function extractZipEntries(zipFile) {
  const arrayBuffer = await zipFile.arrayBuffer();

  const zip = await JSZip.loadAsync(arrayBuffer, {
    decodeFileName: (bytes) => {
      // UTF-8 を優先判定し、不正バイト列の場合のみ Shift_JIS へフォールバック（日本の MMD アセット対応）
      try {
        return utf8Decoder.decode(bytes);
      } catch (_) {
        return sjisDecoder.decode(bytes);
      }
    }
  });

  const fileEntries = Object.entries(zip.files).filter(([, file]) => !file.dir);
  const entries = await Promise.all(
    fileEntries.map(async ([relativePath, file]) => {
      const cleanPath = relativePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
      const blob = await file.async("blob");
      return {
        path: cleanPath,
        blob,
        name: cleanPath.split("/").pop() || ""
      };
    })
  );

  return entries;
}
