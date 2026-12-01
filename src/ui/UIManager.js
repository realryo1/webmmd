import { extractZipEntries, listZipEntries } from "../utils/zipLoader";
import yaml from "js-yaml";
import { resetAllData } from "../utils/db";
import { AssetWorkspaceManager } from "../utils/AssetWorkspaceManager";

const AUDIO_FILE_RE = /\.(mp3|wav|ogg|m4a)$/i;
const SCENE_BASE_SETTINGS_KEY = "webmmd-scene-base-settings";
const SAVED_SCENES_KEY = "webmmd-saved-scenes";

const PLAY_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7L8 5Z"></path></svg>`;
const PAUSE_ICON_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6V5Zm8 0h4v14h-4V5Z"></path></svg>`;

export class UIManager {
  engine = null;
  mmdManager = null;
  xrManager = null;
  _motionApplyInFlight = false;
  _audioByDirAndBase = new Set();
  _audioByBase = new Set();
  _resourceMonitorTimer = null;
  _consoleScrollRaf = 0;
  _originalConsole = null;
  _zipModelSelectCancel = null;
  _disposables = [];

  // DOM要素の保持
  colorInput = null;
  backgroundModeSelect = null;
  gravityMagnitudeInput = null;
  gravityMagnitudeValue = null;
  vrPassthroughInput = null;
  autoPlayOnMotionToggle = null;
  physicsDisableToggle = null;

  viewerLoading = null;
  statusText = null;
  fullscreenButton = null;
  overlayVrButton = null;

  assetsDirectoryInput = null;
  assetsPathDisplay = null;
  assetsFoldersList = null;
  assetsRescanButton = null;
  assetsReconnectAllButton = null;
  dropOverlay = null;
  deployedModelsList = null;
  assetWorkspace = null;
  _dragDepth = 0;

  addModelWindowButton = null;
  modelSelectModal = null;
  closeModelModal = null;
  modalModelList = null;

  assetsFiles = [];

  overlayPlaybackButton = null;
  overlayResetButton = null;

  // シーン管理要素
  sceneSaveButton = null;
  sceneLoadButton = null;
  savedScenesList = null;
  sceneInput = null;

  // コンソール要素
  consoleClearButton = null;
  consoleCopyButton = null;
  consoleAutoscrollToggle = null;
  consoleLogContainer = null;

  constructor(engine, mmdManager, xrManager) {
    this.engine = engine;
    this.mmdManager = mmdManager;
    this.xrManager = xrManager;

    this.initElements();
    this.initAssetWorkspace();
    this.setupEvents();
    this.setupDragAndDrop();
    this.setupSidebarResize();
    this.assetWorkspace.restore();
    this.setupConsoleHook();
  }

  _addGlobalListener(target, type, listener, options) {
    target.addEventListener(type, listener, options);
    this._disposables.push(() => target.removeEventListener(type, listener, options));
  }

  _loadSceneBaseSettings() {
    try {
      const raw = localStorage.getItem(SCENE_BASE_SETTINGS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  _persistSceneBaseSettings() {
    try {
      const data = {
        backgroundColor: this.colorInput ? this.colorInput.value : "#0b1118",
        backgroundMode: this.backgroundModeSelect ? this.backgroundModeSelect.value : "grid",
        gravity: this.gravityMagnitudeInput ? parseFloat(this.gravityMagnitudeInput.value) : 9.8,
        breastPhysicsEnabled: this.breastPhysicsToggle ? this.breastPhysicsToggle.checked : true,
        breastPhysicsInertia: this.breastPhysicsInertiaInput ? parseFloat(this.breastPhysicsInertiaInput.value) : 1.0
      };
      localStorage.setItem(SCENE_BASE_SETTINGS_KEY, JSON.stringify(data));
    } catch (_) {
      // ignore
    }
  }

  initElements() {
    this.colorInput = document.querySelector(".color-input");
    this.backgroundModeSelect = document.querySelector(".mode-select");

    this._initGraphicsControls();

    // 旧システムUIの永続化キー（画質上限・シャドウ解像度）を掃除
    localStorage.removeItem("pixel-ratio");
    localStorage.removeItem("shadow-resolution");

    this.gravityMagnitudeInput = document.querySelector(".gravity-magnitude-input");
    this.gravityMagnitudeValue = document.querySelector(".gravity-magnitude-value");
    this.breastPhysicsToggle = document.querySelector(".breast-physics-toggle");
    this.breastPhysicsInertiaInput = document.querySelector(".breast-physics-inertia-input");
    this.breastPhysicsInertiaValue = document.querySelector(".breast-physics-inertia-value");

    // 背景・重力・胸物理の永続化設定を復元してエンジンへ同期
    const baseSettings = this._loadSceneBaseSettings();
    const bgColor = typeof baseSettings.backgroundColor === "string" ? baseSettings.backgroundColor : "#0b1118";
    if (this.colorInput) this.colorInput.value = bgColor;
    this.engine?.setBackgroundColor?.(bgColor);

    const bgMode = baseSettings.backgroundMode === "solid" ? "solid" : "grid";
    if (this.backgroundModeSelect) this.backgroundModeSelect.value = bgMode;
    this.engine?.setBackgroundMode?.(bgMode);

    const gravity = typeof baseSettings.gravity === "number" && !Number.isNaN(baseSettings.gravity)
      ? Math.min(50.0, Math.max(0.1, baseSettings.gravity))
      : 9.8;
    if (this.gravityMagnitudeInput) this.gravityMagnitudeInput.value = String(gravity);
    if (this.gravityMagnitudeValue) this.gravityMagnitudeValue.textContent = gravity.toFixed(1);
    this.engine?.setGravity?.(gravity);

    const breastEnabled = baseSettings.breastPhysicsEnabled !== undefined ? Boolean(baseSettings.breastPhysicsEnabled) : true;
    const breastInertia = typeof baseSettings.breastPhysicsInertia === "number" && !Number.isNaN(baseSettings.breastPhysicsInertia)
      ? Math.min(10.0, Math.max(0.0, baseSettings.breastPhysicsInertia))
      : 1.0;
    if (this.breastPhysicsToggle) this.breastPhysicsToggle.checked = breastEnabled;
    if (this.breastPhysicsInertiaInput) this.breastPhysicsInertiaInput.value = String(breastInertia);
    if (this.breastPhysicsInertiaValue) this.breastPhysicsInertiaValue.textContent = breastInertia.toFixed(1);
    this.mmdManager?.updateBreastPhysicsSettings?.(breastEnabled, breastInertia);

    this.vrPassthroughInput = document.querySelector(".vr-passthrough-toggle");
    if (this.vrPassthroughInput) {
      const isEnabled = localStorage.getItem("vr-passthrough-enabled") === "true";
      this.vrPassthroughInput.checked = isEnabled;
    }

    this.autoPlayOnMotionToggle = document.querySelector(".auto-play-on-motion-toggle");
    if (this.autoPlayOnMotionToggle) {
      this.autoPlayOnMotionToggle.checked = localStorage.getItem("auto-play-on-motion") === "true";
    }

    this.motionLoopToggle = document.querySelector(".motion-loop-toggle");
    if (this.motionLoopToggle) {
      const isLoop = localStorage.getItem("motion-loop-enabled") === "true";
      this.motionLoopToggle.checked = isLoop;
      this.mmdManager.setLoopEnabled(isLoop);
    }

    this.resourceMonitorToggle = document.querySelector(".resource-monitor-toggle");
    this.resourceMonitorOverlay = document.getElementById("resource-monitor-overlay");
    this.monitorFps = document.getElementById("monitor-fps");
    this.monitorMem = document.getElementById("monitor-mem");
    this.monitorMemContainer = document.getElementById("monitor-mem-container");
    this.monitorDraw = document.getElementById("monitor-draw");
    this.monitorUpdate = document.getElementById("monitor-update");
    if (this.resourceMonitorToggle) {
      const isEnabled = localStorage.getItem("resource-monitor-enabled") === "true";
      this.resourceMonitorToggle.checked = isEnabled;
      if (isEnabled) {
        this.resourceMonitorOverlay?.removeAttribute("hidden");
        this.startResourceMonitor();
      } else {
        this.resourceMonitorOverlay?.setAttribute("hidden", "");
        this.engine?.setPerformanceMonitoringEnabled?.(false);
      }
    }

    this.physicsDisableToggle = document.querySelector(".physics-disable-toggle");
    if (this.physicsDisableToggle) {
      const isDisable = localStorage.getItem("physics-disable-globally") === "true";
      this.physicsDisableToggle.checked = isDisable;
      this.mmdManager.setPhysicsDisableGlobally(isDisable);
    }

    this.fpsLimitToggle = document.querySelector(".fps-limit-toggle");
    this.fpsLimitInput = document.querySelector(".fps-limit-input");
    if (this.fpsLimitToggle && this.fpsLimitInput) {
      const isEnabled = localStorage.getItem("fps-limit-enabled") === "true";
      const savedVal = localStorage.getItem("fps-limit-value") || "60";

      this.fpsLimitToggle.checked = isEnabled;
      this.fpsLimitInput.value = savedVal;

      this.fpsLimitInput.disabled = !isEnabled;

      if (this.engine) {
        this.engine.setFpsLimit(isEnabled ? parseInt(savedVal, 10) : null);
      }
    }

    this.viewerLoading = document.querySelector(".viewer-loading");
    this.statusText = document.querySelector(".status");
    this.fullscreenButton = document.querySelector(".fullscreen-toggle");
    this.overlayVrButton = document.getElementById("overlay-vr-button");

    this.assetsDirectoryInput = document.getElementById("assets-directory-input");
    this.assetsPathDisplay = document.getElementById("assets-path-display");
    this.assetsFoldersList = document.getElementById("assets-folders-list");
    this.assetsRescanButton = document.getElementById("assets-rescan-button");
    this.assetsReconnectAllButton = document.getElementById("assets-reconnect-all-button");
    this.dropOverlay = document.getElementById("drop-overlay");
    this.deployedModelsList = document.getElementById("deployed-models-list");

    this.addModelWindowButton = document.getElementById("add-model-window-button");
    this.modelSelectModal = document.getElementById("model-select-modal");
    this.closeModelModal = document.getElementById("close-model-modal");
    this.modalModelList = document.getElementById("modal-model-list");

    // オーバーレイの再生・リセットボタン
    this.overlayPlaybackButton = document.querySelector(".overlay-playback-toggle");
    this.overlayResetButton = document.querySelector(".overlay-reset-button");

    // シーン管理DOMの初期化
    this.sceneSaveButton = document.getElementById("scene-save-button");
    this.sceneLoadButton = document.getElementById("scene-load-button");
    this.savedScenesList = document.getElementById("saved-scenes-list");
    this.sceneInput = document.querySelector(".scene-input");

    // コンソールDOMの初期化
    this.consoleClearButton = document.getElementById("console-clear-button");
    this.consoleCopyButton = document.getElementById("console-copy-button");
    this.consoleAutoscrollToggle = document.getElementById("console-autoscroll-toggle");
    this.consoleBonelogToggle = document.getElementById("console-bonelog-toggle");
    if (this.consoleBonelogToggle) {
      this.consoleBonelogToggle.checked = false;
      this.consoleBonelogToggle.addEventListener("change", (e) => {
        if (this.mmdManager) {
          this.mmdManager.boneLogEnabled = e.target.checked;
        }
      });
    }
    this.consoleLogContainer = document.getElementById("console-log-container");

    this.updateDeployedModelsList();
    this.updateSavedScenesList();
    this.updatePlaybackControls();
  }

  setupSidebarResize() {
    const DEFAULT_WIDTH = 280;
    const MIN_WIDTH = 200;
    const STORAGE_KEY = "webmmd-sidebar-width";
    const resizer = document.querySelector(".sidebar-resizer");
    if (!resizer) return;

    const isDesktopLayout = () =>
      window.matchMedia("(min-width: 761px) and (orientation: landscape)").matches;

    const clampWidth = (width) => {
      const maxWidth = Math.max(MIN_WIDTH, Math.floor(window.innerWidth * 0.5));
      return Math.min(maxWidth, Math.max(MIN_WIDTH, Math.round(width)));
    };

    const getCurrentWidth = () => {
      const raw = getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width");
      const parsed = parseInt(raw, 10);
      return Number.isNaN(parsed) ? DEFAULT_WIDTH : parsed;
    };

    const applyWidth = (width, { save = false, notify = true } = {}) => {
      const next = clampWidth(width);
      const prev = getCurrentWidth();
      document.documentElement.style.setProperty("--sidebar-width", `${next}px`);
      if (save) {
        try {
          localStorage.setItem(STORAGE_KEY, String(next));
        } catch (e) {
          console.warn("Failed to save sidebar width:", e);
        }
      }
      if (notify && next !== prev) {
        window.dispatchEvent(new Event("resize"));
      }
      return next;
    };

    let dragging = false;
    let moveRaf = 0;
    let lastClientX = 0;

    const onPointerMove = (e) => {
      if (!dragging) return;
      lastClientX = e.clientX;
      if (moveRaf) return;
      moveRaf = requestAnimationFrame(() => {
        moveRaf = 0;
        applyWidth(lastClientX);
      });
    };

    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove("sidebar-resizing");
      if (moveRaf) {
        cancelAnimationFrame(moveRaf);
        moveRaf = 0;
      }
      applyWidth(lastClientX, { save: true });
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
      window.removeEventListener("blur", finishDrag);
    };

    resizer.addEventListener("pointerdown", (e) => {
      if (!isDesktopLayout() || e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      lastClientX = e.clientX;
      document.body.classList.add("sidebar-resizing");
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", finishDrag);
      window.addEventListener("pointercancel", finishDrag);
      window.addEventListener("blur", finishDrag);
    });

    resizer.addEventListener("dblclick", () => {
      if (!isDesktopLayout()) return;
      applyWidth(DEFAULT_WIDTH, { save: true });
    });

    resizer.addEventListener("keydown", (e) => {
      if (!isDesktopLayout()) return;
      const step = e.shiftKey ? 40 : 16;
      const current = getCurrentWidth();
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        applyWidth(current - step, { save: true });
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        applyWidth(current + step, { save: true });
      } else if (e.key === "Home") {
        e.preventDefault();
        applyWidth(DEFAULT_WIDTH, { save: true });
      }
    });

    this._addGlobalListener(window, "resize", () => {
      if (!isDesktopLayout()) return;
      applyWidth(getCurrentWidth(), { notify: false });
    });

    this._disposables.push(() => {
      if (dragging) finishDrag();
    });
  }

  async _clearServiceWorkerAndCaches() {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const registration of registrations) {
        await registration.unregister();
      }
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      for (const key of keys) {
        await caches.delete(key);
      }
    }
  }

