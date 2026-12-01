export function openDatabase() {
  return new Promise((resolve, reject) => {
    // バージョン3に固定し、onupgradeneeded で handles ストアを確実に作成する
    const request = indexedDB.open("webmmd-assets-db", 3);
    request.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("handles")) {
        db.createObjectStore("handles");
      }
    };
    request.onsuccess = (e) => resolve(e.target.result);
    request.onerror = (e) => reject(e.target.error);
  });
}

export async function saveDirectoryHandles(entries) {
  const db = await openDatabase();
  const payload = entries.map((e) => ({
    id: e.id,
    name: e.name || e.handle?.name || "フォルダ",
    handle: e.handle,
    addedAt: e.addedAt || Date.now()
  }));
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("handles", "readwrite");
    const store = transaction.objectStore("handles");
    const request = store.put(payload, "assets-folders");
    // レガシー単一キーは不要になったので整理
    store.delete("assets-folder");
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || request.error);
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error || request.error || new Error("IndexedDB transaction aborted"));
    };
  });
}

export async function getDirectoryHandles() {
  try {
    const db = await openDatabase();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("handles", "readonly");
      const store = transaction.objectStore("handles");
      const multiReq = store.get("assets-folders");
      const legacyReq = store.get("assets-folder");
      let multiResult;
      let legacyResult;
      multiReq.onsuccess = () => {
        multiResult = multiReq.result;
      };
      legacyReq.onsuccess = () => {
        legacyResult = legacyReq.result;
      };
      transaction.oncomplete = () => {
        db.close();
        if (Array.isArray(multiResult) && multiResult.length > 0) {
          resolve(multiResult.filter((e) => e && e.handle));
          return;
        }
        // 旧バージョン（単一フォルダキー）からの自動マイグレーション
        if (legacyResult) {
          resolve([
            {
              id: `folder-${Date.now()}-legacy`,
              name: legacyResult.name || "アセットフォルダ",
              handle: legacyResult,
              addedAt: Date.now()
            }
          ]);
          return;
        }
        resolve([]);
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error || multiReq.error || legacyReq.error);
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB transaction aborted"));
      };
    });
  } catch (e) {
    console.error("IndexedDB getDirectoryHandles error:", e);
    return [];
  }
}

export async function saveDirectoryHandle(handle) {
  await saveDirectoryHandles([
    {
      id: `folder-${Date.now()}`,
      name: handle?.name || "アセットフォルダ",
      handle,
      addedAt: Date.now()
    }
  ]);
}

export async function getDirectoryHandle() {
  const handles = await getDirectoryHandles();
  return handles.length > 0 ? handles[0].handle : null;
}

export async function clearDirectoryHandle() {
  try {
    const db = await openDatabase();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("handles", "readwrite");
      const store = transaction.objectStore("handles");
      store.delete("assets-folder");
      store.delete("assets-folders");
      transaction.oncomplete = () => {
        db.close();
        resolve();
      };
      transaction.onerror = () => {
        db.close();
        reject(transaction.error);
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error || new Error("IndexedDB transaction aborted"));
      };
    });
  } catch (e) {
    console.error("IndexedDB delete error:", e);
  }
}

/**
 * IndexedDBを完全削除する（初回訪問状態に戻す）
 */
export function resetAllData() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase("webmmd-assets-db");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      console.warn("IndexedDB deleteDatabase blocked");
      resolve();
    };
  });
}
