import { getDirectoryHandles, saveDirectoryHandles } from "./db";

const SCAN_CONCURRENCY = 24;
const OBSERVER_DEBOUNCE_MS = 500;
const FOCUS_CHECK_MIN_INTERVAL_MS = 2500;

/**
 * 複数アセットフォルダの永続管理・並列スキャン・FileSystemObserver 自動監視・
 * フォーカス復帰時差分検知・D&D一時ファイル統合を担当するマネージャ。
 */
export class AssetWorkspaceManager {
  /**
   * @param {{ onFilesUpdated?: (files: File[], meta: object) => Promise<void> | void, onFoldersChanged?: (folders: object[]) => void, onStatus?: (text: string) => void }} callbacks
   */
  constructor(callbacks = {}) {
    this.onFilesUpdated = callbacks.onFilesUpdated || null;
    this.onFoldersChanged = callbacks.onFoldersChanged || null;
    this.onStatus = callbacks.onStatus || null;

    /** @type {Array<{ id: string, name: string, handle: FileSystemDirectoryHandle, addedAt: number, status: 'connected'|'needs-permission'|'error', observing: boolean, fileCount: number, files: File[], signature: string, errorMessage?: string }>} */
    this.folders = [];
    /** @type {File[]} ドラッグ＆ドロップ等で追加された一時ファイル */
    this.droppedFiles = [];
    /** @type {File[]} File System Access API 非対応時のフォールバック用ファイル */
    this.fallbackFiles = [];

    this._observers = new Map(); // folderId -> FileSystemObserver
    this._rescanTimer = null;
    this._isScanning = false;
    this._pendingRescan = false;
    this._lastFocusCheckAt = 0;

    this._onWindowFocus = () => this._handleWindowFocus();
    this._onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        this._handleWindowFocus();
      }
    };
    window.addEventListener("focus", this._onWindowFocus);
    document.addEventListener("visibilitychange", this._onVisibilityChange);
  }

  get supportsDirectoryPicker() {
    return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
  }

  get supportsFileSystemObserver() {
    return typeof window !== "undefined" && typeof window.FileSystemObserver === "function";
  }

  hasAnyAssets() {
    return this.getMergedFiles().length > 0;
  }

  hasPendingPermissionFolders() {
    return this.folders.some((f) => f.status === "needs-permission");
  }

  getFolderSummaries() {
    return this.folders.map((f) => ({
      id: f.id,
      name: f.name,
      status: f.status,
      observing: f.observing,
      fileCount: f.fileCount,
      errorMessage: f.errorMessage || ""
    }));
  }

  getMergedFiles() {
    const merged = [];
    for (const f of this.folders) {
      if (f.status === "connected" && f.files.length > 0) {
        merged.push(...f.files);
      }
    }
    if (this.fallbackFiles.length > 0) {
      merged.push(...this.fallbackFiles);
    }
    if (this.droppedFiles.length > 0) {
      merged.push(...this.droppedFiles);
    }
    return merged;
  }

  /**
   * 起動時に IndexedDB から保存済み複数フォルダを復元し、
   * 許可済みのフォルダを権限ダイアログなしで自動スキャン＆監視開始する。
   */
  async restore() {
    if (!this.supportsDirectoryPicker) {
      this._emitFoldersChanged();
      return;
    }

    try {
      const saved = await getDirectoryHandles();
      if (!saved || saved.length === 0) {
        this._emitFoldersChanged();
        return;
      }

      this.folders = saved.map((entry, idx) => ({
        id: entry.id || `folder-${Date.now()}-${idx}`,
        name: entry.name || entry.handle?.name || `フォルダ${idx + 1}`,
        handle: entry.handle,
        addedAt: entry.addedAt || Date.now(),
        status: "needs-permission",
        observing: false,
        fileCount: 0,
        files: [],
        signature: "",
        errorMessage: ""
      }));

      let grantedCount = 0;
      let pendingCount = 0;

      for (const folder of this.folders) {
        try {
          const perm = await folder.handle.queryPermission({ mode: "read" });
          if (perm === "granted") {
            folder.status = "connected";
            grantedCount++;
          } else {
            folder.status = "needs-permission";
            pendingCount++;
          }
        } catch (err) {
          folder.status = "error";
          folder.errorMessage = err?.message || "アクセス確認に失敗";
        }
      }

      this._emitFoldersChanged();

      if (grantedCount > 0) {
        await this.rescanAll({ silent: false, reason: "restore" });
        for (const folder of this.folders) {
          if (folder.status === "connected") {
            await this._startObservingFolder(folder);
          }
        }
        this._emitFoldersChanged();
      }

      if (pendingCount > 0 && grantedCount === 0) {
        this._emitStatus(
          `保存済みフォルダ（${pendingCount}件）への再接続が必要です。「一括再接続」またはフォルダ名をクリックしてください。`
        );
      } else if (pendingCount > 0) {
        this._emitStatus(
          `${grantedCount}件のフォルダを自動読み込みしました（残り${pendingCount}件は「一括再接続」で有効化できます）。`
        );
      }
    } catch (e) {
      console.error("Failed to restore asset folders:", e);
    }
  }

  /**
   * フォルダ選択ダイアログから新規フォルダを追加
   */
  async pickAndAddFolder() {
    if (!this.supportsDirectoryPicker) return null;
    const handle = await window.showDirectoryPicker({ mode: "read" });
    return await this.addFolderHandle(handle);
  }

  /**
   * FileSystemDirectoryHandle を登録フォルダに追加（重複時は再スキャン）
   * @param {FileSystemDirectoryHandle} handle
   */
  async addFolderHandle(handle) {
    if (!handle || handle.kind !== "directory") return null;

    // 同一フォルダの重複チェック
    for (const existing of this.folders) {
      try {
        if (await existing.handle.isSameEntry(handle)) {
          existing.handle = handle;
          existing.name = handle.name || existing.name;
          existing.status = "connected";
          existing.errorMessage = "";
          await this._persistFolders();
          await this._scanSingleFolder(existing);
          await this._startObservingFolder(existing);
          this._emitFoldersChanged();
          await this._notifyFilesUpdated("add-existing");
          this._emitStatus(`フォルダ「${existing.name}」を再読み込みしました（${existing.fileCount}ファイル）。`);
          return existing;
        }
      } catch (_) {
        // isSameEntry 失敗時は別エントリ扱い
      }
    }

    const folder = {
      id: `folder-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: handle.name || "アセットフォルダ",
      handle,
      addedAt: Date.now(),
      status: "connected",
      observing: false,
      fileCount: 0,
      files: [],
      signature: "",
      errorMessage: ""
    };

    const wasSingle = this.folders.length === 1;
    this.folders.push(folder);
    await this._persistFolders();

    // 1件→2件になった場合、既存1件目のパスにもフォルダ名プレフィックスを付けて衝突を防ぐため全体スキャン
    if (wasSingle) {
      await this.rescanAll({ silent: false, reason: "add-multi" });
    } else {
      await this._scanSingleFolder(folder);
      await this._notifyFilesUpdated("add");
    }

    await this._startObservingFolder(folder);
    this._emitFoldersChanged();

    const watchNote = folder.observing ? "（自動監視ON）" : "";
    this._emitStatus(`フォルダ「${folder.name}」を追加しました（${folder.fileCount}ファイル）${watchNote}。`);
    return folder;
  }

  /**
   * 指定IDのフォルダを登録解除
   */
  async removeFolder(folderId) {
    const index = this.folders.findIndex((f) => f.id === folderId);
    if (index < 0) return;

    const [removed] = this.folders.splice(index, 1);
    this._stopObservingFolder(folderId);
    await this._persistFolders();

    // 2件→1件になった場合はパス表記を揃えるため再スキャン
    if (this.folders.length === 1 && this.folders[0].status === "connected") {
      await this._scanSingleFolder(this.folders[0]);
    }

    this._emitFoldersChanged();
    await this._notifyFilesUpdated("remove");
    this._emitStatus(`フォルダ「${removed.name}」を登録解除しました。`);
  }

  /**
   * 未許可の指定フォルダ1件を再接続（ユーザークリック起点で呼ぶこと）
   */
  async reconnectFolder(folderId) {
    const folder = this.folders.find((f) => f.id === folderId);
    if (!folder) return false;

    try {
      const opt = { mode: "read" };
      let perm = await folder.handle.queryPermission(opt);
      if (perm !== "granted") {
        perm = await folder.handle.requestPermission(opt);
      }
      if (perm !== "granted") {
        folder.status = "needs-permission";
        this._emitFoldersChanged();
        this._emitStatus(`フォルダ「${folder.name}」へのアクセスが拒否されました。`);
        return false;
      }

      folder.status = "connected";
      folder.errorMessage = "";
      await this._scanSingleFolder(folder);
      await this._startObservingFolder(folder);
      this._emitFoldersChanged();
      await this._notifyFilesUpdated("reconnect");
      this._emitStatus(`フォルダ「${folder.name}」に再接続しました（${folder.fileCount}ファイル）。`);
      return true;
    } catch (err) {
      console.error("Failed to reconnect folder:", err);
      folder.status = "error";
      folder.errorMessage = err?.message || "再接続に失敗";
      this._emitFoldersChanged();
      this._emitStatus(`フォルダ「${folder.name}」の再接続に失敗しました: ${err.message}`);
      return false;
    }
  }

  /**
   * 未許可フォルダをまとめて再接続（ユーザークリック起点で呼ぶこと）
   * @returns {Promise<boolean>} 1件以上のアセットが利用可能なら true
   */
  async ensureAccess() {
    if (!this.supportsDirectoryPicker) {
      if (this.hasAnyAssets()) return true;
      this._emitStatus("アセットフォルダが未設定です。「＋ フォルダ追加」から選択するか、ファイルをドラッグ＆ドロップしてください。");
      return false;
    }

    if (this.folders.length === 0) {
      if (this.hasAnyAssets()) return true;
      this._emitStatus("アセットフォルダが未設定です。「＋ フォルダ追加」から選択するか、フォルダ／ZIPを画面へドラッグ＆ドロップしてください。");
      return false;
    }

    const pending = this.folders.filter((f) => f.status !== "connected");
    let newlyConnected = 0;

    for (const folder of pending) {
      try {
        const opt = { mode: "read" };
        let perm = await folder.handle.queryPermission(opt);
        if (perm !== "granted") {
          perm = await folder.handle.requestPermission(opt);
        }
        if (perm === "granted") {
          folder.status = "connected";
          folder.errorMessage = "";
          newlyConnected++;
        } else {
          folder.status = "needs-permission";
        }
      } catch (err) {
        folder.status = "error";
        folder.errorMessage = err?.message || "アクセスエラー";
      }
    }

    if (newlyConnected > 0) {
      await this.rescanAll({ silent: false, reason: "reconnect-all" });
      for (const folder of this.folders) {
        if (folder.status === "connected" && !folder.observing) {
          await this._startObservingFolder(folder);
        }
      }
    }

    this._emitFoldersChanged();

    if (this.hasAnyAssets()) {
      return true;
    }

    this._emitStatus("利用可能なアセットフォルダがありません。アクセス許可を確認してください。");
    return false;
  }

  /**
   * 接続中の全フォルダを再スキャンして統合ファイル一覧を更新
   */
  async rescanAll({ silent = false, reason = "manual" } = {}) {
    if (this._isScanning) {
      this._pendingRescan = true;
      return false;
    }
    this._isScanning = true;
    try {
      const connected = this.folders.filter((f) => f.status === "connected");
      if (connected.length === 0) {
        this._emitFoldersChanged();
        return false;
      }

      await Promise.all(connected.map((folder) => this._scanSingleFolder(folder)));
      this._emitFoldersChanged();
      await this._notifyFilesUpdated(reason, { silent });

      const totalFiles = connected.reduce((sum, f) => sum + f.fileCount, 0);
      if (!silent) {
        this._emitStatus(`アセットフォルダを更新しました（${connected.length}フォルダ / 計${totalFiles}ファイル）。`);
      }
      return totalFiles > 0;
    } finally {
      this._isScanning = false;
      if (this._pendingRescan) {
        this._pendingRescan = false;
        this._scheduleRescan("queued");
      }
    }
  }

  /**
   * File System Access API 非対応環境向け（webkitdirectory）
   */
  async setFallbackFiles(fileList) {
    this.fallbackFiles = Array.from(fileList || []);
    await this._notifyFilesUpdated("fallback");
  }

  /**
   * ドラッグ＆ドロップ等で追加された一時ファイルを登録・統合
   * @param {File[]} files
   */
  async addDroppedFiles(files) {
    if (!files || files.length === 0) return;
    const byKey = new Map();
    for (const f of this.droppedFiles) {
      const key = (f.webkitRelativePath || f.name).toLowerCase();
      byKey.set(key, f);
    }
    for (const f of files) {
      const key = (f.webkitRelativePath || f.name).toLowerCase();
      byKey.set(key, f);
    }
    this.droppedFiles = Array.from(byKey.values());
    await this._notifyFilesUpdated("drop", { silent: true });
  }

  /**
   * 単一フォルダを並列スキャンして folder.files / signature を更新
   */
  async _scanSingleFolder(folder) {
    const usePrefix = this.folders.length > 1;
    const prefix = usePrefix ? folder.name : "";

    try {
      const collectedHandles = [];
      const walk = async (dirHandle, currentPath) => {
        const subDirs = [];
        try {
          for await (const entry of dirHandle.values()) {
            const relPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
            if (entry.kind === "file") {
              collectedHandles.push({ entry, relPath });
            } else if (entry.kind === "directory") {
              subDirs.push({ entry, relPath });
            }
          }
        } catch (err) {
          if (!currentPath || currentPath === prefix) throw err;
          console.warn(`Failed to list directory ${currentPath}:`, err);
          return;
        }
        if (subDirs.length > 0) {
          await Promise.all(subDirs.map(({ entry, relPath }) => walk(entry, relPath)));
        }
      };

      await walk(folder.handle, prefix);

      // 同時実行数を制限しつつ並列に getFile()
      const files = [];
      const sigParts = [];
      for (let i = 0; i < collectedHandles.length; i += SCAN_CONCURRENCY) {
        const batch = collectedHandles.slice(i, i + SCAN_CONCURRENCY);
        const results = await Promise.all(
          batch.map(async ({ entry, relPath }) => {
            try {
              const file = await entry.getFile();
              Object.defineProperty(file, "webkitRelativePath", {
                value: relPath,
                writable: false,
                configurable: true
              });
              return { file, relPath };
            } catch (fileErr) {
              console.warn(`Failed to get file ${relPath}:`, fileErr);
              return null;
            }
          })
        );
        for (const r of results) {
          if (!r) continue;
          files.push(r.file);
          sigParts.push(`${r.relPath}:${r.file.size}:${r.file.lastModified}`);
        }
      }

      sigParts.sort();
      folder.files = files;
      folder.fileCount = files.length;
      folder.signature = sigParts.join("|");
      folder.status = "connected";
      folder.errorMessage = "";
    } catch (err) {
      console.error(`Failed to scan folder ${folder.name}:`, err);
      const isNotAllowed = err?.name === "NotAllowedError";
      const isNotFound = err?.name === "NotFoundError";
      folder.status = isNotAllowed ? "needs-permission" : "error";
      folder.errorMessage = isNotFound
        ? "フォルダが見つかりません"
        : isNotAllowed
          ? "再接続が必要です"
          : err?.message || "読み込み失敗";
      folder.files = [];
      folder.fileCount = 0;
      this._stopObservingFolder(folder.id);
    }
  }

  /**
   * FileSystemObserver でフォルダのリアルタイム監視を開始（Chrome/Edge 133+）
   */
  async _startObservingFolder(folder) {
    if (!this.supportsFileSystemObserver || !folder?.handle) return;
    if (this._observers.has(folder.id)) {
      folder.observing = true;
      return;
    }

    try {
      const observer = new window.FileSystemObserver((records) => {
        if (!records || records.length === 0) return;
        this._scheduleRescan("observer");
      });
      await observer.observe(folder.handle, { recursive: true });
      this._observers.set(folder.id, observer);
      folder.observing = true;
    } catch (err) {
      // 非対応オプションや権限状態による失敗はフォールバック（フォーカス監視）に任せる
      console.warn(`FileSystemObserver unavailable for ${folder.name}:`, err);
      folder.observing = false;
    }
  }

  _stopObservingFolder(folderId) {
    const obs = this._observers.get(folderId);
    if (obs) {
      try {
        obs.disconnect();
      } catch (_) {}
      this._observers.delete(folderId);
    }
    const folder = this.folders.find((f) => f.id === folderId);
    if (folder) folder.observing = false;
  }

  _scheduleRescan(reason = "observer") {
    if (this._rescanTimer) {
      clearTimeout(this._rescanTimer);
    }
    this._rescanTimer = setTimeout(async () => {
      this._rescanTimer = null;
      const beforeSigs = this.folders.map((f) => `${f.id}:${f.signature}`).join("||");
      await this.rescanAll({ silent: true, reason });
      const afterSigs = this.folders.map((f) => `${f.id}:${f.signature}`).join("||");
      if (beforeSigs !== afterSigs) {
        const total = this.folders.reduce((s, f) => s + f.fileCount, 0);
        this._emitStatus(`フォルダの変更を検知し、アセット一覧を自動更新しました（計${total}ファイル）。`);
      }
    }, OBSERVER_DEBOUNCE_MS);
  }

  /**
   * ウィンドウにフォーカスが戻った際のスマート差分チェック（Observer非対応環境＆取りこぼし補完）
   */
  async _handleWindowFocus() {
    if (this._isScanning) return;
    const now = Date.now();
    if (now - this._lastFocusCheckAt < FOCUS_CHECK_MIN_INTERVAL_MS) return;
    this._lastFocusCheckAt = now;

    // 監視が効いていない接続済みフォルダがあるか、または全体で変化がないか軽量チェック
    const targets = this.folders.filter((f) => f.status === "connected" && !f.observing);
    if (targets.length === 0) return;

    let changed = false;
    for (const folder of targets) {
      const prevSig = folder.signature;
      await this._scanSingleFolder(folder);
      if (folder.signature !== prevSig) {
        changed = true;
      }
    }

    if (changed) {
      this._emitFoldersChanged();
      await this._notifyFilesUpdated("focus-sync", { silent: true });
      const total = this.folders.reduce((s, f) => s + f.fileCount, 0);
      this._emitStatus(`フォルダの変更を検知し、アセット一覧を更新しました（計${total}ファイル）。`);
    }
  }

  async _persistFolders() {
    try {
      await saveDirectoryHandles(this.folders);
    } catch (err) {
      console.error("Failed to save directory handles:", err);
    }
  }

  async _notifyFilesUpdated(reason, opts = {}) {
    if (typeof this.onFilesUpdated === "function") {
      await this.onFilesUpdated(this.getMergedFiles(), {
        reason,
        silent: !!opts.silent,
        folderCount: this.folders.filter((f) => f.status === "connected").length
      });
    }
  }

  _emitFoldersChanged() {
    if (typeof this.onFoldersChanged === "function") {
      this.onFoldersChanged(this.getFolderSummaries());
    }
  }

  _emitStatus(text) {
    if (typeof this.onStatus === "function") {
      this.onStatus(text);
    }
  }

  dispose() {
    if (this._rescanTimer) {
      clearTimeout(this._rescanTimer);
      this._rescanTimer = null;
    }
    for (const obs of this._observers.values()) {
      try {
        obs.disconnect();
      } catch (_) {}
    }
    this._observers.clear();
    window.removeEventListener("focus", this._onWindowFocus);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
  }
}