  _loadSavedScenes() {
    const raw = localStorage.getItem(SAVED_SCENES_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  _upsertSavedScene(sceneName, yamlStr) {
    const savedScenes = this._loadSavedScenes();
    const existingIdx = savedScenes.findIndex(s => s.name === sceneName);
    if (existingIdx !== -1) {
      savedScenes[existingIdx].data = yamlStr;
      savedScenes[existingIdx].date = Date.now();
    } else {
      savedScenes.push({
        name: sceneName,
        data: yamlStr,
        date: Date.now()
      });
    }
    localStorage.setItem(SAVED_SCENES_KEY, JSON.stringify(savedScenes));
    this.updateSavedScenesList();
  }

  _getMeshRotationDegrees(mesh) {
    if (mesh.rotationQuaternion) {
      const euler = mesh.rotationQuaternion.toEulerAngles();
      return [
        (euler.x * 180) / Math.PI,
        (euler.y * 180) / Math.PI,
        (euler.z * 180) / Math.PI
      ];
    }
    return [
      (mesh.rotation.x * 180) / Math.PI,
      (mesh.rotation.y * 180) / Math.PI,
      (mesh.rotation.z * 180) / Math.PI
    ];
  }

  setupEvents() {
    // モーダルの開閉イベント登録
    this.addModelWindowButton?.addEventListener("click", async () => {
      if (!(await this.ensureAssetsAccess())) return;
      this.modelSelectModal?.removeAttribute("hidden");
    });
    this.closeModelModal?.addEventListener("click", () => {
      this.modelSelectModal?.setAttribute("hidden", "");
    });
    this.modelSelectModal?.addEventListener("click", (e) => {
      if (e.target === this.modelSelectModal) {
        this.modelSelectModal?.setAttribute("hidden", "");
      }
    });

    // アセットフォルダ追加ボタンのクリック
    const assetsOpenButton = document.getElementById("assets-open-button");
    if (assetsOpenButton) {
      assetsOpenButton.addEventListener("click", async () => {
        if (this.assetWorkspace?.supportsDirectoryPicker) {
          try {
            this.showLoading(true, "アセットフォルダをスキャン中...");
            await this.assetWorkspace.pickAndAddFolder();
          } catch (err) {
            if (err?.name !== "AbortError") {
              console.error(err);
              this.setStatusText(`アセットフォルダ選択エラー: ${err.message}`);
            }
          } finally {
            this.showLoading(false);
          }
        } else {
          this.assetsDirectoryInput?.click();
        }
      });
    }

    // 再スキャンボタン
    this.assetsRescanButton?.addEventListener("click", async () => {
      if (!this.assetWorkspace) return;
      this.showLoading(true, "アセットフォルダを再スキャン中...");
      try {
        await this.assetWorkspace.rescanAll({ silent: false, reason: "manual" });
      } finally {
        this.showLoading(false);
      }
    });

    // 未許可フォルダの一括再接続ボタン
    this.assetsReconnectAllButton?.addEventListener("click", async () => {
      if (!this.assetWorkspace) return;
      this.showLoading(true, "アセットフォルダへ再接続中...");
      try {
        await this.assetWorkspace.ensureAccess();
      } finally {
        this.showLoading(false);
      }
    });

    // アセットフォルダ選択イベント（非対応ブラウザ用フォールバック）
    this.assetsDirectoryInput?.addEventListener("change", async () => {
      if (this.assetsDirectoryInput.files && this.assetsDirectoryInput.files.length > 0) {
        await this.assetWorkspace?.setFallbackFiles(this.assetsDirectoryInput.files);
      }
    });

    // リソースモニタトグルイベント
    this.resourceMonitorToggle?.addEventListener("change", () => {
      const isChecked = this.resourceMonitorToggle.checked;
      localStorage.setItem("resource-monitor-enabled", isChecked ? "true" : "false");
      if (isChecked) {
        this.resourceMonitorOverlay?.removeAttribute("hidden");
        this.startResourceMonitor();
      } else {
        this.resourceMonitorOverlay?.setAttribute("hidden", "");
        this.stopResourceMonitor();
      }
    });

    // 物理演算完全無効化トグルイベント
    this.physicsDisableToggle?.addEventListener("change", () => {
      const isChecked = this.physicsDisableToggle.checked;
      localStorage.setItem("physics-disable-globally", isChecked ? "true" : "false");
      this.mmdManager.setPhysicsDisableGlobally(isChecked);
      this.setStatusText(`物理演算を${isChecked ? "完全に無効化" : "有効化"}しました。`);
    });

    // FPS制限トグルイベント
    this.fpsLimitToggle?.addEventListener("change", () => {
      const isChecked = this.fpsLimitToggle.checked;
      localStorage.setItem("fps-limit-enabled", isChecked ? "true" : "false");
      if (this.fpsLimitInput) {
        this.fpsLimitInput.disabled = !isChecked;
      }

      if (this.engine) {
        const val = this.fpsLimitInput ? parseInt(this.fpsLimitInput.value, 10) : 60;
        this.engine.setFpsLimit(isChecked ? val : null);
      }
    });

    // FPS制限入力値変更イベント
    this.fpsLimitInput?.addEventListener("input", () => {
      let val = parseInt(this.fpsLimitInput.value, 10);
      if (isNaN(val)) return;

      let targetVal = val;
      if (targetVal < 1) targetVal = 1;
      if (targetVal > 240) targetVal = 240;

      localStorage.setItem("fps-limit-value", targetVal.toString());

      if (this.engine && this.fpsLimitToggle && this.fpsLimitToggle.checked) {
        this.engine.setFpsLimit(targetVal);
      }
    });

    this.fpsLimitInput?.addEventListener("blur", () => {
      let val = parseInt(this.fpsLimitInput.value, 10);
      if (isNaN(val) || val < 1) {
        val = 60;
      } else if (val > 240) {
        val = 240;
      }
      this.fpsLimitInput.value = val;
      localStorage.setItem("fps-limit-value", val.toString());

      if (this.engine && this.fpsLimitToggle && this.fpsLimitToggle.checked) {
        this.engine.setFpsLimit(val);
      }
    });

    // 再生・一時停止
    const togglePlay = () => {
      this.mmdManager.unlockAudios();
      if (this.mmdManager.isPlaying) {
        this.mmdManager.pause();
        this.setPlayButtonText("再生");
      } else {
        this.mmdManager.play();
        this.setPlayButtonText("一時停止");
      }
    };
    this.overlayPlaybackButton?.addEventListener("click", togglePlay);

    // アプリ全体の最初のインタラクションでオーディオのロック解除を試みる
    const unlockAllOnFirstInteraction = () => {
      this.mmdManager.unlockAudios();
      document.removeEventListener("click", unlockAllOnFirstInteraction);
      document.removeEventListener("touchstart", unlockAllOnFirstInteraction);
    };
    this._addGlobalListener(document, "click", unlockAllOnFirstInteraction);
    this._addGlobalListener(document, "touchstart", unlockAllOnFirstInteraction);

    // リセット
    const reset = () => {
      this.mmdManager.reset();
    };
    this.overlayResetButton?.addEventListener("click", reset);

    // 背景色
    this.colorInput?.addEventListener("input", () => {
      this.engine.setBackgroundColor(this.colorInput.value);
    });
    this.colorInput?.addEventListener("change", () => {
      this._persistSceneBaseSettings();
    });

    // 背景モード
    this.backgroundModeSelect?.addEventListener("change", () => {
      this.engine.setBackgroundMode(this.backgroundModeSelect.value);
      this._persistSceneBaseSettings();
    });

    this._setupGraphicsEvents();

    // 重力
    this.gravityMagnitudeInput?.addEventListener("input", () => {
      const magnitude = parseFloat(this.gravityMagnitudeInput.value);
      if (this.gravityMagnitudeValue) {
        this.gravityMagnitudeValue.textContent = magnitude.toFixed(1);
      }
      this.engine.setGravity(magnitude);
    });
    this.gravityMagnitudeInput?.addEventListener("change", () => {
      this._persistSceneBaseSettings();
    });

    // 胸の物理演算トグル
    this.breastPhysicsToggle?.addEventListener("change", () => {
      const enabled = this.breastPhysicsToggle.checked;
      const inertia = this.breastPhysicsInertiaInput ? parseFloat(this.breastPhysicsInertiaInput.value) : 1.0;
      this.mmdManager.updateBreastPhysicsSettings(enabled, inertia);
      this._persistSceneBaseSettings();
    });

    // 胸の慣性力倍率
    this.breastPhysicsInertiaInput?.addEventListener("input", () => {
      const inertia = parseFloat(this.breastPhysicsInertiaInput.value);
      if (this.breastPhysicsInertiaValue) {
        this.breastPhysicsInertiaValue.textContent = inertia.toFixed(1);
      }
      const enabled = this.breastPhysicsToggle ? this.breastPhysicsToggle.checked : true;
      this.mmdManager.updateBreastPhysicsSettings(enabled, inertia);
    });
    this.breastPhysicsInertiaInput?.addEventListener("change", () => {
      this._persistSceneBaseSettings();
    });

    // パススルー
    this.vrPassthroughInput?.addEventListener("change", () => {
      const isChecked = this.vrPassthroughInput.checked;
      localStorage.setItem("vr-passthrough-enabled", isChecked ? "true" : "false");
      this.xrManager.setPassthroughEnabled(isChecked);
    });

    // モーション自動再生
    this.autoPlayOnMotionToggle?.addEventListener("change", () => {
      localStorage.setItem("auto-play-on-motion", this.autoPlayOnMotionToggle.checked);
    });

    // モーションループ再生
    this.motionLoopToggle?.addEventListener("change", () => {
      const isChecked = this.motionLoopToggle.checked;
      localStorage.setItem("motion-loop-enabled", isChecked ? "true" : "false");
      this.mmdManager.setLoopEnabled(isChecked);
    });

    // フルスクリーン切り替え
    this.fullscreenButton?.addEventListener("click", () => {
      const isFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement || document.body.classList.contains("pseudo-fullscreen"));

      if (!isFullscreen) {
        const docElm = document.documentElement;
        if (docElm.requestFullscreen) {
          docElm.requestFullscreen().catch((err) => {
            console.warn(`Fullscreen error: ${err.message}`);
            this.enterPseudoFullscreen();
          });
        } else if (docElm.webkitRequestFullscreen) {
          docElm.webkitRequestFullscreen();
        } else {
          this.enterPseudoFullscreen();
        }
      } else {
        if (document.body.classList.contains("pseudo-fullscreen")) {
          this.exitPseudoFullscreen();
        } else if (document.exitFullscreen) {
          document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      }
    });

    const onFullscreenChange = () => {
      const isNativeFullscreen = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (isNativeFullscreen) {
        this.fullscreenButton?.classList.add("overlay-button--active");
      } else if (!document.body.classList.contains("pseudo-fullscreen")) {
        this.fullscreenButton?.classList.remove("overlay-button--active");
      }
      window.dispatchEvent(new Event("resize"));
    };

    this._addGlobalListener(document, "fullscreenchange", onFullscreenChange);
    this._addGlobalListener(document, "webkitfullscreenchange", onFullscreenChange);

    this._addGlobalListener(window, "keydown", (e) => {
      if (e.key !== "Escape") return;
      if (this._zipModelSelectCancel) {
        this._zipModelSelectCancel();
        return;
      }
      if (this.modelSelectModal && !this.modelSelectModal.hasAttribute("hidden")) {
        this.modelSelectModal.setAttribute("hidden", "");
        return;
      }
      if (document.body.classList.contains("pseudo-fullscreen")) {
        this.exitPseudoFullscreen();
      }
    });

    // パネルの折りたたみ制御
    const panelHeaders = document.querySelectorAll(".panel-header");
    let panelStates = {};
    try {
      const saved = localStorage.getItem("webmmd-panel-states");
      if (saved) {
        panelStates = JSON.parse(saved);
      }
    } catch (e) {
      console.warn("Failed to load panel states:", e);
    }

    panelHeaders.forEach(header => {
      const panel = header.closest(".panel");
      if (panel) {
        const sectionId = panel.getAttribute("data-section-id");
        if (sectionId && panelStates[sectionId] !== undefined) {
          if (panelStates[sectionId]) {
            panel.classList.add("collapsed");
          } else {
            panel.classList.remove("collapsed");
          }
        }

        header.addEventListener("click", () => {
          panel.classList.toggle("collapsed");
          const currentSectionId = panel.getAttribute("data-section-id");
          if (currentSectionId) {
            try {
              const saved = localStorage.getItem("webmmd-panel-states");
              const states = saved ? JSON.parse(saved) : {};
              states[currentSectionId] = panel.classList.contains("collapsed");
              localStorage.setItem("webmmd-panel-states", JSON.stringify(states));
            } catch (e) {
              console.warn("Failed to save panel states:", e);
            }
          }
        });
      }
    });

    // アプリのキャッシュ強制更新ボタン
    const clearSwBtn = document.querySelector(".clear-service-worker-button");
    clearSwBtn?.addEventListener("click", async () => {
      if (confirm("アプリのキャッシュを強制更新してリロードしますか？\n\n※アセットフォルダやシーンなどのユーザーデータは削除されません。")) {
        this.showLoading(true, "キャッシュを強制クリア中...");
        try {
          await this._clearServiceWorkerAndCaches();
          window.location.reload();
        } catch (err) {
          console.error("Failed to clear service worker:", err);
          alert("キャッシュのクリアに失敗しました: " + err.message);
          this.showLoading(false);
        }
      }
    });

    // ユーザーデータ完全リセットボタン
    const resetUserDataBtn = document.querySelector(".reset-user-data-button");
    resetUserDataBtn?.addEventListener("click", async () => {
      if (confirm("すべてのユーザーデータをリセットしますか？\n\n・アセットフォルダの設定\n・保存済みシーン\n・アプリキャッシュ\n\n⚠️ この操作は元に戻せません。初回訪問時の状態に戻ります。")) {
        this.showLoading(true, "ユーザーデータをリセット中...");
        try {
          await resetAllData();
          localStorage.clear();
          await this._clearServiceWorkerAndCaches();
          window.location.reload();
        } catch (err) {
          console.error("Failed to reset user data:", err);
          this.setStatusText("リセットに失敗しました。");
          this.showLoading(false);
        }
      }
    });

    // シーン保存イベント
    this.sceneSaveButton?.addEventListener("click", () => {
      const sceneName = prompt("シーン名を入力してください", `シーン_${new Date().toLocaleString()}`);
      if (!sceneName) return;

      try {
        const yamlStr = this.serializeCurrentScene();
        this._upsertSavedScene(sceneName, yamlStr);
        this.setStatusText(`シーン「${sceneName}」を保存しました。`);
      } catch (e) {
        console.error(e);
        this.setStatusText(`シーンの保存に失敗しました: ${e.message}`);
      }
    });

    // シーン読み込みボタン（ファイル選択ダイアログを開く）
    this.sceneLoadButton?.addEventListener("click", async () => {
      // ファイル選択前に権限を確保（change ハンドラではユーザージェスチャが失われるため）
      if (!(await this.ensureAssetsAccess())) return;
      this.sceneInput?.click();
    });

    // シーンファイル選択時
    this.sceneInput?.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async (evt) => {
        try {
          const yamlStr = evt.target.result;
          const sceneData = yaml.load(yamlStr);
          await this.applySceneData(sceneData);

          // 読み込んだシーンをlocalStorageに保存する
          const sceneName = file.name.replace(/\.[^/.]+$/, "");
          try {
            this._upsertSavedScene(sceneName, yamlStr);
          } catch (saveErr) {
            console.warn("シーンの自動保存に失敗しました:", saveErr);
          }

          this.setStatusText(`シーンファイル「${file.name}」から復元しました。`);
        } catch (err) {
          console.error(err);
          this.setStatusText(`シーンのパース/復元に失敗しました: ${err.message}`);
        }
      };
      reader.readAsText(file);
      this.sceneInput.value = "";
    });

  }

  showZipModelSelect(pmxNames) {
    if (this._zipModelSelectCancel) {
      this._zipModelSelectCancel();
    }

    return new Promise((resolve) => {
      const modal = document.getElementById("zip-model-select-modal");
      const listContainer = document.getElementById("modal-zip-model-list");
      const closeBtn = document.getElementById("close-zip-model-modal");

      if (!modal || !listContainer) {
        resolve(null);
        return;
      }

      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        this._zipModelSelectCancel = null;
        modal.setAttribute("hidden", "");
        if (closeBtn) closeBtn.onclick = null;
        modal.onclick = null;
        resolve(result);
      };

      this._zipModelSelectCancel = () => finish(null);

      listContainer.innerHTML = "";

      pmxNames.forEach(name => {
        const item = document.createElement("div");
        item.className = "model-item";

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "action-button";
        btn.style.width = "100%";
        btn.style.textAlign = "left";
        btn.textContent = name;

        btn.addEventListener("click", () => finish(name));

        item.appendChild(btn);
        listContainer.appendChild(item);
      });

      if (closeBtn) closeBtn.onclick = () => finish(null);
      modal.onclick = (e) => {
        if (e.target === modal) {
          finish(null);
        }
      };

      modal.removeAttribute("hidden");
    });
  }

  async handleModelLoad(files) {
    this.showLoading(true, "ファイルを展開・準備中...");
    this.setStatusText("アセットを解析中...");

    try {
      let pmxName = null;
      const fileList = Array.from(files);
      const zipFile = fileList.find(f => f.name.toLowerCase().endsWith(".zip"));

      if (zipFile) {
        const tZipStart = performance.now();
        this.setStatusText("ZIPアーカイブの目次を確認中...");
        const toc = await listZipEntries(zipFile);
        const pmxEntries = toc.filter(e => e.name.toLowerCase().endsWith(".pmx"));
        if (pmxEntries.length === 0) throw new Error("ZIPの中に .pmx ファイルが見つかりません");

        let targetPmxPath = pmxEntries[0].path;
        pmxName = pmxEntries[0].name;
        if (pmxEntries.length > 1) {
          this.showLoading(false);
          const selectedName = await this.showZipModelSelect(pmxEntries.map(e => e.name));
          if (!selectedName) {
            this.setStatusText("モデルの選択がキャンセルされました。");
            return;
          }
          const matched = pmxEntries.find(e => e.name === selectedName);
          targetPmxPath = matched ? matched.path : selectedName;
          pmxName = selectedName;
          this.showLoading(true, "ZIP内の必要ファイルを解凍中...");
        } else {
          this.showLoading(true, "ZIP内の必要ファイルを解凍中...");
        }

        this.setStatusText("ZIPアーカイブを高速解凍中...");
        const entries = await extractZipEntries(zipFile, { targetPmxPath });
        this.mmdManager.addFiles(entries);
        console.info(
          `[Perf] ZIP解凍 (${zipFile.name}): ${(performance.now() - tZipStart).toFixed(0)}ms (${entries.length}ファイル)`
        );
      } else {
        this.mmdManager.addFiles(fileList);
        const pmxFile = fileList.find(f => f.name.toLowerCase().endsWith(".pmx"));
        if (!pmxFile) throw new Error("選択されたファイルの中に .pmx ファイルが見つかりません");
        pmxName = pmxFile.webkitRelativePath || pmxFile.name;
      }

      this.setStatusText("モデルデータを読み込み中...");
      await this.mmdManager.loadModel(pmxName, zipFile ? zipFile.name : null);

      this.updateDeployedModelsList();
      this.updatePlaybackControls();

      this.setStatusText("モデルのロードが完了しました。モーションを選択してください。");
    } catch (e) {
      this.setStatusText(`エラー: ${e.message}`);
      console.error(e);
    } finally {
      this.showLoading(false);
    }
  }

  async handleMotionLoadForModel(file, modelId) {
    if (this._motionApplyInFlight) {
      this.setStatusText("別のモーション適用処理中です。完了してから再試行してください。");
      return;
    }

    // 明示指定の ID がマップに無い＝UI が古い可能性が高いので一覧を同期して再試行を促す
    let resolvedId = modelId;
    if (!resolvedId) {
      resolvedId = this.mmdManager.activeModelId;
    }
    if (!resolvedId || !this.mmdManager.deployedModels.has(resolvedId)) {
      this.updateDeployedModelsList();
      const available = Array.from(this.mmdManager.deployedModels.keys()).join(", ") || "(なし)";
      const msg = `モーション適用先のモデルが見つかりません (指定: ${modelId ?? "なし"}, 配置中: ${available})。一覧を更新しました。もう一度適用してください。`;
      this.setStatusText(msg);
      console.error(msg);
      return;
    }

    this._motionApplyInFlight = true;
    this.showLoading(true, "モーションを適用中...");
    try {
      this.mmdManager.addFiles([file]);
      const motionPath = file.webkitRelativePath || file.name;
      this.setStatusText(`モーション ${file.name} を読み込み中...`);
      await this.mmdManager.loadMotion(motionPath, resolvedId);

      this.updateDeployedModelsList();
      this.setStatusText("モーションの適用が完了しました。再生ボタンを押してください。");

      if (this.autoPlayOnMotionToggle && this.autoPlayOnMotionToggle.checked) {
        if (!this.mmdManager.isPlaying) {
          this.mmdManager.play();
        }
      }
      this.updatePlaybackControls();
    } catch (e) {
      this.setStatusText(`エラー: ${e.message}`);
      console.error(e);
      this.updateDeployedModelsList();
      this.updatePlaybackControls();
    } finally {
      this._motionApplyInFlight = false;
      this.showLoading(false);
    }
  }

  showLoading(show, text = "読み込み中...") {
    if (this.viewerLoading) {
      this.viewerLoading.hidden = !show;
      const spinnerText = this.viewerLoading.querySelector(".viewer-loading__text");
      if (spinnerText) spinnerText.textContent = text;
    }
  }

  setStatusText(text) {
    if (this.statusText) {
      this.statusText.textContent = text;
    }
  }

  setPlayButtonText(text) {
    if (!this.overlayPlaybackButton) return;
    const isPause = text === "一時停止";
    this.overlayPlaybackButton.setAttribute("aria-label", isPause ? "一時停止" : "再生");
    this.overlayPlaybackButton.innerHTML = isPause ? PAUSE_ICON_SVG : PLAY_ICON_SVG;
  }

  updatePlaybackControls() {
    const hasModels = Boolean(this.mmdManager && this.mmdManager.deployedModels.size > 0);
    let hasMotion = false;
    if (hasModels) {
      for (const model of this.mmdManager.deployedModels.values()) {
        if (model.motions && model.motions.size > 0) {
          hasMotion = true;
          break;
        }
      }
      if (!hasMotion && this.mmdManager.activeCameraMotion) {
        hasMotion = true;
      }
    }

    if (this.overlayResetButton) {
      this.overlayResetButton.disabled = !hasModels;
    }
    if (this.overlayPlaybackButton) {
      this.overlayPlaybackButton.disabled = !hasMotion;
    }

    if (!hasMotion && this.mmdManager?.isPlaying) {
      this.mmdManager.pause();
    }
    this.setPlayButtonText(this.mmdManager?.isPlaying && hasMotion ? "一時停止" : "再生");
  }

  _rebuildAudioIndex(files) {
    this._audioByDirAndBase.clear();
    this._audioByBase.clear();
    for (const f of files || []) {
      if (!AUDIO_FILE_RE.test(f.name)) continue;
      const normalized = String(f.webkitRelativePath || f.name).replace(/\\/g, "/");
      const lastSlash = normalized.lastIndexOf("/");
      const dir = lastSlash !== -1 ? normalized.substring(0, lastSlash).toLowerCase() : "";
      const base = this.getFileBaseName(normalized);
      if (dir) {
        this._audioByDirAndBase.add(`${dir}/${base}`);
      }
      this._audioByBase.add(base);
    }
  }

  async handleAssetsDirectorySelected(files, { silent = false } = {}) {
    if (!silent) {
      this.showLoading(true, "アセットフォルダを解析中...");
    }
    try {
      const fileList = Array.from(files || []);
      this.assetsFiles = fileList;
      this._rebuildAudioIndex(fileList);
      // MmdManagerにすべてのファイルを登録
      this.mmdManager.addFiles(fileList);

      // アセットモデルリストの更新
      this.updateAssetsModelList(fileList);

      // 配置済みモデルのモーション一覧も最新のアセット内容に同期する
      if (this.mmdManager.deployedModels.size > 0) {
        this.updateDeployedModelsList();
      }

      if (!silent) {
        this.setStatusText(`アセットを読み込みました（ファイル数: ${fileList.length}）。`);
      }
    } catch (e) {
      this.setStatusText(`アセット解析エラー: ${e.message}`);
      console.error(e);
    } finally {
      if (!silent) {
        this.showLoading(false);
      }
    }
  }

  _isInFolderMatching(file, keyword) {
    const path = (file.webkitRelativePath || file.name).replace(/\\/g, "/").toLowerCase();
    const lastSlash = path.lastIndexOf("/");
    if (lastSlash === -1) return false;
    return path.slice(0, lastSlash).includes(keyword.toLowerCase());
  }

  updateAssetsModelList(files) {
    if (!this.modalModelList) return;
    this.modalModelList.innerHTML = "";

    const pmxOrZipFiles = files.filter(file => {
      const name = file.name.toLowerCase();
      if (!name.endsWith(".pmx") && !name.endsWith(".zip")) return false;
      return this._isInFolderMatching(file, "model");
    });

    if (pmxOrZipFiles.length === 0) {
      this.modalModelList.innerHTML = `<p class="motion-empty">モデルファイル (.pmx / .zip) が見つかりません。</p>`;
      return;
    }

    pmxOrZipFiles.forEach(file => {
      const item = document.createElement("div");
      item.className = "model-entry";

      const span = document.createElement("span");
      span.textContent = file.name;

      const addBtn = document.createElement("button");
      addBtn.textContent = "追加";
      addBtn.className = "action-button";
      addBtn.style.width = "auto";
      addBtn.style.minHeight = "24px";
      addBtn.style.padding = "2px 8px";
      addBtn.style.fontSize = "11px";
      addBtn.addEventListener("click", async () => {
        this.modelSelectModal?.setAttribute("hidden", "");
        await this.handleModelLoad([file]);
      });

      item.appendChild(span);
      item.appendChild(addBtn);
      this.modalModelList.appendChild(item);
    });
  }

  buildMotionTree(vmdFiles) {
    const root = { dirs: new Map(), files: [] };
    const isMultiFolder = (this.assetWorkspace?.folders?.length || 0) > 1;
    for (const file of vmdFiles) {
      const relativePath = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
      const segments = relativePath.split("/");
      segments.pop();
      // 単一フォルダ時は先頭セグメントが共通ルート名のため省略（複数フォルダ時はフォルダ名を残す）
      if (!isMultiFolder && segments.length > 0) segments.shift();

      let node = root;
      for (const dirName of segments) {
        if (!node.dirs.has(dirName)) {
          node.dirs.set(dirName, { dirs: new Map(), files: [] });
        }
        node = node.dirs.get(dirName);
      }
      node.files.push(file);
    }
    return root;
  }

  countMotionFiles(node) {
    let count = node.files.length;
    for (const child of node.dirs.values()) {
      count += this.countMotionFiles(child);
    }
    return count;
  }

  renderMotionGroup(node, container, model, { openGroups = false, openPaths = null, pathPrefix = "" } = {}) {
    const sortedDirs = [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0], "ja"));
    for (const [dirName, child] of sortedDirs) {
      const path = pathPrefix ? `${pathPrefix}/${dirName}` : dirName;
      const details = document.createElement("details");
      details.className = "motion-group";
      details.dataset.motionPath = path;
      if (openGroups || (openPaths && openPaths.has(path))) {
        details.open = true;
      }

      const summary = document.createElement("summary");
      summary.textContent = `${dirName} (${this.countMotionFiles(child)})`;
      details.appendChild(summary);

      const children = document.createElement("div");
      children.className = "motion-group__children";
      details.appendChild(children);

      container.appendChild(details);
      this.renderMotionGroup(child, children, model, { openGroups, openPaths, pathPrefix: path });
    }

    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name, "ja"));
    for (const file of sortedFiles) {
      container.appendChild(this.createMotionEntry(file, model));
    }
  }

  getFileBaseName(fileName) {
    const name = String(fileName).replace(/\\/g, "/");
    const lastSlash = name.lastIndexOf("/");
    const fileNameOnly = lastSlash !== -1 ? name.substring(lastSlash + 1) : name;
    const dotIdx = fileNameOnly.lastIndexOf(".");
    return (dotIdx !== -1 ? fileNameOnly.substring(0, dotIdx) : fileNameOnly).toLowerCase();
  }

  hasCompanionAudio(motionFilePathOrName) {
    const normalized = String(motionFilePathOrName).replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const base = this.getFileBaseName(normalized);
    if (lastSlash !== -1) {
      const dir = normalized.substring(0, lastSlash).toLowerCase();
      return this._audioByDirAndBase.has(`${dir}/${base}`);
    }
    return this._audioByBase.has(base);
  }

  formatMotionDisplayName(fileName) {
    const name = String(fileName).replace(/\\/g, "/");
    const lastSlash = name.lastIndexOf("/");
    const displayName = lastSlash !== -1 ? name.substring(lastSlash + 1) : name;
    return this.hasCompanionAudio(name) ? `♪${displayName}` : displayName;
  }

  createMotionEntry(file, model) {
    const item = document.createElement("div");
    item.className = "motion-entry";

    const motionPath = file.webkitRelativePath || file.name;

    const span = document.createElement("span");
    span.textContent = this.formatMotionDisplayName(motionPath);

    // クロージャ内の model オブジェクトは古くなることがあるため ID 文字列だけ保持する
    const targetModelId = model.id;
    const cleanMotionPath = motionPath.replace(/\\/g, "/").toLowerCase();
    let isApplied = false;
    let matchedKey = motionPath;

    for (const key of model.motions.keys()) {
      if (key.replace(/\\/g, "/").toLowerCase() === cleanMotionPath) {
        isApplied = true;
        matchedKey = key;
        break;
      }
    }

    const applyBtn = document.createElement("button");
    applyBtn.textContent = isApplied ? "解除" : "適用";
    applyBtn.className = "action-button";
    applyBtn.style.width = "auto";
    applyBtn.style.minHeight = "24px";
    applyBtn.style.padding = "2px 8px";
    applyBtn.style.fontSize = "11px";
    if (isApplied) {
      applyBtn.style.background = "#8e3c3c";
      applyBtn.style.borderColor = "#a64949";
    }

    applyBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();

      // DOM 上の親コンテナから現行 ID を優先取得（マテリアル切替後のズレ対策）
      const container = item.closest(".deployed-model-container");
      const liveModelId = container?.dataset?.modelId || targetModelId;
      const liveModel = this.mmdManager.deployedModels.get(liveModelId);

      if (isApplied) {
        if (liveModel?.audio) {
          liveModel.audio.pause();
          liveModel.audio = null;
        }
        this.mmdManager.removeMotion(matchedKey, liveModelId);
        this.updateDeployedModelsList();
        this.updatePlaybackControls();
        this.setStatusText("モーションを解除しました。");
      } else {
        await this.handleMotionLoadForModel(file, liveModelId);
      }
    });

    item.appendChild(span);
    item.appendChild(applyBtn);
    return item;
  }

  _updateActiveModelHighlight() {
    if (!this.deployedModelsList) return;
    const activeId = this.mmdManager?.activeModelId;
    const containers = this.deployedModelsList.querySelectorAll(".deployed-model-container");
    containers.forEach((container) => {
      const isAct = container.dataset.modelId === activeId;
      container.style.border = isAct ? "1px solid #7aa2d8" : "1px solid #44505d";
      const radio = container.querySelector('input[type="radio"][name="active-deployed-model"]');
      if (radio) radio.checked = isAct;
      const titleSpan = container.querySelector(".deployed-model-title");
      if (titleSpan) {
        titleSpan.style.fontWeight = isAct ? "bold" : "normal";
        titleSpan.style.color = isAct ? "#8fc7ff" : "#eef3f8";
      }
    });
  }

  updateDeployedModelsList() {
    if (!this.deployedModelsList) return;

    // 現在開いている詳細メニューのIDとスクロール位置、高さを退避する
    const openMotionModels = new Set();
    const openMorphModels = new Set();
    const openMotionGroups = new Map();
    const motionScrollTops = new Map();
    const morphScrollTops = new Map();
    const motionHeights = new Map();
    const morphHeights = new Map();

    const containers = this.deployedModelsList.querySelectorAll(".deployed-model-container");
    containers.forEach(container => {
      const mId = container.dataset.modelId;
      if (mId) {
        const detailsElements = container.querySelectorAll("details");
        detailsElements.forEach(details => {
          if (details.open) {
            const summaryText = details.querySelector(":scope > summary")?.textContent;
            if (summaryText === "モーション設定") {
              openMotionModels.add(mId);
              const scrollEl = details.querySelector(".motion-list-container");
              if (scrollEl) {
                motionScrollTops.set(mId, scrollEl.scrollTop);
                if (scrollEl.style.height) {
                  motionHeights.set(mId, scrollEl.style.height);
                }
              }
              const openPaths = new Set();
              details.querySelectorAll("details.motion-group").forEach(group => {
                if (group.open && group.dataset.motionPath) {
                  openPaths.add(group.dataset.motionPath);
                }
              });
              openMotionGroups.set(mId, openPaths);
            } else if (summaryText === "モーフ設定") {
              openMorphModels.add(mId);
              const scrollEl = details.querySelector(".morph-list-container");
              if (scrollEl) {
                morphScrollTops.set(mId, scrollEl.scrollTop);
                if (scrollEl.style.height) {
                  morphHeights.set(mId, scrollEl.style.height);
                }
              }
            }
          }
        });
      }
    });

    this.deployedModelsList.innerHTML = "";

    if (!this.mmdManager || this.mmdManager.deployedModels.size === 0) {
      this.deployedModelsList.innerHTML = `<p class="motion-empty">配置済みのモデルはありません。</p>`;
      return;
    }

    const models = Array.from(this.mmdManager.deployedModels.values());

    models.forEach(model => {
      const isAct = this.mmdManager.activeModelId === model.id;

      // 親コンテナ
      const itemContainer = document.createElement("div");
      itemContainer.className = "deployed-model-container";
      itemContainer.dataset.modelId = model.id;
      itemContainer.style.background = "#242a31";
      itemContainer.style.borderRadius = "6px";
      itemContainer.style.border = isAct ? "1px solid #7aa2d8" : "1px solid #44505d";
      itemContainer.style.marginBottom = "8px";
      itemContainer.style.padding = "8px";

      // ヘッダー（タイトル、アクティブ選択、削除ボタン）
      const header = document.createElement("div");
      header.style.display = "flex";
      header.style.justifyContent = "space-between";
      header.style.alignItems = "center";

      const leftSide = document.createElement("div");
      leftSide.style.display = "flex";
      leftSide.style.alignItems = "center";
      leftSide.style.gap = "6px";
      leftSide.style.flex = "1";
      leftSide.style.minWidth = "0";

      // アクティブ選択ラジオ
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "active-deployed-model";
      radio.checked = isAct;
      radio.addEventListener("change", () => {
        if (radio.checked) {
          this.mmdManager.activeModelId = model.id;
          this._updateActiveModelHighlight();
        }
      });
      leftSide.appendChild(radio);

      // モデル名
      const span = document.createElement("span");
      span.className = "deployed-model-title";
      span.textContent = model.name;
      span.style.overflow = "hidden";
      span.style.textOverflow = "ellipsis";
      span.style.whiteSpace = "nowrap";
      span.style.fontSize = "12px";
      span.style.fontWeight = isAct ? "bold" : "normal";
      span.style.color = isAct ? "#8fc7ff" : "#eef3f8";
      leftSide.appendChild(span);

      // 削除ボタン
      const deleteBtn = document.createElement("button");
      deleteBtn.textContent = "削除";
      deleteBtn.className = "action-button";
      deleteBtn.style.width = "auto";
      deleteBtn.style.minHeight = "24px";
      deleteBtn.style.padding = "2px 8px";
      deleteBtn.style.fontSize = "11px";
      deleteBtn.style.background = "#8e3c3c";
      deleteBtn.style.borderColor = "#a64949";
      deleteBtn.style.marginLeft = "8px";
      deleteBtn.addEventListener("click", () => {
        this.mmdManager.removeModel(model.id);
        this.updateDeployedModelsList();
        this.updatePlaybackControls();
        this.setStatusText(`モデル「${model.name}」を削除しました。`);
      });

      header.appendChild(leftSide);
      header.appendChild(deleteBtn);
      itemContainer.appendChild(header);

      // 設定項目セクション
      const settingsSection = document.createElement("div");
      settingsSection.className = "deployed-model-settings";
      settingsSection.style.marginTop = "8px";
      settingsSection.style.paddingTop = "8px";
      settingsSection.style.borderTop = "1px solid #3a4450";
      settingsSection.style.display = "flex";
      settingsSection.style.flexDirection = "column";
      settingsSection.style.gap = "8px";

      // 1. ポジション (X, Y, Z)
      const posLabel = document.createElement("div");
      posLabel.textContent = "ポジション (X, Y, Z)";
      posLabel.style.fontSize = "11px";
      posLabel.style.color = "#8fa3b8";
      settingsSection.appendChild(posLabel);

      const posRow = document.createElement("div");
      posRow.style.display = "flex";
      posRow.style.gap = "4px";

      const createNumInput = (val, callback) => {
        const input = document.createElement("input");
        input.type = "number";
        input.step = "0.5";
        input.value = val.toFixed(1);
        input.style.width = "100%";
        input.style.fontSize = "11px";
        input.style.padding = "2px 4px";
        input.style.background = "#1a1f26";
        input.style.color = "#fff";
        input.style.border = "1px solid #44505d";
        input.style.borderRadius = "4px";
        input.addEventListener("input", () => {
          callback(parseFloat(input.value) || 0);
        });
        return input;
      };

      const posX = createNumInput(model.mesh.position.x, (val) => {
        this.mmdManager.setModelPosition(model.id, val, model.mesh.position.y, model.mesh.position.z);
      });
      const posY = createNumInput(model.mesh.position.y, (val) => {
        this.mmdManager.setModelPosition(model.id, model.mesh.position.x, val, model.mesh.position.z);
      });
      const posZ = createNumInput(model.mesh.position.z, (val) => {
        this.mmdManager.setModelPosition(model.id, model.mesh.position.x, model.mesh.position.y, val);
      });

      posRow.appendChild(posX);
      posRow.appendChild(posY);
      posRow.appendChild(posZ);
      settingsSection.appendChild(posRow);

      // 2. 回転 (X, Y, Z)
      const rotLabel = document.createElement("div");
      rotLabel.textContent = "回転 (X, Y, Z) 角度";
      rotLabel.style.fontSize = "11px";
      rotLabel.style.color = "#8fa3b8";
      settingsSection.appendChild(rotLabel);

      const rotRow = document.createElement("div");
      rotRow.style.display = "flex";
      rotRow.style.gap = "4px";

      // 現在の回転角 (Degrees) を取得
      const [rx, ry, rz] = this._getMeshRotationDegrees(model.mesh);

      const updateRot = () => {
        this.mmdManager.setModelRotation(
          model.id,
          parseFloat(rotX.value) || 0,
          parseFloat(rotY.value) || 0,
          parseFloat(rotZ.value) || 0
        );
      };

      const rotX = createNumInput(rx, updateRot);
      const rotY = createNumInput(ry, updateRot);
      const rotZ = createNumInput(rz, updateRot);

      rotRow.appendChild(rotX);
      rotRow.appendChild(rotY);
      rotRow.appendChild(rotZ);
      settingsSection.appendChild(rotRow);

      // 2.5. モーション設定 (折りたたみ)
      const motionDetails = document.createElement("details");
      if (openMotionModels.has(model.id)) {
        motionDetails.open = true;
      }
      motionDetails.style.marginTop = "6px";
      motionDetails.style.border = "1px solid #44505d";
      motionDetails.style.borderRadius = "4px";
      motionDetails.style.background = "#1a1f26";
      motionDetails.style.padding = "4px 6px";

      const motionSummary = document.createElement("summary");
      motionSummary.textContent = "モーション設定";
      motionSummary.style.fontSize = "11px";
      motionSummary.style.color = "#8fa3b8";
      motionSummary.style.cursor = "pointer";
      motionSummary.style.outline = "none";
      motionDetails.appendChild(motionSummary);

      const motionContainer = document.createElement("div");
      motionContainer.style.marginTop = "6px";
      motionContainer.style.display = "flex";
      motionContainer.style.flexDirection = "column";
      motionContainer.style.gap = "6px";

      const activeMotionRow = document.createElement("div");
      activeMotionRow.style.display = "flex";
      activeMotionRow.style.alignItems = "center";
      activeMotionRow.style.justifyContent = "space-between";
      activeMotionRow.style.gap = "8px";

      const activeMotionNameSpan = document.createElement("span");
      const motionKeys = Array.from(model.motions.keys());
      if (motionKeys.length > 0) {
        const fullPath = motionKeys[motionKeys.length - 1];
        activeMotionNameSpan.textContent = "適用中: " + this.formatMotionDisplayName(fullPath);
        activeMotionNameSpan.style.color = "#8fd8ff";
      } else {
        activeMotionNameSpan.textContent = "適用中: なし";
        activeMotionNameSpan.style.color = "#87919d";
      }
      activeMotionNameSpan.style.fontSize = "11px";
      activeMotionNameSpan.style.overflow = "hidden";
      activeMotionNameSpan.style.textOverflow = "ellipsis";
      activeMotionNameSpan.style.whiteSpace = "nowrap";
      activeMotionNameSpan.style.flex = "1";

      activeMotionRow.appendChild(activeMotionNameSpan);
      motionContainer.appendChild(activeMotionRow);

      const motionFilterInput = document.createElement("input");
      motionFilterInput.type = "text";
      motionFilterInput.placeholder = "モーション名で絞り込み...";
      motionFilterInput.style.width = "100%";
      motionFilterInput.style.fontSize = "11px";
      motionFilterInput.style.padding = "2px 4px";
      motionFilterInput.style.background = "#242a31";
      motionFilterInput.style.color = "#fff";
      motionFilterInput.style.border = "1px solid #44505d";
      motionFilterInput.style.borderRadius = "4px";
      motionFilterInput.style.marginBottom = "4px";
      motionContainer.appendChild(motionFilterInput);

      const motionListContainer = document.createElement("div");
      motionListContainer.className = "motion-list-container";
      motionListContainer.style.height = "150px";
      motionListContainer.style.minHeight = "60px";
      motionListContainer.style.maxHeight = "500px";
      motionListContainer.style.overflowY = "auto";
      motionListContainer.style.display = "flex";
      motionListContainer.style.flexDirection = "column";
      motionListContainer.style.gap = "4px";

      const openGroupPaths = openMotionGroups.get(model.id) || new Set();

      const updateLocalMotionList = (filterText = "") => {
        motionListContainer.querySelectorAll("details.motion-group").forEach(group => {
          const path = group.dataset.motionPath;
          if (!path) return;
          if (group.open) openGroupPaths.add(path);
          else openGroupPaths.delete(path);
        });

        motionListContainer.innerHTML = "";
        const lowerFilter = filterText.toLowerCase();
        let vmdFiles = (this.assetsFiles || []).filter(f => {
          if (!f.name.toLowerCase().endsWith(".vmd")) return false;
          // フォルダ名に motion を含む（部分一致）フォルダ配下のみ
          return this._isInFolderMatching(f, "motion");
        });

        if (lowerFilter) {
          vmdFiles = vmdFiles.filter(f => f.name.toLowerCase().includes(lowerFilter));
        }

        if (vmdFiles.length === 0) {
          const emptyP = document.createElement("p");
          emptyP.className = "motion-empty";
          emptyP.textContent = "モーションファイルが見つかりません。";
          emptyP.style.margin = "0";
          motionListContainer.appendChild(emptyP);
          return;
        }

        const root = this.buildMotionTree(vmdFiles);
        this.renderMotionGroup(root, motionListContainer, model, {
          openGroups: Boolean(lowerFilter),
          openPaths: openGroupPaths
        });
      };

      let motionFilterTimer = null;
      motionFilterInput.addEventListener("input", () => {
        if (motionFilterTimer !== null) clearTimeout(motionFilterTimer);
        motionFilterTimer = setTimeout(() => {
          motionFilterTimer = null;
          updateLocalMotionList(motionFilterInput.value);
        }, 150);
      });

      updateLocalMotionList();

      motionContainer.appendChild(motionListContainer);
      motionDetails.appendChild(motionContainer);
      settingsSection.appendChild(motionDetails);

      // 3. モーフ設定 (折りたたみ)
      const morphTargets = this.mmdManager.getMorphTargets(model.id);
      if (morphTargets.length > 0) {
        const morphDetails = document.createElement("details");
        if (openMorphModels.has(model.id)) {
          morphDetails.open = true;
        }
        morphDetails.style.marginTop = "6px";
        morphDetails.style.border = "1px solid #44505d";
        morphDetails.style.borderRadius = "4px";
        morphDetails.style.background = "#1a1f26";
        morphDetails.style.padding = "4px 6px";

        const morphSummary = document.createElement("summary");
        morphSummary.textContent = "モーフ設定";
        morphSummary.style.fontSize = "11px";
        morphSummary.style.color = "#8fa3b8";
        morphSummary.style.cursor = "pointer";
        morphSummary.style.outline = "none";
        morphDetails.appendChild(morphSummary);

        const morphContainer = document.createElement("div");
        morphContainer.style.marginTop = "6px";
        morphContainer.style.display = "flex";
        morphContainer.style.flexDirection = "column";
        morphContainer.style.gap = "6px";

        // モーフ名検索フィルター
        const filterInput = document.createElement("input");
        filterInput.type = "text";
        filterInput.placeholder = "モーフ名で絞り込み...";
        filterInput.style.width = "100%";
        filterInput.style.fontSize = "11px";
        filterInput.style.padding = "2px 4px";
        filterInput.style.background = "#242a31";
        filterInput.style.color = "#fff";
        filterInput.style.border = "1px solid #44505d";
        filterInput.style.borderRadius = "4px";
        filterInput.style.marginBottom = "4px";
        morphContainer.appendChild(filterInput);

        const listContainer = document.createElement("div");
        listContainer.className = "morph-list-container";
        listContainer.style.height = "150px";
        listContainer.style.minHeight = "60px";
        listContainer.style.maxHeight = "500px";
        listContainer.style.overflowY = "auto";
        listContainer.style.display = "flex";
        listContainer.style.flexDirection = "column";
        listContainer.style.gap = "4px";

        const updateMorphList = (filterText = "") => {
          listContainer.innerHTML = "";
          const lowerFilter = filterText.toLowerCase();

          morphTargets.forEach(morph => {
            if (lowerFilter && !morph.name.toLowerCase().includes(lowerFilter)) {
              return;
            }

            const row = document.createElement("div");
            row.style.display = "flex";
            row.style.alignItems = "center";
            row.style.justifyContent = "space-between";
            row.style.gap = "8px";

            const nameLabel = document.createElement("span");
            nameLabel.textContent = morph.name;
            nameLabel.style.fontSize = "10px";
            nameLabel.style.color = "#c7d1dc";
            nameLabel.style.flex = "1";
            nameLabel.style.overflow = "hidden";
            nameLabel.style.textOverflow = "ellipsis";
            nameLabel.style.whiteSpace = "nowrap";

            const slider = document.createElement("input");
            slider.type = "range";
            slider.min = "0.0";
            slider.max = "1.0";
            slider.step = "0.01";
            slider.value = morph.value;
            slider.style.width = "80px";

            const valDisplay = document.createElement("span");
            valDisplay.textContent = parseFloat(morph.value).toFixed(2);
            valDisplay.style.fontSize = "10px";
            valDisplay.style.color = "#8fd8ff";
            valDisplay.style.minWidth = "24px";
            valDisplay.style.textAlign = "right";

            slider.addEventListener("input", () => {
              const val = parseFloat(slider.value) || 0;
              this.mmdManager.setMorphValue(model.id, morph.name, val);
              valDisplay.textContent = val.toFixed(2);
              morph.value = val; // 状態を保持
            });

            row.appendChild(nameLabel);
            row.appendChild(slider);
            row.appendChild(valDisplay);
            listContainer.appendChild(row);
          });
        };

        filterInput.addEventListener("input", () => {
          updateMorphList(filterInput.value);
        });

        updateMorphList();
        morphContainer.appendChild(listContainer);
        morphDetails.appendChild(morphContainer);
        settingsSection.appendChild(morphDetails);
      }


      itemContainer.appendChild(settingsSection);
      this.deployedModelsList.appendChild(itemContainer);

      // 高さとスクロール位置の復元
      if (openMotionModels.has(model.id)) {
        const scrollEl = itemContainer.querySelector(".motion-list-container");
        if (scrollEl) {
          const height = motionHeights.get(model.id);
          if (height !== undefined) {
            scrollEl.style.height = height;
          }
          const scrollTop = motionScrollTops.get(model.id);
          if (scrollTop !== undefined) {
            scrollEl.scrollTop = scrollTop;
          }
        }
      }
      if (openMorphModels.has(model.id)) {
        const scrollEl = itemContainer.querySelector(".morph-list-container");
        if (scrollEl) {
          const height = morphHeights.get(model.id);
          if (height !== undefined) {
            scrollEl.style.height = height;
          }
          const scrollTop = morphScrollTops.get(model.id);
          if (scrollTop !== undefined) {
            scrollEl.scrollTop = scrollTop;
          }
        }
      }
    });
  }



  _getRenderingManager() {
    return this.engine?.renderingManager || null;
  }

  _setRangeUi(inputEl, valueEl, val, digits = 2) {
    if (inputEl) inputEl.value = String(val);
    if (valueEl) {
      valueEl.textContent = digits === 0 ? String(Math.round(val)) : Number(val).toFixed(digits);
    }
  }

  _initGraphicsControls() {
    const rm = this._getRenderingManager();
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem("webmmd-graphics-settings") || "{}");
    } catch (_) {
      saved = {};
    }

    this.graphicsQualitySelect = document.querySelector(".graphics-quality-select");
    this.graphicsMaterialSelect = document.querySelector(".graphics-material-select");
    this.graphicsKeywordPresetsToggle = document.querySelector(".graphics-keyword-presets-toggle");
    this.graphicsExposureInput = document.querySelector(".graphics-exposure-input");
    this.graphicsExposureValue = document.querySelector(".graphics-exposure-value");
    this.graphicsBloomToggle = document.querySelector(".graphics-bloom-toggle");
    this.graphicsFxaaToggle = document.querySelector(".graphics-fxaa-toggle");
    this.graphicsDofToggle = document.querySelector(".graphics-dof-toggle");
    this.graphicsSharpenToggle = document.querySelector(".graphics-sharpen-toggle");
    this.graphicsSsaoToggle = document.querySelector(".graphics-ssao-toggle");
    this.graphicsIblToggle = document.querySelector(".graphics-ibl-toggle");
    this.graphicsIblIntensityInput = document.querySelector(".graphics-ibl-intensity-input");
    this.graphicsIblIntensityValue = document.querySelector(".graphics-ibl-intensity-value");
    this.graphicsKeyGizmoToggle = document.querySelector(".graphics-key-gizmo-toggle");
    this.graphicsKeyAzimuthInput = document.querySelector(".graphics-key-azimuth-input");
    this.graphicsKeyAzimuthValue = document.querySelector(".graphics-key-azimuth-value");
    this.graphicsKeyElevationInput = document.querySelector(".graphics-key-elevation-input");
    this.graphicsKeyElevationValue = document.querySelector(".graphics-key-elevation-value");
    this.graphicsKeyIntensityInput = document.querySelector(".graphics-key-intensity-input");
    this.graphicsKeyIntensityValue = document.querySelector(".graphics-key-intensity-value");
    this.graphicsShadowToggle = document.querySelector(".graphics-shadow-toggle");
    this.graphicsShadowDarknessInput = document.querySelector(".graphics-shadow-darkness-input");
    this.graphicsShadowDarknessValue = document.querySelector(".graphics-shadow-darkness-value");

    // マテリアルモードを先にエンジンへ同期（UI だけ PBR で描画が Standard のままになるのを防ぐ）
    // 品質プリセットより前に適用し、PBR 向けのフルプリセット適用が効くようにする
    const materialMode = saved.materialMode === "pbr" ? "pbr" : "standard";
    if (this.graphicsMaterialSelect) {
      this.graphicsMaterialSelect.value = materialMode;
    }
    if (this.mmdManager.materialMode !== materialMode) {
      this.mmdManager.materialMode = materialMode;
    }
    if (rm && rm.materialMode !== materialMode) {
      rm.setMaterialMode(materialMode);
    }

    if (this.graphicsQualitySelect) {
      this.graphicsQualitySelect.value = saved.qualityPreset || "auto";
      rm?.setQualityPreset(this.graphicsQualitySelect.value);
    }

    const s = rm?.settings || {};
    const modeDefaultDarkness = materialMode === "pbr" ? 0.65 : 0.35;
    // 旧既定の逆光方位 (130°, 55°) が未編集のまま残っている場合は新スタジオ既定へ移行
    const isLegacyDefaultKey = saved.keyAzimuth === 130 && saved.keyElevation === 55;
    this._applyGraphicsValuesToUiAndEngine({
      keywordPresetsEnabled: saved.keywordPresetsEnabled !== undefined ? !!saved.keywordPresetsEnabled : true,
      exposure: saved.exposure ?? s.exposure ?? 1.0,
      bloom: saved.bloom !== undefined ? !!saved.bloom : (materialMode === "pbr" ? !!s.bloom : false),
      fxaa: saved.fxaa !== false,
      dof: !!saved.dof,
      sharpen: !!saved.sharpen,
      ssao: saved.ssao !== undefined ? !!saved.ssao : (materialMode === "pbr" ? !!s.ssao : false),
      ibl: saved.ibl !== false,
      iblIntensity: saved.iblIntensity ?? 0.78,
      keyLightGizmo: !!saved.keyLightGizmo,
      keyAzimuth: isLegacyDefaultKey ? 32 : (saved.keyAzimuth ?? s.keyAzimuth ?? 32),
      keyElevation: isLegacyDefaultKey ? 36 : (saved.keyElevation ?? s.keyElevation ?? 36),
      keyIntensityMul: saved.keyIntensityMul ?? s.keyIntensityMul ?? 1.0,
      shadowEnabled: saved.shadowEnabled !== false,
      shadowDarkness: saved.shadowDarkness ?? s.shadowDarkness ?? modeDefaultDarkness
    });

    this._syncGraphicsUiForMaterialMode(materialMode);
  }

  /**
   * グラフィックス設定オブジェクトの各項目を UI とエンジンへ一括適用する。
   * 未指定（undefined）の項目はスキップする。
   */
  _applyGraphicsValuesToUiAndEngine(g) {
    const rm = this._getRenderingManager();

    if (typeof g.keywordPresetsEnabled === "boolean") {
      if (this.graphicsKeywordPresetsToggle) {
        this.graphicsKeywordPresetsToggle.checked = g.keywordPresetsEnabled;
      }
      this.mmdManager.setKeywordPresetsEnabled(g.keywordPresetsEnabled);
    }
    if (typeof g.exposure === "number") {
      this._setRangeUi(this.graphicsExposureInput, this.graphicsExposureValue, g.exposure, 2);
      rm?.setExposure(g.exposure);
    }
    if (typeof g.bloom === "boolean") {
      if (this.graphicsBloomToggle) this.graphicsBloomToggle.checked = g.bloom;
      rm?.setBloomEnabled(g.bloom);
    }
    if (typeof g.fxaa === "boolean") {
      if (this.graphicsFxaaToggle) this.graphicsFxaaToggle.checked = g.fxaa;
      rm?.setFxaaEnabled(g.fxaa);
    }
    if (typeof g.dof === "boolean") {
      if (this.graphicsDofToggle) this.graphicsDofToggle.checked = g.dof;
      rm?.setDofEnabled(g.dof);
    }
    if (typeof g.sharpen === "boolean") {
      if (this.graphicsSharpenToggle) this.graphicsSharpenToggle.checked = g.sharpen;
      rm?.setSharpenEnabled(g.sharpen);
    }
    if (typeof g.ssao === "boolean") {
      if (this.graphicsSsaoToggle) this.graphicsSsaoToggle.checked = g.ssao;
      rm?.setSsaoEnabled(g.ssao);
    }
    if (typeof g.ibl === "boolean") {
      if (this.graphicsIblToggle) this.graphicsIblToggle.checked = g.ibl;
      rm?.setIblEnabled(g.ibl);
    }
    if (typeof g.iblIntensity === "number") {
      this._setRangeUi(this.graphicsIblIntensityInput, this.graphicsIblIntensityValue, g.iblIntensity, 2);
      rm?.setIblIntensity(g.iblIntensity);
    }
    if (typeof g.keyLightGizmo === "boolean") {
      if (this.graphicsKeyGizmoToggle) this.graphicsKeyGizmoToggle.checked = g.keyLightGizmo;
      rm?.setKeyLightGizmoVisible(g.keyLightGizmo);
    }
    if (typeof g.keyAzimuth === "number" || typeof g.keyElevation === "number") {
      const az = g.keyAzimuth ?? parseFloat(this.graphicsKeyAzimuthInput?.value ?? 130);
      const el = g.keyElevation ?? parseFloat(this.graphicsKeyElevationInput?.value ?? 55);
      this._setRangeUi(this.graphicsKeyAzimuthInput, this.graphicsKeyAzimuthValue, az, 0);
      this._setRangeUi(this.graphicsKeyElevationInput, this.graphicsKeyElevationValue, el, 0);
      rm?.setKeyLightDirection(az, el);
    }
    if (typeof g.keyIntensityMul === "number") {
      this._setRangeUi(this.graphicsKeyIntensityInput, this.graphicsKeyIntensityValue, g.keyIntensityMul, 2);
      rm?.setKeyIntensityMul(g.keyIntensityMul);
    }
    if (typeof g.shadowEnabled === "boolean") {
      if (this.graphicsShadowToggle) this.graphicsShadowToggle.checked = g.shadowEnabled;
      rm?.setShadowEnabled(g.shadowEnabled);
    }
    if (typeof g.shadowDarkness === "number") {
      this._setRangeUi(this.graphicsShadowDarknessInput, this.graphicsShadowDarknessValue, g.shadowDarkness, 2);
      rm?.setShadowDarkness(g.shadowDarkness);
    }
  }

  /**
   * Bloom / DoF / IBL 等の PBR 専用コントロールの表示切替。
   * Standard 時は非表示（設定値は localStorage に保持）。
   */
  _syncGraphicsUiForMaterialMode(mode) {
    const isPbr = mode === "pbr";
    document.querySelectorAll(".graphics-pbr-only").forEach((el) => {
      el.style.display = isPbr ? "" : "none";
    });
  }

  /** 表示中の PBR トグル値をエンジンへ再適用（設定ロード後など） */
  _applyPbrFxFromUi() {
    const rm = this._getRenderingManager();
    if (!rm || rm.materialMode !== "pbr") return;
    if (this.graphicsBloomToggle) rm.setBloomEnabled(this.graphicsBloomToggle.checked);
    if (this.graphicsDofToggle) rm.setDofEnabled(this.graphicsDofToggle.checked);
    if (this.graphicsSharpenToggle) rm.setSharpenEnabled(this.graphicsSharpenToggle.checked);
    if (this.graphicsSsaoToggle) rm.setSsaoEnabled(this.graphicsSsaoToggle.checked);
    if (this.graphicsIblToggle) rm.setIblEnabled(this.graphicsIblToggle.checked);
    if (this.graphicsIblIntensityInput) {
      rm.setIblIntensity(parseFloat(this.graphicsIblIntensityInput.value));
    }
  }

  /** エンジン側の最新設定（プリセット適用後・モード切替後）を UI へ同期 */
  _syncGraphicsUiFromEngine() {
    const rm = this._getRenderingManager();
    const s = rm?.settings;
    if (!s) return;

    if (typeof s.exposure === "number") {
      this._setRangeUi(this.graphicsExposureInput, this.graphicsExposureValue, s.exposure, 2);
    }
    if (this.graphicsFxaaToggle && typeof s.fxaa === "boolean") {
      this.graphicsFxaaToggle.checked = s.fxaa;
    }
    if (this.graphicsShadowToggle && typeof s.shadowEnabled === "boolean") {
      this.graphicsShadowToggle.checked = s.shadowEnabled;
    }
    if (typeof s.shadowDarkness === "number") {
      this._setRangeUi(this.graphicsShadowDarknessInput, this.graphicsShadowDarknessValue, s.shadowDarkness, 2);
    }
    if (rm.materialMode === "pbr") {
      if (this.graphicsBloomToggle) this.graphicsBloomToggle.checked = !!s.bloom;
      if (this.graphicsDofToggle) this.graphicsDofToggle.checked = !!s.dof;
      if (this.graphicsSharpenToggle) this.graphicsSharpenToggle.checked = !!s.sharpen;
      if (this.graphicsSsaoToggle) this.graphicsSsaoToggle.checked = !!s.ssao;
      if (this.graphicsIblToggle) this.graphicsIblToggle.checked = s.ibl !== false;
      if (typeof s.iblIntensity === "number") {
        this._setRangeUi(this.graphicsIblIntensityInput, this.graphicsIblIntensityValue, s.iblIntensity, 2);
      }
    }
  }

  _setupGraphicsEvents() {
    const rm = () => this._getRenderingManager();
    const persist = () => this._persistGraphicsSettings();

    this.graphicsQualitySelect?.addEventListener("change", () => {
      rm()?.setQualityPreset(this.graphicsQualitySelect.value);
      this._syncGraphicsUiFromEngine();
      this._persistGraphicsSettings();
      this.setStatusText(`品質プリセット: ${this.graphicsQualitySelect.value}`);
    });

    this.graphicsMaterialSelect?.addEventListener("change", async () => {
      const mode = this.graphicsMaterialSelect.value;
      this.showLoading(true, mode === "pbr" ? "PBR へ切替中..." : "Standard へ切替中...");
      try {
        await this.mmdManager.switchMaterialMode(mode);
        // 再ロードで modelId が変わるため、配置リストを必ず同期する
        this.updateDeployedModelsList();
        this._syncGraphicsUiForMaterialMode(mode);
        // モード切替で影の濃さ・PBR FX 既定が変わるので UI をエンジンに合わせる
        this._syncGraphicsUiFromEngine();
        this._persistGraphicsSettings();
        this.setStatusText(`マテリアル: ${mode}`);
      } catch (e) {
        console.error(e);
        this.setStatusText(`マテリアル切替エラー: ${e.message}`);
        this.graphicsMaterialSelect.value = this.mmdManager.materialMode;
        this._syncGraphicsUiForMaterialMode(this.mmdManager.materialMode);
        this.updateDeployedModelsList();
      } finally {
        this.showLoading(false);
      }
    });

    this.graphicsKeywordPresetsToggle?.addEventListener("change", () => {
      const enabled = this.graphicsKeywordPresetsToggle.checked;
      this.mmdManager.setKeywordPresetsEnabled(enabled);
      this._persistGraphicsSettings();
      this.setStatusText(`キーワード質感プリセット: ${enabled ? "ON" : "OFF"}（次回PBRロードから反映）`);
    });

    this.graphicsExposureInput?.addEventListener("input", () => {
      const v = parseFloat(this.graphicsExposureInput.value);
      if (this.graphicsExposureValue) this.graphicsExposureValue.textContent = v.toFixed(2);
      rm()?.setExposure(v);
    });
    this.graphicsExposureInput?.addEventListener("change", persist);

    this.graphicsBloomToggle?.addEventListener("change", () => {
      rm()?.setBloomEnabled(this.graphicsBloomToggle.checked);
      this._persistGraphicsSettings();
    });
    this.graphicsFxaaToggle?.addEventListener("change", () => {
      rm()?.setFxaaEnabled(this.graphicsFxaaToggle.checked);
      this._persistGraphicsSettings();
    });
    this.graphicsDofToggle?.addEventListener("change", () => {
      rm()?.setDofEnabled(this.graphicsDofToggle.checked);
      this._persistGraphicsSettings();
    });
    this.graphicsSharpenToggle?.addEventListener("change", () => {
      rm()?.setSharpenEnabled(this.graphicsSharpenToggle.checked);
      this._persistGraphicsSettings();
    });
    this.graphicsSsaoToggle?.addEventListener("change", () => {
      rm()?.setSsaoEnabled(this.graphicsSsaoToggle.checked);
      this._persistGraphicsSettings();
    });
    this.graphicsIblToggle?.addEventListener("change", () => {
      rm()?.setIblEnabled(this.graphicsIblToggle.checked);
      this._persistGraphicsSettings();
    });
    this.graphicsIblIntensityInput?.addEventListener("input", () => {
      const v = parseFloat(this.graphicsIblIntensityInput.value);
      if (this.graphicsIblIntensityValue) this.graphicsIblIntensityValue.textContent = v.toFixed(2);
      rm()?.setIblIntensity(v);
    });
    this.graphicsIblIntensityInput?.addEventListener("change", persist);

    this.graphicsKeyGizmoToggle?.addEventListener("change", () => {
      rm()?.setKeyLightGizmoVisible(this.graphicsKeyGizmoToggle.checked);
      this._persistGraphicsSettings();
    });

    const syncKeyDir = () => {
      const az = parseFloat(this.graphicsKeyAzimuthInput?.value ?? 130);
      const el = parseFloat(this.graphicsKeyElevationInput?.value ?? 55);
      if (this.graphicsKeyAzimuthValue) this.graphicsKeyAzimuthValue.textContent = String(Math.round(az));
      if (this.graphicsKeyElevationValue) this.graphicsKeyElevationValue.textContent = String(Math.round(el));
      rm()?.setKeyLightDirection(az, el);
    };
    this.graphicsKeyAzimuthInput?.addEventListener("input", syncKeyDir);
    this.graphicsKeyAzimuthInput?.addEventListener("change", persist);
    this.graphicsKeyElevationInput?.addEventListener("input", syncKeyDir);
    this.graphicsKeyElevationInput?.addEventListener("change", persist);

    this.graphicsKeyIntensityInput?.addEventListener("input", () => {
      const v = parseFloat(this.graphicsKeyIntensityInput.value);
      if (this.graphicsKeyIntensityValue) this.graphicsKeyIntensityValue.textContent = v.toFixed(2);
      rm()?.setKeyIntensityMul(v);
    });
    this.graphicsKeyIntensityInput?.addEventListener("change", persist);

    this.graphicsShadowToggle?.addEventListener("change", () => {
      rm()?.setShadowEnabled(this.graphicsShadowToggle.checked);
      this._persistGraphicsSettings();
      this.setStatusText(`影: ${this.graphicsShadowToggle.checked ? "ON" : "OFF"}`);
    });

    this.graphicsShadowDarknessInput?.addEventListener("input", () => {
      const v = parseFloat(this.graphicsShadowDarknessInput.value);
      if (this.graphicsShadowDarknessValue) this.graphicsShadowDarknessValue.textContent = v.toFixed(2);
      rm()?.setShadowDarkness(v);
    });
    this.graphicsShadowDarknessInput?.addEventListener("change", persist);
  }

  _collectGraphicsSettings() {
    const rm = this._getRenderingManager();
    return {
      qualityPreset: this.graphicsQualitySelect?.value || rm?.qualityPreset || "auto",
      materialMode: this.graphicsMaterialSelect?.value || this.mmdManager.materialMode || "standard",
      keywordPresetsEnabled: !!this.graphicsKeywordPresetsToggle?.checked,
      exposure: this.graphicsExposureInput ? parseFloat(this.graphicsExposureInput.value) : 1.0,
      bloom: !!this.graphicsBloomToggle?.checked,
      fxaa: this.graphicsFxaaToggle ? this.graphicsFxaaToggle.checked : true,
      dof: !!this.graphicsDofToggle?.checked,
      sharpen: !!this.graphicsSharpenToggle?.checked,
      ssao: !!this.graphicsSsaoToggle?.checked,
      ibl: this.graphicsIblToggle ? this.graphicsIblToggle.checked : true,
      iblIntensity: this.graphicsIblIntensityInput ? parseFloat(this.graphicsIblIntensityInput.value) : 0.6,
      keyLightGizmo: !!this.graphicsKeyGizmoToggle?.checked,
      keyAzimuth: this.graphicsKeyAzimuthInput ? parseFloat(this.graphicsKeyAzimuthInput.value) : 130,
      keyElevation: this.graphicsKeyElevationInput ? parseFloat(this.graphicsKeyElevationInput.value) : 55,
      keyIntensityMul: this.graphicsKeyIntensityInput ? parseFloat(this.graphicsKeyIntensityInput.value) : 1.0,
      shadowEnabled: this.graphicsShadowToggle ? this.graphicsShadowToggle.checked : true,
      shadowDarkness: this.graphicsShadowDarknessInput
        ? parseFloat(this.graphicsShadowDarknessInput.value)
        : (rm?.settings?.shadowDarkness ?? 0.35)
    };
  }

  _persistGraphicsSettings() {
    try {
      localStorage.setItem("webmmd-graphics-settings", JSON.stringify(this._collectGraphicsSettings()));
    } catch (_) {
      // ignore
    }
  }

  async _applyGraphicsSettings(graphics) {
    if (!graphics) return;
    const rm = this._getRenderingManager();

    if (graphics.qualityPreset && this.graphicsQualitySelect) {
      this.graphicsQualitySelect.value = graphics.qualityPreset;
      rm?.setQualityPreset(graphics.qualityPreset);
    }

    // マテリアル切替前の項目を一括適用（shadowEnabled / shadowDarkness は切替後に適用）
    this._applyGraphicsValuesToUiAndEngine({
      exposure: graphics.exposure,
      bloom: graphics.bloom,
      fxaa: graphics.fxaa,
      dof: graphics.dof,
      sharpen: graphics.sharpen,
      ssao: graphics.ssao,
      ibl: graphics.ibl,
      iblIntensity: graphics.iblIntensity,
      keyLightGizmo: graphics.keyLightGizmo,
      keyAzimuth: graphics.keyAzimuth,
      keyElevation: graphics.keyElevation,
      keyIntensityMul: graphics.keyIntensityMul,
      keywordPresetsEnabled: graphics.keywordPresetsEnabled
    });

    if (graphics.materialMode && graphics.materialMode !== this.mmdManager.materialMode) {
      if (this.graphicsMaterialSelect) this.graphicsMaterialSelect.value = graphics.materialMode;
      await this.mmdManager.switchMaterialMode(graphics.materialMode);
    }
    this._syncGraphicsUiForMaterialMode(
      graphics.materialMode || this.mmdManager.materialMode || "standard"
    );
    // 切替後に PBR FX を UI 値で再適用（Standard 中はエンジン側で無効化されるため）
    if ((graphics.materialMode || this.mmdManager.materialMode) === "pbr") {
      this._applyPbrFxFromUi();
    }
    // マテリアル切替が darkness をモード既定に戻すため、影設定は最後に適用する
    this._applyGraphicsValuesToUiAndEngine({
      shadowEnabled: graphics.shadowEnabled,
      shadowDarkness: graphics.shadowDarkness
    });
    this._persistGraphicsSettings();
  }

  serializeCurrentScene() {
    const models = [];
    for (const model of this.mmdManager.deployedModels.values()) {
      const [rx, ry, rz] = this._getMeshRotationDegrees(model.mesh);

      const morphs = {};
      const targets = this.mmdManager.getMorphTargets(model.id);
      for (const target of targets) {
        if (target.value > 0) {
          morphs[target.name] = target.value;
        }
      }

      models.push({
        name: model.name,
        zipName: model.zipName || null,
        position: [model.mesh.position.x, model.mesh.position.y, model.mesh.position.z],
        rotation: [rx, ry, rz],
        motions: Array.from(model.motions.keys()),
        morphs: morphs
      });
    }

    const sceneData = {
      version: "1.0",
      models: models,
      cameraMotion: this.mmdManager.activeCameraMotion ? this.mmdManager.activeCameraMotion.name : null,
      settings: {
        backgroundColor: this.colorInput ? this.colorInput.value : "#0b1118",
        backgroundMode: this.backgroundModeSelect ? this.backgroundModeSelect.value : "grid",
        gravity: this.gravityMagnitudeInput ? parseFloat(this.gravityMagnitudeInput.value) : 9.8,
        breastPhysicsEnabled: this.breastPhysicsToggle ? this.breastPhysicsToggle.checked : true,
        breastPhysicsInertia: this.breastPhysicsInertiaInput ? parseFloat(this.breastPhysicsInertiaInput.value) : 1.0,
        graphics: this._collectGraphicsSettings()
      }
    };

    return yaml.dump(sceneData);
  }

  async applySceneData(sceneData) {
    if (!sceneData) return;

    this.showLoading(true, "シーンを復元中...");
    try {
      // 1. 設定の適用
      if (sceneData.settings) {
        const settings = sceneData.settings;
        if (settings.backgroundColor && this.colorInput) {
          this.colorInput.value = settings.backgroundColor;
          this.engine.setBackgroundColor(settings.backgroundColor);
        }
        if (settings.backgroundMode && this.backgroundModeSelect) {
          this.backgroundModeSelect.value = settings.backgroundMode;
          this.engine.setBackgroundMode(settings.backgroundMode);
        }
        if (settings.gravity !== undefined && this.gravityMagnitudeInput) {
          this.gravityMagnitudeInput.value = settings.gravity;
          if (this.gravityMagnitudeValue) {
            this.gravityMagnitudeValue.textContent = parseFloat(settings.gravity).toFixed(1);
          }
          this.engine.setGravity(parseFloat(settings.gravity));
        }
        if (settings.breastPhysicsEnabled !== undefined && this.breastPhysicsToggle) {
          this.breastPhysicsToggle.checked = settings.breastPhysicsEnabled;
        }
        if (settings.breastPhysicsInertia !== undefined && this.breastPhysicsInertiaInput) {
          // 旧上限 5.0 を超える保存値もクリップせず反映（UI max は 10.0）
          const inertia = Math.min(10.0, Math.max(0.0, parseFloat(settings.breastPhysicsInertia)));
          this.breastPhysicsInertiaInput.value = inertia;
          if (this.breastPhysicsInertiaValue) {
            this.breastPhysicsInertiaValue.textContent = inertia.toFixed(1);
          }
        }
        const bEnabled = this.breastPhysicsToggle ? this.breastPhysicsToggle.checked : true;
        const bInertia = this.breastPhysicsInertiaInput ? parseFloat(this.breastPhysicsInertiaInput.value) : 1.0;
        this.mmdManager.updateBreastPhysicsSettings(bEnabled, bInertia);
        this._persistSceneBaseSettings();
        if (settings.graphics) {
          await this._applyGraphicsSettings(settings.graphics);
        }
      }

      // 2. 配置モデルのクリア
      this.mmdManager.clearDeployedModels();

      // 3. モデルとモーションのロード
      if (sceneData.models && Array.from(sceneData.models).length > 0) {
        for (const modelData of sceneData.models) {
          // ZIPファイルからのロードだった場合は事前に解凍
          if (modelData.zipName) {
            const zipNameLower = modelData.zipName.toLowerCase();
            let zipEntry = this.mmdManager.fileMap.get(zipNameLower);
            if (!zipEntry) {
              // フォルダパス付きキー（例: "assets/mikuv6.zip"）への末尾一致フォールバック
              for (const [key, entry] of this.mmdManager.fileMap.entries()) {
                if (key === zipNameLower || key.endsWith("/" + zipNameLower)) {
                  zipEntry = entry;
                  break;
                }
              }
            }
            if (!zipEntry) {
              throw new Error(`ZIPファイル「${modelData.zipName}」がアセットフォルダ内に見つかりません。`);
            }
            if (zipEntry.file) {
              this.setStatusText(`ZIP「${modelData.zipName}」を高速解凍中...`);
              const entries = await extractZipEntries(zipEntry.file, { targetPmxPath: modelData.name });
              this.mmdManager.addFiles(entries);
            }
          }

          this.setStatusText(`モデル ${modelData.name} を復元中...`);
          // アセットフォルダにあるか確認
          const resolvedPath = this.mmdManager.resolvePath(modelData.name);
          if (!resolvedPath) {
            throw new Error(`モデルファイル「${modelData.name}」がアセットフォルダ内に見つかりません。`);
          }

          const { id } = await this.mmdManager.loadModel(modelData.name, modelData.zipName);

          // 位置と回転の適用
          if (modelData.position) {
            this.mmdManager.setModelPosition(id, modelData.position[0], modelData.position[1], modelData.position[2]);
          }
          if (modelData.rotation) {
            this.mmdManager.setModelRotation(id, modelData.rotation[0], modelData.rotation[1], modelData.rotation[2]);
          }

          // モーフの適用
          if (modelData.morphs) {
            for (const [morphName, val] of Object.entries(modelData.morphs)) {
              this.mmdManager.setMorphValue(id, morphName, val);
            }
          }

          // モーションの適用
          if (modelData.motions && modelData.motions.length > 0) {
            for (const motionName of modelData.motions) {
              const resolvedMotion = this.mmdManager.resolvePath(motionName);
              if (!resolvedMotion) {
                console.warn(`モーション「${motionName}」が見つからないためスキップします。`);
                continue;
              }
              this.setStatusText(`モデル ${modelData.name} にモーション ${motionName} を適用中...`);
              await this.mmdManager.loadMotion(motionName, id);
            }
          }
        }
      }

      // 4. カメラモーションの復元
      if (sceneData.cameraMotion) {
        const resolvedCamera = this.mmdManager.resolvePath(sceneData.cameraMotion);
        if (resolvedCamera) {
          this.setStatusText(`カメラモーション ${sceneData.cameraMotion} を適用中...`);
          await this.mmdManager.loadCameraMotion(sceneData.cameraMotion);
        } else {
          console.warn(`カメラモーション「${sceneData.cameraMotion}」が見つかりませんでした。`);
        }
      }

      // 5. リスト・再生コントロールの更新
      this.updateDeployedModelsList();
      this.updatePlaybackControls();

      this.setStatusText("シーンの復元が完了しました。");
    } catch (e) {
      console.error(e);
      this.setStatusText(`復元エラー: ${e.message}`);
      this.updateDeployedModelsList();
      this.updatePlaybackControls();
    } finally {
      this.showLoading(false);
    }
  }

  updateSavedScenesList() {
    if (!this.savedScenesList) return;
    this.savedScenesList.innerHTML = "";

    const savedScenes = this._loadSavedScenes();

    if (savedScenes.length === 0) {
      this.savedScenesList.innerHTML = `<p class="motion-empty" style="margin:0">保存されたシーンはありません。</p>`;
      return;
    }

    savedScenes.forEach((scene) => {
      const item = document.createElement("div");
      item.className = "scene-entry";
      item.style.display = "flex";
      item.style.justifyContent = "space-between";
      item.style.alignItems = "center";
      item.style.padding = "6px 0";

      const nameSpan = document.createElement("span");
      nameSpan.textContent = scene.name;
      nameSpan.style.overflow = "hidden";
      nameSpan.style.textOverflow = "ellipsis";
      nameSpan.style.whiteSpace = "nowrap";
      nameSpan.style.fontSize = "12px";
      nameSpan.style.flex = "1";
      nameSpan.style.marginRight = "8px";
      nameSpan.title = scene.name;

      const actionsWrap = document.createElement("div");
      actionsWrap.style.display = "flex";
      actionsWrap.style.gap = "4px";

      // 適用（ロード）ボタン
      const loadBtn = document.createElement("button");
      loadBtn.textContent = "適用";
      loadBtn.className = "action-button";
      loadBtn.style.width = "auto";
      loadBtn.style.minHeight = "24px";
      loadBtn.style.padding = "2px 8px";
      loadBtn.style.fontSize = "11px";
      loadBtn.addEventListener("click", async () => {
        try {
          if (!(await this.ensureAssetsAccess())) return;
          const sceneData = yaml.load(scene.data);
          await this.applySceneData(sceneData);
        } catch(e) {
          console.error(e);
          this.setStatusText(`復元エラー: ${e.message}`);
        }
      });

      // エクスポートボタン（yamlとしてダウンロード）
      const exportBtn = document.createElement("button");
      exportBtn.textContent = "保存";
      exportBtn.title = "YAMLファイルとして書き出し";
      exportBtn.className = "action-button";
      exportBtn.style.width = "auto";
      exportBtn.style.minHeight = "24px";
      exportBtn.style.padding = "2px 8px";
      exportBtn.style.fontSize = "11px";
      exportBtn.addEventListener("click", () => {
        const blob = new Blob([scene.data], { type: "text/yaml;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${scene.name}.yml`;
        link.style.display = "none";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
      });

      // 削除ボタン（常に最新の localStorage から読み直して削除）
      const deleteBtn = document.createElement("button");
      deleteBtn.textContent = "削除";
      deleteBtn.className = "action-button";
      deleteBtn.style.width = "auto";
      deleteBtn.style.minHeight = "24px";
      deleteBtn.style.padding = "2px 8px";
      deleteBtn.style.fontSize = "11px";
      deleteBtn.style.background = "#8e3c3c";
      deleteBtn.style.borderColor = "#a64949";
      deleteBtn.addEventListener("click", () => {
        if (confirm(`シーン「${scene.name}」を削除しますか？`)) {
          const latestScenes = this._loadSavedScenes();
          const targetIdx = latestScenes.findIndex(
            s => s.name === scene.name && (scene.date === undefined || s.date === scene.date)
          );
          const idxToRemove = targetIdx !== -1
            ? targetIdx
            : latestScenes.findIndex(s => s.name === scene.name);
          if (idxToRemove !== -1) {
            latestScenes.splice(idxToRemove, 1);
            localStorage.setItem(SAVED_SCENES_KEY, JSON.stringify(latestScenes));
          }
          this.updateSavedScenesList();
          this.setStatusText(`シーン「${scene.name}」を削除しました。`);
        }
      });

      actionsWrap.appendChild(loadBtn);
      actionsWrap.appendChild(exportBtn);
      actionsWrap.appendChild(deleteBtn);
      item.appendChild(nameSpan);
      item.appendChild(actionsWrap);
      this.savedScenesList.appendChild(item);
    });
  }

  initAssetWorkspace() {
    this.assetWorkspace = new AssetWorkspaceManager({
      onFilesUpdated: async (files, meta) => {
        this.mmdManager.setWorkspaceFiles(files);
        await this.handleAssetsDirectorySelected(files, { silent: Boolean(meta?.silent) });
        const applied = await this.mmdManager.autoApplyRayMmdToDeployedModels();
        if (applied > 0 && !meta?.silent) {
          this.setStatusText(`Ray-MMD マテリアルを自動適用しました（normal フォルダ優先）。`);
        }
      },
      onFoldersChanged: (folders) => {
        this.renderAssetFolders(folders);
      },
      onStatus: (text) => {
        this.setStatusText(text);
      }
    });
    this.renderAssetFolders([]);
  }

  renderAssetFolders(folders) {
    const list = Array.isArray(folders) ? folders : [];
    const hasConnected = list.some((f) => f.status === "connected");
    const hasPending = list.some((f) => f.status === "needs-permission");

    if (this.assetsRescanButton) {
      this.assetsRescanButton.disabled = !hasConnected;
    }
    if (this.assetsReconnectAllButton) {
      if (hasPending) {
        this.assetsReconnectAllButton.removeAttribute("hidden");
      } else {
        this.assetsReconnectAllButton.setAttribute("hidden", "");
      }
    }

    if (this.assetsPathDisplay) {
      if (list.length === 0) {
        const dropCount = this.assetWorkspace?.droppedFiles?.length || 0;
        const fallbackCount = this.assetWorkspace?.fallbackFiles?.length || 0;
        if (dropCount > 0 || fallbackCount > 0) {
          this.assetsPathDisplay.textContent = `一時読み込みファイル: ${dropCount + fallbackCount}件`;
          this.assetsPathDisplay.classList.remove("motion-empty");
        } else {
          this.assetsPathDisplay.textContent = "登録フォルダなし（ドラッグ＆ドロップでも追加可）";
          this.assetsPathDisplay.classList.add("motion-empty");
        }
        this.assetsPathDisplay.hidden = false;
      } else {
        this.assetsPathDisplay.hidden = true;
      }
    }

    if (!this.assetsFoldersList) return;
    this.assetsFoldersList.innerHTML = "";

    for (const folder of list) {
      const item = document.createElement("div");
      item.className = "assets-folder-item";
      if (folder.status === "needs-permission") {
        item.classList.add("assets-folder-item--clickable");
        item.title = "クリックしてアクセス許可を付与し、再接続します";
        item.addEventListener("click", async () => {
          this.showLoading(true, `「${folder.name}」へ再接続中...`);
          try {
            await this.assetWorkspace?.reconnectFolder(folder.id);
          } finally {
            this.showLoading(false);
          }
        });
      }

      const main = document.createElement("div");
      main.className = "assets-folder-main";

      const nameEl = document.createElement("div");
      nameEl.className = "assets-folder-name";
      nameEl.textContent = folder.name;
      nameEl.title = folder.name;

      const metaEl = document.createElement("div");
      metaEl.className = "assets-folder-meta";

      const badge = document.createElement("span");
      badge.className = "assets-folder-badge";
      if (folder.status === "connected" && folder.observing) {
        badge.classList.add("assets-folder-badge--watching");
        badge.textContent = "自動監視";
      } else if (folder.status === "connected") {
        badge.classList.add("assets-folder-badge--connected");
        badge.textContent = "接続済";
      } else if (folder.status === "needs-permission") {
        badge.classList.add("assets-folder-badge--pending");
        badge.textContent = "要再接続";
      } else {
        badge.classList.add("assets-folder-badge--error");
        badge.textContent = folder.errorMessage || "エラー";
      }
      metaEl.appendChild(badge);

      if (folder.status === "connected") {
        const countEl = document.createElement("span");
        countEl.textContent = `${folder.fileCount}件`;
        metaEl.appendChild(countEl);
      }

      main.appendChild(nameEl);
      main.appendChild(metaEl);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "assets-folder-remove";
      removeBtn.setAttribute("aria-label", `「${folder.name}」を登録解除`);
      removeBtn.title = "このフォルダを登録解除";
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await this.assetWorkspace?.removeFolder(folder.id);
      });

      item.appendChild(main);
      item.appendChild(removeBtn);
      this.assetsFoldersList.appendChild(item);
    }
  }

  /**
   * ユーザー操作（クリック）内でアセットフォルダへの読み取り権限を確保する。
   * @returns {Promise<boolean>} アクセス可能なら true
   */
  async ensureAssetsAccess() {
    if (!this.assetWorkspace) {
      return this.assetsFiles?.length > 0;
    }
    return await this.assetWorkspace.ensureAccess();
  }

  /**
   * 画面全体へのドラッグ＆ドロップ（フォルダ / PMX / VMD / ZIP / YAML / 音声）を設定
   */
  setupDragAndDrop() {
    const hasFiles = (e) => {
      const types = e.dataTransfer?.types;
      return Boolean(types && Array.from(types).includes("Files"));
    };

    this._addGlobalListener(window, "dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      this._dragDepth++;
      if (this.dropOverlay) this.dropOverlay.hidden = false;
    });

    this._addGlobalListener(window, "dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });

    this._addGlobalListener(window, "dragleave", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      this._dragDepth = Math.max(0, this._dragDepth - 1);
      if (this._dragDepth === 0 && this.dropOverlay) {
        this.dropOverlay.hidden = true;
      }
    });

    this._addGlobalListener(window, "drop", async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      this._dragDepth = 0;
      if (this.dropOverlay) this.dropOverlay.hidden = true;
      await this.handleDroppedDataTransfer(e.dataTransfer);
    });
  }

  /**
   * ドロップされたフォルダ・ファイルを判別して即読み込み／フォルダ登録する
   * @param {DataTransfer} dataTransfer
   */
  async handleDroppedDataTransfer(dataTransfer) {
    if (!dataTransfer) return;

    const dirHandles = [];
    const droppedFiles = [];

    const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
    const canGetHandle = items.length > 0 && typeof items[0]?.getAsFileSystemHandle === "function";

    if (canGetHandle) {
      // DataTransferItem は同期ターンを過ぎると失効するため、最初にすべての Promise を起動する
      const handlePromises = items
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFileSystemHandle().catch(() => null));
      const handles = await Promise.all(handlePromises);

      for (const handle of handles) {
        if (!handle) continue;
        if (handle.kind === "directory") {
          dirHandles.push(handle);
        } else if (handle.kind === "file") {
          try {
            const file = await handle.getFile();
            droppedFiles.push(file);
          } catch (err) {
            console.warn("Failed to read dropped file:", err);
          }
        }
      }
    } else if (dataTransfer.files && dataTransfer.files.length > 0) {
      droppedFiles.push(...Array.from(dataTransfer.files));
    }

    // 1. フォルダがドロップされた場合: アセットフォルダとして登録＆自動監視開始
    if (dirHandles.length > 0 && this.assetWorkspace) {
      this.showLoading(true, "ドロップされたフォルダを登録・スキャン中...");
      try {
        for (const dirHandle of dirHandles) {
          await this.assetWorkspace.addFolderHandle(dirHandle);
        }
      } finally {
        this.showLoading(false);
      }
    }

    if (droppedFiles.length === 0) return;

    // 2. シーン YAML ファイル
    const yamlFile = droppedFiles.find((f) => /\.(yml|yaml)$/i.test(f.name));
    if (yamlFile) {
      try {
        const yamlStr = await yamlFile.text();
        const sceneData = yaml.load(yamlStr);
        await this.applySceneData(sceneData);
        const sceneName = yamlFile.name.replace(/\.[^/.]+$/, "");
        try {
          this._upsertSavedScene(sceneName, yamlStr);
        } catch (_) {}
        this.setStatusText(`ドロップされたシーン「${yamlFile.name}」を復元しました。`);
      } catch (err) {
        console.error(err);
        this.setStatusText(`シーンの読み込みに失敗しました: ${err.message}`);
      }
      return;
    }

    // 3. ZIP アーカイブ（PMX が入っていればモデル読込、VMD のみならモーション適用）
    const zipFile = droppedFiles.find((f) => f.name.toLowerCase().endsWith(".zip"));
    if (zipFile) {
      await this.handleDroppedZip(zipFile);
      return;
    }

    // 4. PMX（+ テクスチャ等の同梱ファイル）
    const pmxFiles = droppedFiles.filter((f) => f.name.toLowerCase().endsWith(".pmx"));
    if (pmxFiles.length > 0) {
      await this.assetWorkspace?.addDroppedFiles(droppedFiles);
      await this.handleModelLoad(droppedFiles);
      return;
    }

    // 5. VMD モーション / カメラモーション
    const vmdFiles = droppedFiles.filter((f) => f.name.toLowerCase().endsWith(".vmd"));
    if (vmdFiles.length > 0) {
      await this.assetWorkspace?.addDroppedFiles(droppedFiles);
      for (const vmdFile of vmdFiles) {
        await this._applyDroppedVmdFile(vmdFile);
      }
      return;
    }

    // 6. 音声やテクスチャ等の一時アセット追加
    await this.assetWorkspace?.addDroppedFiles(droppedFiles);
    this.setStatusText(`${droppedFiles.length}件のファイルをアセットへ追加しました。`);
  }

  async handleDroppedZip(zipFile) {
    this.showLoading(true, `ZIP「${zipFile.name}」の目次を確認中...`);
    try {
      const tZipStart = performance.now();
      const toc = await listZipEntries(zipFile);
      const pmxEntries = toc.filter((e) => e.name.toLowerCase().endsWith(".pmx"));

      if (pmxEntries.length > 0) {
        let pmxName = pmxEntries[0].name;
        let targetPmxPath = pmxEntries[0].path;
        if (pmxEntries.length > 1) {
          this.showLoading(false);
          const selectedName = await this.showZipModelSelect(pmxEntries.map((e) => e.name));
          if (!selectedName) {
            this.setStatusText("モデルの選択がキャンセルされました。");
            return;
          }
          const matched = pmxEntries.find((e) => e.name === selectedName);
          targetPmxPath = matched ? matched.path : selectedName;
          pmxName = selectedName;
        }
        this.showLoading(true, `ZIP「${zipFile.name}」から必要ファイルを解凍中...`);
        const entries = await extractZipEntries(zipFile, { targetPmxPath });
        this.mmdManager.addFiles(entries);
        console.info(
          `[Perf] ZIP解凍 (${zipFile.name}): ${(performance.now() - tZipStart).toFixed(0)}ms (${entries.length}ファイル)`
        );

        this.showLoading(true, "モデルデータを読み込み中...");
        await this.mmdManager.loadModel(pmxName, zipFile.name);
        this.updateDeployedModelsList();
        this.updatePlaybackControls();
        this.setStatusText(`ZIP「${zipFile.name}」からモデルを読み込みました。`);
        return;
      }

      const vmdToc = toc.filter((e) => e.name.toLowerCase().endsWith(".vmd"));
      if (vmdToc.length > 0) {
        this.showLoading(true, `ZIP「${zipFile.name}」を展開中...`);
        const entries = await extractZipEntries(zipFile);
        this.mmdManager.addFiles(entries);
        const vmdEntries = entries.filter((e) => e.name.toLowerCase().endsWith(".vmd"));
        this.showLoading(false);
        for (const entry of vmdEntries) {
          const fakeFile = new File([entry.blob], entry.name);
          Object.defineProperty(fakeFile, "webkitRelativePath", {
            value: entry.path || entry.name,
            writable: false,
            configurable: true
          });
          await this._applyDroppedVmdFile(fakeFile);
        }
        return;
      }

      this.setStatusText(`ZIP「${zipFile.name}」内に .pmx / .vmd が見つかりませんでした。`);
    } catch (err) {
      console.error(err);
      this.setStatusText(`ZIP読み込みエラー: ${err.message}`);
    } finally {
      this.showLoading(false);
    }
  }

  async _applyDroppedVmdFile(vmdFile) {
    const isCamera = /camera|カメラ/i.test(vmdFile.name);
    if (isCamera) {
      this.showLoading(true, `カメラモーション「${vmdFile.name}」を適用中...`);
      try {
        this.mmdManager.addFiles([vmdFile]);
        await this.mmdManager.loadCameraMotion(vmdFile.webkitRelativePath || vmdFile.name);
        this.updateDeployedModelsList();
        if (this.autoPlayOnMotionToggle?.checked && !this.mmdManager.isPlaying) {
          this.mmdManager.play();
        }
        this.updatePlaybackControls();
        this.setStatusText(`カメラモーション「${vmdFile.name}」を適用しました。`);
      } catch (err) {
        console.error(err);
        this.setStatusText(`カメラモーション適用エラー: ${err.message}`);
      } finally {
        this.showLoading(false);
      }
      return;
    }

    if (this.mmdManager.deployedModels.size === 0) {
      this.setStatusText(`モーション「${vmdFile.name}」をアセットに追加しました（先にモデルを読み込んでください）。`);
      return;
    }

    await this.handleMotionLoadForModel(vmdFile, this.mmdManager.activeModelId);
  }

  enterPseudoFullscreen() {
    document.body.classList.add("pseudo-fullscreen");
    this.fullscreenButton?.classList.add("overlay-button--active");
    window.dispatchEvent(new Event("resize"));
  }

  exitPseudoFullscreen() {
    document.body.classList.remove("pseudo-fullscreen");
    this.fullscreenButton?.classList.remove("overlay-button--active");
    window.dispatchEvent(new Event("resize"));
  }

  setupConsoleHook() {
    if (!this.consoleLogContainer) return;

    const originalConsole = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error
    };
    this._originalConsole = originalConsole;

    const formatArg = (arg) => {
      if (arg instanceof Error) {
        return arg.stack || arg.message || String(arg);
      }
      if (arg !== null && typeof arg === "object") {
        try {
          return JSON.stringify(arg);
        } catch (_) {
          return String(arg);
        }
      }
      return String(arg);
    };

    const scheduleScroll = () => {
      if (!this.consoleAutoscrollToggle?.checked || !this.consoleLogContainer) return;
      if (this._consoleScrollRaf) return;
      this._consoleScrollRaf = requestAnimationFrame(() => {
        this._consoleScrollRaf = 0;
        if (this.consoleAutoscrollToggle?.checked && this.consoleLogContainer) {
          this.consoleLogContainer.scrollTop = this.consoleLogContainer.scrollHeight;
        }
      });
    };

    const addLogToUI = (type, args) => {
      if (!this.consoleLogContainer) return;

      const message = args.map(formatArg).join(" ");

      const line = document.createElement("div");
      line.className = `console-log-line log-${type}`;

      const now = new Date();
      const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;

      line.textContent = `[${timeStr}] ${message}`;

      this.consoleLogContainer.appendChild(line);

      // 最大保持数を超えたら古いものを削除
      const maxLogs = 200;
      while (this.consoleLogContainer.childNodes.length > maxLogs) {
        this.consoleLogContainer.removeChild(this.consoleLogContainer.firstChild);
      }

      // 自動スクロール（rAF で1フレーム1回にバッチ化）
      scheduleScroll();
    };

    console.log = (...args) => {
      originalConsole.log.apply(console, args);
      addLogToUI("log", args);
    };

    console.info = (...args) => {
      originalConsole.info.apply(console, args);
      addLogToUI("info", args);
    };

    console.warn = (...args) => {
      originalConsole.warn.apply(console, args);
      addLogToUI("warn", args);
    };

    console.error = (...args) => {
      originalConsole.error.apply(console, args);
      addLogToUI("error", args);
    };

    // windowの未ハンドルのエラーもキャプチャする
    this._addGlobalListener(window, "error", (event) => {
      addLogToUI("error", [event.error || event.message]);
    });

    this._addGlobalListener(window, "unhandledrejection", (event) => {
      const reason = event.reason instanceof Error
        ? (event.reason.stack || event.reason.message)
        : event.reason;
      addLogToUI("error", [`Unhandled promise rejection: ${reason}`]);
    });

    // クリアボタンのイベント
    this.consoleClearButton?.addEventListener("click", () => {
      if (this.consoleLogContainer) {
        this.consoleLogContainer.innerHTML = "";
      }
    });

    // コピーボタンのイベント
    this.consoleCopyButton?.addEventListener("click", () => {
      if (this.consoleLogContainer) {
        const logLines = Array.from(this.consoleLogContainer.querySelectorAll(".console-log-line"))
          .map(line => line.textContent);
        const textToCopy = logLines.join("\n");

        navigator.clipboard.writeText(textToCopy)
          .then(() => {
            const originalText = this.consoleCopyButton.textContent;
            this.consoleCopyButton.textContent = "コピー完了！";
            setTimeout(() => {
              this.consoleCopyButton.textContent = originalText;
            }, 1500);
          })
          .catch(err => {
            console.error("Failed to copy logs: ", err);
          });
      }
    });
  }

  resourceMonitorActive = false;

  startResourceMonitor() {
    if (this._resourceMonitorTimer !== null) {
      clearInterval(this._resourceMonitorTimer);
      this._resourceMonitorTimer = null;
    }

    this.resourceMonitorActive = true;
    this.engine?.setPerformanceMonitoringEnabled?.(true);

    const hasMemoryApi = Boolean(window.performance && window.performance.memory);
    if (hasMemoryApi && this.monitorMemContainer) {
      this.monitorMemContainer.removeAttribute("hidden");
    }

    const updateMonitor = () => {
      if (!this.resourceMonitorActive) return;

      let fps = 0;
      if (this.engine?.engine && typeof this.engine.engine.getFps === "function") {
        fps = Math.round(this.engine.engine.getFps());
      }
      if (this.monitorFps) {
        this.monitorFps.textContent = String(fps);
      }

      if (hasMemoryApi && this.monitorMem) {
        const usedMem = (performance.memory.usedJSHeapSize / 1048576).toFixed(1);
        this.monitorMem.textContent = usedMem;
      }

      if (this.engine) {
        if (this.monitorDraw && typeof this.engine.drawTime === "number") {
          this.monitorDraw.textContent = this.engine.drawTime.toFixed(1);
        }
        if (this.monitorUpdate && typeof this.engine.updateTime === "number") {
          this.monitorUpdate.textContent = this.engine.updateTime.toFixed(1);
        }
      }
    };

    updateMonitor();
    this._resourceMonitorTimer = setInterval(updateMonitor, 1000);
  }

  stopResourceMonitor() {
    this.resourceMonitorActive = false;
    if (this._resourceMonitorTimer !== null) {
      clearInterval(this._resourceMonitorTimer);
      this._resourceMonitorTimer = null;
    }
    this.engine?.setPerformanceMonitoringEnabled?.(false);
  }

  dispose() {
    this.stopResourceMonitor();
    this.assetWorkspace?.dispose();

    if (this._zipModelSelectCancel) {
      this._zipModelSelectCancel();
    }

    if (this._consoleScrollRaf) {
      cancelAnimationFrame(this._consoleScrollRaf);
      this._consoleScrollRaf = 0;
    }

    if (this._originalConsole) {
      console.log = this._originalConsole.log;
      console.info = this._originalConsole.info;
      console.warn = this._originalConsole.warn;
      console.error = this._originalConsole.error;
      this._originalConsole = null;
    }

    for (const cleanup of this._disposables) {
      try {
        cleanup();
      } catch (_) {
        // ignore
      }
    }
    this._disposables = [];
  }
}

