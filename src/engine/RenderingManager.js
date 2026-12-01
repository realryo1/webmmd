import { Color3, Vector3 } from "@babylonjs/core/Maths/math";
import { Constants } from "@babylonjs/core/Engines/constants";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { ShadowGenerator } from "@babylonjs/core/Lights/Shadows/shadowGenerator";
import { CascadedShadowGenerator } from "@babylonjs/core/Lights/Shadows/cascadedShadowGenerator";
import { DefaultRenderingPipeline } from "@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/defaultRenderingPipeline";
import { SSAO2RenderingPipeline } from "@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/ssao2RenderingPipeline";
import { CubeTexture } from "@babylonjs/core/Materials/Textures/cubeTexture";
import { RawCubeTexture } from "@babylonjs/core/Materials/Textures/rawCubeTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { KeyLightGizmo } from "./KeyLightGizmo.js";

const VALID_QUALITY_PRESETS = new Set(["auto", "low", "medium", "high", "ultra"]);

const QUALITY_PRESETS = {
  low: {
    pixelRatio: 1,
    shadowMapSize: 512,
    useCascadedShadows: false,
    rimLight: false,
    bloom: false,
    fxaa: true,
    msaa: 0,
    sharpen: false,
    ssao: false
  },
  medium: {
    pixelRatio: 1,
    shadowMapSize: 1024,
    useCascadedShadows: false,
    rimLight: true,
    bloom: true,
    fxaa: true,
    msaa: 0,
    sharpen: false,
    // PBR 時のセルフ影感を補う（_syncSsao 側で PBR+デスクトップのみ有効）
    ssao: true
  },
  high: {
    pixelRatio: 1.5,
    shadowMapSize: 2048,
    useCascadedShadows: true,
    rimLight: true,
    bloom: true,
    fxaa: true,
    msaa: 2,
    sharpen: true,
    ssao: true
  },
  ultra: {
    pixelRatio: 2,
    shadowMapSize: 2048,
    useCascadedShadows: true,
    rimLight: true,
    bloom: true,
    fxaa: true,
    msaa: 4,
    sharpen: true,
    ssao: true
  }
};

/**
 * Standard(トゥーン)向けのライト強度。
 * ambient 0.5（MMD 互換）と重ねるため、key/fill を抑え肌の白飛びを避ける。
 * 総光量は旧 hemi0.5+dir0.7 に近い程度に保つ。
 */
const LIGHT_LEVELS_STANDARD = {
  // fill はシェーダーコスト削減のため Standard では無効化し、その分を hemi に統合
  hemi: 0.41,
  key: 0.52,
  fill: 0,
  rim: 0.14
};

/**
 * PBR はスタジオ Prefiltered HDR IBL と 3点＋リム照明を組み合わせる。
 * キーで立体感を出しつつ、強めのリムで髪・肩・脚の輪郭を際立たせる。
 */
const LIGHT_LEVELS_PBR = {
  hemi: 0.08,
  key: 1.25,
  fill: 0.08,
  rim: 0.65
};

/** マテリアルモード別の影の濃さ既定（0=無し〜1=真っ黒） */
const SHADOW_DARKNESS_STANDARD = 0.35;
const SHADOW_DARKNESS_PBR = 0.65;

/**
 * Standard(トゥーン)固定。品質プリセットでは解像度以外を触らない。
 * デスクトップ: medium 相当（影 1024 / rim ON）。
 * モバイル: 影 512 / rim OFF（144Hz で半レート落ちしにくい GPU 余裕を確保）。
 */
const STANDARD_BASELINE_DESKTOP = {
  // shadowEnabled はユーザー UI が管理（ここでは上書きしない）
  shadowMapSize: 1024,
  useCascadedShadows: false,
  rimLight: true,
  bloom: false,
  msaa: 0,
  sharpen: false,
  ssao: false,
  dof: false
};

const STANDARD_BASELINE_MOBILE = {
  shadowMapSize: 512,
  useCascadedShadows: false,
  rimLight: false,
  bloom: false,
  msaa: 0,
  sharpen: false,
  ssao: false,
  dof: false
};

/**
 * 描画（照明・影・ポストFX・IBL・品質）の中枢。
 */
export class RenderingManager {
  engine = null;
  scene = null;
  camera = null;

  hemiLight = null;
  keyLight = null;
  fillLight = null;
  rimLight = null;
  shadowGenerator = null;

  pipeline = null;
  ssaoPipeline = null;

  qualityPreset = "auto";
  resolvedQuality = "medium";
  materialMode = "standard"; // "standard" | "pbr"
  xrMode = false;

  settings = {
    shadowEnabled: true,
    shadowMapSize: 1024,
    useCascadedShadows: false,
    shadowDarkness: SHADOW_DARKNESS_STANDARD,
    bloom: false,
    // HDR 領域（Emissive 発光パーツ・強ハイライト）のみ綺麗に滲ませ、肌や髪全体は白滲みさせない
    bloomThreshold: 1.08,
    bloomWeight: 0.28,
    fxaa: true,
    msaa: 0,
    dof: false,
    sharpen: false,
    ssao: false,
    ibl: true,
    // スタジオ Prefiltered HDR IBL の映り込みを活かす既定値
    iblIntensity: 0.78,
    exposure: 1.0,
    contrast: 1.0,
    rimLight: true,
    // Directional キー（影を落とす主光）の方位・高度（度）
    // カメラは -Z 側・モデル正面は -Z 向き。斜め32°・仰角36°で顔と体に立体的な陰影を作る
    keyAzimuth: 32,
    keyElevation: 36,
    keyIntensityMul: 1.0
  };

  _envTexture = null;
  _fallbackEnvTexture = null;
  _iblLoadingPromise = null;
  _missingIblUrls = new Set();
  _savedContrast = 1.0;
  _deviceScore = 0;
  _fpsSamples = [];
  _autoObserver = null;
  _casters = new Map();
  _keyLightGizmo = null;
  /** PBR→Standard 切替時に退避し、PBR 復帰で復元する FX 設定 */
  _pbrFxSnapshot = null;
  /** XR 入場前に退避し、XR 離脱時に復元するユーザー設定 */
  _xrSnapshot = null;
  _disposed = false;

  constructor(engine, scene, camera) {
    this.engine = engine;
    this.scene = scene;
    this.camera = camera;
    this._deviceScore = this._scoreDevice();
  }

  get activeCamera() {
    return this.camera;
  }

  /**
   * アクティブカメラ切替時に呼び出し、ポストプロセスと SSAO を新カメラへアタッチする。
   * @param {import("@babylonjs/core/Cameras/camera").Camera} camera
   */
  setActiveCamera(camera) {
    if (!camera || camera === this.camera) return;
    const prevCamera = this.camera;
    this.camera = camera;

    if (this.pipeline) {
      if (typeof this.pipeline.addCamera === "function") {
        this.pipeline.addCamera(camera);
        if (prevCamera && typeof this.pipeline.removeCamera === "function") {
          this.pipeline.removeCamera(prevCamera);
        }
      } else if (this.scene?.postProcessRenderPipelineManager) {
        const mgr = this.scene.postProcessRenderPipelineManager;
        mgr.attachCamerasToRenderPipeline(this.pipeline.name, camera);
        if (prevCamera) {
          mgr.detachCamerasFromRenderPipeline(this.pipeline.name, prevCamera);
        }
      }
    }

    // SSAO2 はカメラ切替時に破棄し、新カメラに対して再生成する
    if (this.ssaoPipeline) {
      this.ssaoPipeline.dispose();
      this.ssaoPipeline = null;
    }
    if (this.pipeline) {
      this._syncPipelineFromSettings();
    }
  }

  /**
   * エンジン初期化直後に呼ぶ。ライト・影・ポストFX・IBL を構築する。
   */
  initialize() {
    this._disposed = false;

    // 再初期化時の残存リソースを整理
    if (this._keyLightGizmo) {
      this._keyLightGizmo.dispose();
      this._keyLightGizmo = null;
    }

    // MMD 互換: ambient は 0.5 が仕様。ライト過剰と重ねると白飛びするので光量は控えめに。
    this.scene.ambientColor = new Color3(0.5, 0.5, 0.5);

    // 既存ライトを除去してから再構築
    for (const light of [...this.scene.lights]) {
      light.dispose();
    }

    // フィル/リムは弱く足し、総光量は LIGHT_LEVELS_STANDARD で調整
    this.hemiLight = new HemisphericLight("hemiLight", new Vector3(0, 1, 0), this.scene);
    this.hemiLight.groundColor = new Color3(0.12, 0.12, 0.14);
    this.hemiLight.specular = new Color3(0, 0, 0);

    // キーライト（主光源・影キャスタ）— 方位/高度は settings から適用
    this.keyLight = new DirectionalLight("dirLight", Vector3.Down(), this.scene);
    // MMD は IK 等で AABB が巨大化しやすく、autoUpdateExtends だと影解像度が落ちて
    // セルフシャドウが消える。手動フラスタム + Z 自動計算で近傍精度を確保する。
    this.keyLight.shadowMinZ = 0.5;
    this.keyLight.shadowMaxZ = 60;
    this.keyLight.shadowFrustumSize = 14;
    this.keyLight.autoUpdateExtends = false;
    this.keyLight.autoCalcShadowZBounds = true;
    this.keyLight.shadowEnabled = true;
    this._keyLightGizmo = new KeyLightGizmo(this.scene);
    this._applyKeyLightDirection();

    // フィルライト（キーの反対側・右斜め前からの柔らかい補助光）
    this.fillLight = new DirectionalLight("fillLight", new Vector3(-0.65, -0.25, 0.72).normalize(), this.scene);
    this.fillLight.position = new Vector3(18, 12, -20);
    this.fillLight.diffuse = new Color3(0.92, 0.96, 1.0);
    this.fillLight.specular = new Color3(0.2, 0.22, 0.25);
    this.fillLight.shadowEnabled = false;

    // リムライト（背後斜め上からの輪郭強調ライト）
    this.rimLight = new DirectionalLight("rimLight", new Vector3(0.28, -0.32, -0.90).normalize(), this.scene);
    this.rimLight.position = new Vector3(-10, 18, 28);
    this.rimLight.diffuse = new Color3(0.90, 0.96, 1.0);
    this.rimLight.specular = new Color3(0.85, 0.92, 1.0);
    this.rimLight.shadowEnabled = false;

    this._setupImageProcessing();
    this._loadIblAsync();

    // プリセット初期適用（影生成器・パイプライン・照明・IBL を一括構築）
    this.setQualityPreset(this.qualityPreset);
  }

  _isMobile() {
    try {
      return /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    } catch (_) {
      return false;
    }
  }

  /**
   * 端末のリフレッシュレート（Hz）。取れなければ 60。
   * Android 144Hz で 72 固定になる半レート落ちを auto 品質で検知するために使う。
   */
  _getTargetRefreshRate() {
    try {
      const hz = screen?.refreshRate;
      if (typeof hz === "number" && hz >= 30 && hz <= 360) return hz;
    } catch (_) {
      // ignore
    }
    return 60;
  }

  _scoreDevice() {
    let score = 50;
    try {
      const cores = navigator.hardwareConcurrency || 4;
      const mem = navigator.deviceMemory || 4;
      score = Math.min(100, cores * 8 + mem * 6);
      if (this._isMobile()) score *= 0.55;
      if (this.engine) {
        const caps = this.engine.getCaps?.();
        if (caps && !caps.textureFloat) score *= 0.7;
      }
    } catch (_) {
      // ignore
    }
    return Math.max(10, Math.min(100, score));
  }

  _resolveAutoQuality() {
    const score = this._deviceScore;
    // 初回起動時など FPS サンプルが無い間は端末スコアのみで判定（高Hzモニタで強制 low になるのを防止）
    if (this._fpsSamples.length === 0) {
      if (score < 30) return "low";
      if (score < 50) return "medium";
      if (score < 75) return "high";
      return "ultra";
    }

    const avgFps =
      this._fpsSamples.reduce((a, b) => a + b, 0) / this._fpsSamples.length;
    // 60Hz 前提の絶対閾値だと 144Hz で 72fps（半レート）でも ultra のままになる。
    // リフレッシュ比で判定し、半レート落ちを品質低下のトリガにする。
    const refresh = this._getTargetRefreshRate();
    const ratio = avgFps / refresh;

    if (score < 30 || ratio < 0.45 || avgFps < 28) return "low";
    if (score < 50 || ratio < 0.65 || avgFps < 40) return "medium";
    if (score < 75 || ratio < 0.85 || avgFps < 52) return "high";
    return "ultra";
  }

  /** Standard は supersampling しない。PBR のモバイルは pixelRatio を 1 に上限。 */
  _effectivePixelRatio(cfg) {
    const raw = cfg?.pixelRatio || 1;
    if (this.materialMode === "standard") return 1;
    if (this._isMobile()) return Math.min(raw, 1);
    return raw;
  }

  _applyPixelRatio(cfg) {
    if (!this.engine) return;
    const ratio = this._effectivePixelRatio(cfg);
    this.engine.setHardwareScalingLevel(1 / ratio);
  }

  _getStandardBaseline() {
    return this._isMobile() ? STANDARD_BASELINE_MOBILE : STANDARD_BASELINE_DESKTOP;
  }

  setQualityPreset(preset) {
    const normalized =
      typeof preset === "string" && VALID_QUALITY_PRESETS.has(preset)
        ? preset
        : "auto";
    this.qualityPreset = normalized;

    if (this._autoObserver) {
      this.scene.onAfterRenderObservable.remove(this._autoObserver);
      this._autoObserver = null;
    }

    if (this.qualityPreset === "auto") {
      this.resolvedQuality = this._resolveAutoQuality();
      let frameCount = 0;
      this._autoObserver = this.scene.onAfterRenderObservable.add(() => {
        // Standard モードは品質プリセット非依存のため auto 品質再適用を行わない
        if (this.materialMode === "standard") return;
        frameCount++;
        if (frameCount % 30 !== 0) return;
        const fps = this.engine.getFps?.() || 60;
        this._fpsSamples.push(fps);
        if (this._fpsSamples.length > 20) this._fpsSamples.shift();
        if (frameCount % 180 === 0) {
          const next = this._resolveAutoQuality();
          if (next !== this.resolvedQuality) {
            this.resolvedQuality = next;
            this._applyPreset(QUALITY_PRESETS[next]);
          }
        }
      });
    } else {
      this.resolvedQuality = this.qualityPreset;
    }

    const cfg = QUALITY_PRESETS[this.resolvedQuality] || QUALITY_PRESETS.medium;
    this._applyPreset(cfg);
  }

  _applyPreset(cfg) {
    // Standard: 解像度は常に 1x。影・ポストFX は STANDARD_BASELINE 固定
    if (this.materialMode === "standard") {
      this._applyPixelRatio(cfg);
      this._applyStandardBaseline();
      return;
    }

    // settings スキーマ内の対象キーのみ明示的にコピー（exposure / shadowEnabled は保持、pixelRatio 等は混入させない）
    this.settings.shadowMapSize = cfg.shadowMapSize;
    this.settings.rimLight = !!cfg.rimLight;
    this.settings.fxaa = !!cfg.fxaa;
    if (this.xrMode) {
      // XR 中は重い効果を強制OFF（DoF は手動トグル専用のため上書きしない）
      this.settings.useCascadedShadows = false;
      this.settings.bloom = false;
      this.settings.msaa = 0;
      this.settings.sharpen = false;
      this.settings.ssao = false;
    } else {
      this.settings.useCascadedShadows = !!cfg.useCascadedShadows;
      this.settings.bloom = !!cfg.bloom;
      this.settings.msaa = cfg.msaa || 0;
      this.settings.sharpen = !!cfg.sharpen;
      this.settings.ssao = !!cfg.ssao;
    }

    this._applyCurrentPbrSettings(cfg);
  }

  /** 現在の this.settings を PBR モードの各種サブシステムへ一括反映（1回のみ適用） */
  _applyCurrentPbrSettings(cfg) {
    this._applyPixelRatio(cfg);

    if (this.rimLight) {
      this.rimLight.setEnabled(!!this.settings.rimLight && !this.xrMode);
    }

    this.setShadowEnabled(this.settings.shadowEnabled);
    this._setShadowResolution(this.settings.shadowMapSize);
    this._syncShadowFilteringForMode();
    this._syncShadowRefreshRate();
    this._syncPipelineFromSettings();
    this._syncLightingForMaterialMode();
    this._syncIblForMaterialMode();
    this.setExposure(this.settings.exposure);
  }

  /** Standard 向け固定設定を適用（品質プリセット非依存） */
  _applyStandardBaseline() {
    const fxaa = this.settings.fxaa;
    const exposure = this.settings.exposure;
    const shadowEnabled = this.settings.shadowEnabled;
    Object.assign(this.settings, this._getStandardBaseline(), { fxaa, exposure, shadowEnabled });

    if (this.rimLight) {
      this.rimLight.setEnabled(!!this.settings.rimLight && !this.xrMode);
    }

    this.setShadowEnabled(shadowEnabled);
    this._setShadowResolution(this.settings.shadowMapSize);
    // CSM→通常影へ戻す必要がある場合
    if (this.shadowGenerator instanceof CascadedShadowGenerator) {
      this._rebuildShadowGenerator();
    }
    this._syncShadowFilteringForMode();
    this._syncShadowRefreshRate();
    this._syncPipelineFromSettings();
    this._syncLightingForMaterialMode();
    this._syncIblForMaterialMode();
  }

  /** Standard / PBR でライト強度・環境色・スペキュラーを切り替える */
  _syncLightingForMaterialMode() {
    const levels = this.materialMode === "pbr" ? LIGHT_LEVELS_PBR : LIGHT_LEVELS_STANDARD;
    const keyMul = typeof this.settings.keyIntensityMul === "number" ? this.settings.keyIntensityMul : 1.0;
    const darkness =
      typeof this.settings.shadowDarkness === "number" ? this.settings.shadowDarkness : 0;

    // PBR: 影の濃さに応じて埋め光を緩やかに減衰（スタジオの立体感とリム光は維持する）
    let hemiMul = 1;
    let fillMul = 1;
    let rimMul = 1;
    let ambientMul = 1;
    if (this.materialMode === "pbr") {
      hemiMul = 1 - darkness * 0.45;
      fillMul = 1 - darkness * 0.40;
      rimMul = 1 - darkness * 0.12;
      ambientMul = 1 - darkness * 0.45;
    }

    if (this.hemiLight) {
      this.hemiLight.intensity = levels.hemi * hemiMul;
      if (this.materialMode === "pbr") {
        this.hemiLight.diffuse = new Color3(0.95, 0.97, 1.0);
        this.hemiLight.groundColor = new Color3(0.06, 0.07, 0.09);
        this.hemiLight.specular = new Color3(0.12, 0.12, 0.14);
      } else {
        this.hemiLight.diffuse = new Color3(1, 1, 1);
        this.hemiLight.groundColor = new Color3(0.12, 0.12, 0.14);
        this.hemiLight.specular = new Color3(0, 0, 0);
      }
    }
    if (this.keyLight) {
      this.keyLight.intensity = levels.key * keyMul;
      this.keyLight.diffuse =
        this.materialMode === "pbr"
          ? new Color3(1.0, 0.99, 0.97)
          : new Color3(1, 1, 1);
    }
    if (this.fillLight) {
      // Standard では fill を完全に無効化（有効なライトはオフでもシェーダーに含まれるため）
      this.fillLight.setEnabled(this.materialMode === "pbr");
      this.fillLight.intensity = levels.fill * fillMul;
    }
    if (this.rimLight) this.rimLight.intensity = levels.rim * rimMul;

    // PBR では scene.ambientColor を低く抑え、スタジオ HDR IBL と直射光で陰影を作る
    if (this.materialMode === "pbr") {
      this.scene.ambientColor = new Color3(0.06 * ambientMul, 0.065 * ambientMul, 0.08 * ambientMul);
    } else {
      this.scene.ambientColor = new Color3(0.5, 0.5, 0.5);
    }
  }

  /**
   * キーライトの方位角・高度から direction / position を更新する。
   * azimuth: 0=前(+Z)から時計回り（度）、elevation: 水平面からの仰角（度）
   */
  _applyKeyLightDirection() {
    if (!this.keyLight) return;
    const az = (this.settings.keyAzimuth * Math.PI) / 180;
    const el = (this.settings.keyElevation * Math.PI) / 180;
    const cosEl = Math.cos(el);
    // 光が進む方向（光源からシーンへ）
    const dir = new Vector3(
      Math.sin(az) * cosEl,
      -Math.sin(el),
      Math.cos(az) * cosEl
    );
    dir.normalize();
    this.keyLight.direction = dir;
    // 影の原点になる光源位置（キャラ上空付近）
    const dist = 35;
    this.keyLight.position = new Vector3(-dir.x * dist, -dir.y * dist, -dir.z * dist);
    this._updateKeyLightGizmo();
  }

  setKeyLightDirection(azimuthDeg, elevationDeg) {
    if (typeof azimuthDeg === "number" && !Number.isNaN(azimuthDeg)) {
      this.settings.keyAzimuth = ((azimuthDeg % 360) + 360) % 360;
    }
    if (typeof elevationDeg === "number" && !Number.isNaN(elevationDeg)) {
      this.settings.keyElevation = Math.max(5, Math.min(89, elevationDeg));
    }
    this._applyKeyLightDirection();
  }

  setKeyIntensityMul(mul) {
    const v = Number(mul);
    if (!Number.isFinite(v)) return;
    this.settings.keyIntensityMul = Math.max(0, Math.min(3, v));
    this._syncLightingForMaterialMode();
  }

  /** Unity 風キーライト位置ギズモの表示切替 */
  setKeyLightGizmoVisible(visible) {
    if (!this._keyLightGizmo) {
      this._keyLightGizmo = new KeyLightGizmo(this.scene);
    }
    this._keyLightGizmo.setVisible(!!visible);
    if (visible) {
      this._updateKeyLightGizmo();
    }
  }

  _updateKeyLightGizmo() {
    if (!this._keyLightGizmo?.visible) return;
    // 方位・高度をそのまま渡し、特異点のない回転を組む
    this._keyLightGizmo.update(this.settings.keyAzimuth, this.settings.keyElevation);
  }

  // --- Lights / Shadows ---

  /**
   * Standard デスクトップ: MEDIUM / Standard モバイル: LOW / PBR: HIGH
   * （モバイルで PCF HIGH/MEDIUM は GPU 時間を押し上げ、144→72 の半レート落ちの主因になりやすい）
   */
  _shadowFilteringQuality() {
    if (this.materialMode === "pbr") return ShadowGenerator.QUALITY_HIGH;
    return this._isMobile() ? ShadowGenerator.QUALITY_LOW : ShadowGenerator.QUALITY_MEDIUM;
  }

  /** 影生成器を再構築せずにモード別フィルタ品質を反映する */
  _syncShadowFilteringForMode() {
    if (this.shadowGenerator) {
      this.shadowGenerator.filteringQuality = this._shadowFilteringQuality();
    }
  }

  /**
   * Standard+モバイルは影マップを 2 フレームに 1 回更新。
   * 毎フレーム影パスが VSync 予算をわずかに超えると Android が 72fps にロックするため。
   */
  _syncShadowRefreshRate() {
    const map = this.shadowGenerator?.getShadowMap?.();
    if (!map) return;
    map.refreshRate =
      this.materialMode === "standard" && this._isMobile() ? 2 : 1;
  }

  /** Babylon.js の IShadowGenerator.setDarkness は 0=真っ黒〜1=影無しのため反転して渡す */
  _toBabylonShadowDarkness(darkness) {
    return 1 - Math.max(0, Math.min(1, darkness));
  }

  _rebuildShadowGenerator() {
    const casterEntries = [...this._casters.entries()];
    if (this.shadowGenerator) {
      this.shadowGenerator.dispose();
      this.shadowGenerator = null;
    }
    if (!this.keyLight) return;

    const size = this.settings.shadowMapSize || 1024;
    const useCsm =
      this.settings.useCascadedShadows &&
      !this.xrMode &&
      (this.resolvedQuality === "high" || this.resolvedQuality === "ultra");

    const darkness =
      typeof this.settings.shadowDarkness === "number"
        ? this.settings.shadowDarkness
        : SHADOW_DARKNESS_STANDARD;
    const babylonDarkness = this._toBabylonShadowDarkness(darkness);

    if (useCsm) {
      const csm = new CascadedShadowGenerator(size, this.keyLight);
      csm.numCascades = 2;
      csm.autoCalcDepthBounds = true;
      csm.lambda = 0.85;
      csm.cascadeBlendPercentage = 0.08;
      // セルフシャドウ向け: normalBias 過大だと体の影が消える
      csm.bias = 0.0003;
      csm.normalBias = 0.003;
      csm.transparencyShadow = true;
      csm.forceBackFacesOnly = true;
      csm.usePercentageCloserFiltering = true;
      csm.filteringQuality = this._shadowFilteringQuality();
      csm.setDarkness(babylonDarkness);
      this.shadowGenerator = csm;
    } else {
      const sg = new ShadowGenerator(size, this.keyLight);
      sg.usePercentageCloserFiltering = true;
      sg.filteringQuality = this._shadowFilteringQuality();
      sg.bias = 0.0003;
      sg.normalBias = 0.003;
      sg.transparencyShadow = true;
      sg.forceBackFacesOnly = true;
      sg.setDarkness(babylonDarkness);
      this.shadowGenerator = sg;
    }

    this.keyLight.shadowEnabled = !!this.settings.shadowEnabled;
    this._reapplyCasters(casterEntries);
    this._fitShadowFrustumToCasters();
    this._syncShadowRefreshRate();
  }

  _reapplyCasters(casterEntries = [...this._casters.entries()]) {
    if (!this.shadowGenerator || !this.settings.shadowEnabled) return;
    for (const [mesh, includeDescendants] of casterEntries) {
      if (mesh && !mesh.isDisposed?.()) {
        this._registerCasterMeshes(mesh, includeDescendants);
      }
    }
  }

  setShadowEnabled(enabled) {
    const on = !!enabled;
    this.settings.shadowEnabled = on;
    if (this.keyLight) {
      this.keyLight.shadowEnabled = on;
    }
    if (on) {
      if (!this.shadowGenerator) {
        this._rebuildShadowGenerator();
      } else {
        // OFF→ON 時、生成器はあるがキャスタ未登録のことがあるので再適用
        this._reapplyCasters();
      }
    }
  }

  setShadowDarkness(v) {
    const next = Math.max(0, Math.min(1, Number(v)));
    if (Number.isNaN(next)) return;
    this.settings.shadowDarkness = next;
    if (this.shadowGenerator && typeof this.shadowGenerator.setDarkness === "function") {
      this.shadowGenerator.setDarkness(this._toBabylonShadowDarkness(next));
    }
    // PBR: 埋め光・IBL も連動減衰（Standard では倍率 1 のまま）
    this._syncLightingForMaterialMode();
    this._syncIblForMaterialMode();
  }

  _setShadowResolution(size) {
    const next = parseInt(size, 10) || 1024;
    this.settings.shadowMapSize = next;

    if (!this.shadowGenerator) {
      this._rebuildShadowGenerator();
      return;
    }

    const wantCsm =
      this.settings.useCascadedShadows &&
      !this.xrMode &&
      (this.resolvedQuality === "high" || this.resolvedQuality === "ultra");
    const isCsm = this.shadowGenerator instanceof CascadedShadowGenerator;

    if (wantCsm !== isCsm) {
      this._rebuildShadowGenerator();
      return;
    }

    const shadowMap = this.shadowGenerator.getShadowMap?.();
    if (shadowMap && typeof shadowMap.resize === "function") {
      const currentSize = shadowMap.getSize?.();
      const curWidth = typeof currentSize === "number" ? currentSize : currentSize?.width;
      if (curWidth === next) return;
      shadowMap.resize(next);
    } else {
      this._rebuildShadowGenerator();
    }
  }

  addShadowCaster(mesh, includeDescendants = true) {
    if (!mesh) return;
    const include = !!includeDescendants;
    this._casters.set(mesh, include);
    if (!this.shadowGenerator) {
      this._rebuildShadowGenerator();
      return;
    }
    if (!this.settings.shadowEnabled) return;
    this._registerCasterMeshes(mesh, include);
    this._fitShadowFrustumToCasters();
  }

  /**
   * キャスタ群に合わせて Directional の影フラスタムを絞る。
   * MMD の巨大 AABB を避け、セルフシャドウに十分なテクセル密度を確保する。
   */
  _fitShadowFrustumToCasters() {
    if (!this.keyLight || this.keyLight.autoUpdateExtends) return;

    let maxAxis = 6;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let any = false;

    for (const [root, includeDescendants] of this._casters) {
      if (!root || root.isDisposed?.()) continue;
      const meshes =
        includeDescendants && root.getChildMeshes
          ? [root, ...root.getChildMeshes(false)]
          : [root];
      for (const m of meshes) {
        if (!m || m.isDisposed?.() || !m.getBoundingInfo) continue;
        if (typeof m.getTotalVertices === "function" && m.getTotalVertices() === 0) continue;
        if (this._isFullyInvisibleCaster(m)) continue;
        try {
          m.computeWorldMatrix(true);
          const bb = m.getBoundingInfo().boundingBox;
          const size = bb.extendSizeWorld;
          // IK ターゲット等の異常に大きいバウンディングは無視
          const axis = Math.max(size.x, size.y, size.z) * 2;
          if (!(axis > 0.05) || axis > 40) continue;
          maxAxis = Math.max(maxAxis, axis);
          const min = bb.minimumWorld;
          const max = bb.maximumWorld;
          minX = Math.min(minX, min.x);
          maxX = Math.max(maxX, max.x);
          minZ = Math.min(minZ, min.z);
          maxZ = Math.max(maxZ, max.z);
          any = true;
        } catch (_) {
          // ignore
        }
      }
    }

    let frustum = Math.max(10, maxAxis * 1.35);
    if (any && Number.isFinite(minX)) {
      const spread = Math.max(maxX - minX, maxZ - minZ);
      frustum = Math.max(frustum, spread * 1.25 + 2);
    }
    this.keyLight.shadowFrustumSize = Math.min(36, frustum);
  }

  _registerCasterMeshes(mesh, includeDescendants = true) {
    if (!this.shadowGenerator) return;

    const meshes = includeDescendants && mesh.getChildMeshes
      ? [mesh, ...mesh.getChildMeshes(false)]
      : [mesh];

    for (const m of meshes) {
      if (!m || m.isDisposed?.()) continue;
      if (typeof m.getTotalVertices === "function" && m.getTotalVertices() === 0) continue;
      const noRecv = this._hasNoShadowReceive(m);
      // 完全に見えないメッシュ・noShadowCast 指定材質はキャスタ除外
      if (!this._isFullyInvisibleCaster(m)) {
        this.shadowGenerator.addShadowCaster(m, false);
      }
      m.receiveShadows = !noRecv;
    }
    mesh.receiveShadows = true;
  }

  _hasNoShadowReceive(mesh) {
    const mat = mesh.material;
    if (!mat) return false;
    const mats = mat.subMaterials ? mat.subMaterials : [mat];
    return mats.length > 0 && mats.every((m) => m && m.metadata?.noShadowReceive === true);
  }

  removeShadowCaster(mesh) {
    if (!mesh) return;
    const includeDescendants = this._casters.get(mesh) ?? true;
    this._casters.delete(mesh);
    if (this.shadowGenerator) {
      this.shadowGenerator.removeShadowCaster(mesh, includeDescendants);
    }
    this._fitShadowFrustumToCasters();
  }

  _isFullyInvisibleCaster(mesh) {
    if (mesh.isVisible === false || mesh.visibility === 0) return true;
    const mat = mesh.material;
    if (!mat) return false;
    const mats = mat.subMaterials ? mat.subMaterials : [mat];
    if (!mats.length) return false;
    // 全マテリアルが完全透明、または noShadowCast（前髪影デカール・瞳ハイライト等）のときキャスタ除外
    return mats.every(
      (m) =>
        m &&
        ((typeof m.alpha === "number" && m.alpha <= 0.01) || m.metadata?.noShadowCast === true)
    );
  }

  enableReceiveShadows(rootMesh) {
    if (!rootMesh) return;
    const meshes = rootMesh.getChildMeshes
      ? [rootMesh, ...rootMesh.getChildMeshes(false)]
      : [rootMesh];
    for (const m of meshes) {
      m.receiveShadows = !this._hasNoShadowReceive(m);
    }
  }

  // --- Image processing / Exposure ---

  _setupImageProcessing() {
    const ipc = this.scene.imageProcessingConfiguration;
    if (!ipc) return;
    ipc.isEnabled = true;
    ipc.toneMappingEnabled = true;
    ipc.toneMappingType = 1; // ACES
    ipc.exposure = this.settings.exposure;
    ipc.contrast = this.settings.contrast;
    this._syncImageProcessingMode();
  }

  /**
   * トーンマップ/露出の適用方法をモード別に切り替える。
   * - PBR: ポストプロセスで一括適用（マテリアルとの二重露出を防ぐ）
   * - Standard: マテリアルシェーダー内でインライン適用。
   *   オフスクリーンRT + 全画面パスを丸ごと省けるため大幅に軽い。
   *   （副作用: GridMaterial 等の非対応マテリアルにはトーンマップがかからない）
   */
  _syncImageProcessingMode() {
    const byPost = this.materialMode === "pbr";
    const ipc = this.scene.imageProcessingConfiguration;
    if (ipc) {
      if (ipc.applyByPostProcess !== byPost) {
        ipc.applyByPostProcess = byPost;
      }
      // PBR では色相ズレ・肌くすみを防ぐ Khronos PBR Neutral (2)、Standard では ACES (1)
      const desiredToneMapping = byPost ? 2 : 1;
      if (ipc.toneMappingType !== desiredToneMapping) {
        ipc.toneMappingType = desiredToneMapping;
      }
    }
    if (this.pipeline && this.pipeline.imageProcessingEnabled !== byPost) {
      this.pipeline.imageProcessingEnabled = byPost;
    }
  }

  setExposure(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    const clamped = Math.max(0, v);
    this.settings.exposure = clamped;
    const ipc = this.scene.imageProcessingConfiguration;
    if (ipc) {
      ipc.exposure = clamped;
      // マテリアル個別の cameraExposure は触らない（シーン IPC + ポストプロセスで一元管理）
    }
  }

  setContrast(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    const clamped = Math.max(0, v);
    this.settings.contrast = clamped;
    if (this.scene.imageProcessingConfiguration) {
      this.scene.imageProcessingConfiguration.contrast = clamped;
    }
  }

  // --- Post FX ---

  _ensurePipeline() {
    if (this.pipeline) return;
    this.pipeline = new DefaultRenderingPipeline(
      "defaultPipeline",
      true,
      this.scene,
      [this.camera]
    );
    this.pipeline.bloomEnabled = false;
    this.pipeline.fxaaEnabled = true;
    // トーンマップ適用方法（ポスト or インライン）はモード別に同期
    this._syncImageProcessingMode();
    this.pipeline.sharpenEnabled = false;
    this.pipeline.depthOfFieldEnabled = false;
    // Bloom 既定を肌が滲まない高めの閾値に
    this.pipeline.bloomThreshold = this.settings.bloomThreshold;
    this.pipeline.bloomWeight = this.settings.bloomWeight;
    this._syncPipelineFromSettings();
  }

  _syncPipelineFromSettings() {
    this._ensurePipeline();
    const p = this.pipeline;
    const s = this.settings;
    const heavyOff = this.xrMode;
    // Bloom / DoF / Sharpen / MSAA は PBR 専用（Standard はトゥーン見た目を優先）
    const pbrFx = this.materialMode === "pbr";
    // モバイル Standard は全画面パスを避け、144Hz の半レート落ちを抑える
    const allowFxaa = !(this.materialMode === "standard" && this._isMobile());

    p.bloomEnabled = pbrFx && !heavyOff && !!s.bloom;
    if (p.bloomEnabled) {
      p.bloomThreshold = s.bloomThreshold;
      p.bloomWeight = s.bloomWeight;
      p.bloomKernel = 96;
      p.bloomScale = 0.5;
    }

    p.fxaaEnabled = allowFxaa && !!s.fxaa;
    p.samples = heavyOff || !pbrFx ? 1 : (s.msaa || 1);
    this._syncImageProcessingMode();

    p.sharpenEnabled = pbrFx && !heavyOff && !!s.sharpen;
    if (p.sharpenEnabled) {
      p.sharpen.edgeAmount = 0.2;
    }

    p.depthOfFieldEnabled = pbrFx && !heavyOff && !!s.dof;
    if (p.depthOfFieldEnabled) {
      p.depthOfFieldBlurLevel = 1;
      p.depthOfField.focalLength = 50;
      p.depthOfField.fStop = 2.8;
      p.depthOfField.focusDistance = 2000;
    }

    this._syncSsao(pbrFx && !heavyOff && !!s.ssao);
  }

  _syncSsao(enabled) {
    // medium 以上でセルフシャドウ不足を SSAO で補う（デスクトップ + PBR）
    const qualityOk =
      this.resolvedQuality === "medium" ||
      this.resolvedQuality === "high" ||
      this.resolvedQuality === "ultra";
    const allow =
      enabled &&
      this.materialMode === "pbr" &&
      qualityOk &&
      !this._isMobile();

    if (!allow) {
      if (this.ssaoPipeline) {
        this.ssaoPipeline.dispose();
        this.ssaoPipeline = null;
      }
      return;
    }

    if (!this.ssaoPipeline) {
      this.ssaoPipeline = new SSAO2RenderingPipeline(
        "ssao",
        this.scene,
        { ssaoRatio: 0.65, blurRatio: 0.65 },
        [this.camera]
      );
      // MMD スケール（身長約20）向けに自然なコンタクトシャドウ半径へ最適化
      this.ssaoPipeline.radius = 0.85;
      this.ssaoPipeline.totalStrength = 0.65;
      this.ssaoPipeline.expensiveBlur = true;
      this.ssaoPipeline.samples = 16;
      this.ssaoPipeline.maxZ = 100;
      this.ssaoPipeline.bilateralSoften = 1.0;
      this.ssaoPipeline.bilateralTolerance = 1.0;
    }
  }

  setBloomEnabled(v) {
    this.settings.bloom = !!v;
    this._syncPipelineFromSettings();
  }

  setFxaaEnabled(v) {
    this.settings.fxaa = !!v;
    this._syncPipelineFromSettings();
  }

  setDofEnabled(v) {
    this.settings.dof = !!v;
    this._syncPipelineFromSettings();
  }

  setSharpenEnabled(v) {
    this.settings.sharpen = !!v;
    this._syncPipelineFromSettings();
  }

  setSsaoEnabled(v) {
    this.settings.ssao = !!v;
    this._syncPipelineFromSettings();
  }

  // --- IBL ---

  async _loadIblAsync() {
    if (this._envTexture) return;
    if (this._iblLoadingPromise) return this._iblLoadingPromise;

    const run = async () => {
      const base = (import.meta.env?.BASE_URL || "/").replace(/\/?$/, "/");
      const candidates = [
        `${base}env/studio.env`,
        `${base}env/default.env`
      ];

      for (const url of candidates) {
        if (this._missingIblUrls.has(url)) continue;
        try {
          const ok = await this._urlExists(url);
          if (this._disposed) return;
          if (!ok) {
            this._missingIblUrls.add(url);
            continue;
          }
          if (this._envTexture) {
            this._envTexture.dispose();
          }
          this._envTexture = CubeTexture.CreateFromPrefilteredData(url, this.scene);
          this._envTexture.name = "iblEnv";
          this._syncIblForMaterialMode();
          return;
        } catch (e) {
          console.warn("[RenderingManager] IBL load failed:", url, e);
        }
      }

      if (this._disposed) return;
      // フォールバック: プログラム生成の簡易環境キューブ（PBR 時のみ使用。prefiltered ではない）
      if (this._fallbackEnvTexture) {
        this._fallbackEnvTexture.dispose();
        this._fallbackEnvTexture = null;
      }
      this._fallbackEnvTexture = this._createFallbackEnvTexture();
      this._syncIblForMaterialMode();
    };

    this._iblLoadingPromise = run().finally(() => {
      this._iblLoadingPromise = null;
    });
    return this._iblLoadingPromise;
  }

  /**
   * Standard(トゥーン)では environmentTexture を当てない。
   * PBR では必ず IBL を当てる（無いと直射光だけでは真っ暗に近い）。
   */
  _syncIblForMaterialMode() {
    const wantIbl = this.materialMode === "pbr" && !!this.settings.ibl && !this.xrMode;
    if (!wantIbl) {
      this.scene.environmentTexture = null;
      this.scene.environmentIntensity = 0;
      return;
    }
    if (!this._envTexture && !this._fallbackEnvTexture) {
      // まだロード中ならフォールバック生成を試みる
      this._fallbackEnvTexture = this._createFallbackEnvTexture();
    }
    const env = this._envTexture || this._fallbackEnvTexture;
    if (env) {
      this.scene.environmentTexture = env;
      // スライダー値を尊重（以前は Math.max(1.0,…) で影が潰れていた）
      // フォールバック（非 prefiltered）のみわずかにブースト
      const boost = this._envTexture ? 1.0 : 1.15;
      const intensity = typeof this.settings.iblIntensity === "number"
        ? this.settings.iblIntensity
        : 0.78;
      // 影の濃さに応じて緩やかに IBL を調整（スタジオハイライトは殺さない）
      const darkness =
        typeof this.settings.shadowDarkness === "number" ? this.settings.shadowDarkness : 0;
      const darknessMul = 1 - darkness * 0.22;
      this.scene.environmentIntensity = Math.max(0, intensity) * boost * darknessMul;
    }
  }

  _urlExists(url) {
    return fetch(url, { method: "HEAD" })
      .then((r) => {
        if (!r.ok) return false;
        const ct = (r.headers?.get("content-type") || "").toLowerCase();
        // SPA フォールバックで index.html が 200 OK で返るケースを除外
        if (ct.includes("text/html")) return false;
        return true;
      })
      .catch(() => false);
  }

  _createFallbackEnvTexture() {
    try {
      const size = 128;
      const faces = [];
      // PBR 反射が方向性を持って見えるよう、屋内照明風のパターンを生成
      // WebGL / Babylon.js キューブマップ順序: [+X, -X, +Y, -Y, +Z, -Z]
      // 天井(+Y)=暖白色、床(-Y)=暗め、前面(+Z)=明るい窓側、背面(-Z)=暗めの壁、側面(±X)=暖色の壁
      const facePatterns = [
        // +X (右面): 暖色の壁
        { top: [140, 130, 120], bottom: [90, 85, 75] },
        // -X (左面): 暖色の壁
        { top: [140, 130, 120], bottom: [90, 85, 75] },
        // +Y (天井): 暖白色の天井灯
        { top: [210, 205, 190], bottom: [180, 175, 160] },
        // -Y (床): 暗い床材
        { top: [85, 80, 75], bottom: [50, 48, 45] },
        // +Z (前面): 明るい窓側/天井灯
        { top: [185, 180, 170], bottom: [120, 115, 105] },
        // -Z (背面): 暗めの壁
        { top: [110, 105, 100], bottom: [65, 60, 55] }
      ];
      for (let f = 0; f < 6; f++) {
        const pat = facePatterns[f];
        const data = new Uint8Array(size * size * 4);
        for (let y = 0; y < size; y++) {
          const t = y / size;
          const r = Math.round(pat.top[0] * (1 - t) + pat.bottom[0] * t);
          const g = Math.round(pat.top[1] * (1 - t) + pat.bottom[1] * t);
          const b = Math.round(pat.top[2] * (1 - t) + pat.bottom[2] * t);
          for (let x = 0; x < size; x++) {
            const i = (y * size + x) * 4;
            // すこしノイズを加えて反射にディテールを出す
            const noise = (Math.random() - 0.5) * 6;
            data[i] = Math.max(0, Math.min(255, r + noise));
            data[i + 1] = Math.max(0, Math.min(255, g + noise));
            data[i + 2] = Math.max(0, Math.min(255, b + noise));
            data[i + 3] = 255;
          }
        }
        faces.push(data);
      }
      const tex = new RawCubeTexture(
        this.scene,
        faces,
        size,
        Constants.TEXTUREFORMAT_RGBA,
        undefined,
        true, // genMipMaps
        false
      );
      tex.name = "fallbackIbl";
      tex.coordinatesMode = Texture.SKYBOX_MODE;
      return tex;
    } catch (e) {
      console.warn("[RenderingManager] Failed to create fallback IBL", e);
      return null;
    }
  }

  setIblEnabled(enabled) {
    this.settings.ibl = !!enabled;
    if (enabled && !this._envTexture && !this._fallbackEnvTexture) {
      this._loadIblAsync();
      return;
    }
    this._syncIblForMaterialMode();
  }

  setIblIntensity(v) {
    this.settings.iblIntensity = Math.max(0, Number(v) || 0);
    this._syncIblForMaterialMode();
  }

  // --- Material mode / XR ---

  setMaterialMode(mode) {
    const next = mode === "pbr" ? "pbr" : "standard";
    const prev = this.materialMode;
    this.materialMode = next;

    const cfg = QUALITY_PRESETS[this.resolvedQuality] || QUALITY_PRESETS.medium;

    if (next === "pbr") {
      // Standard 滞在中に潰した PBR FX を復元（無ければプリセット既定）
      const snap = this._pbrFxSnapshot;

      // まず最終設定を this.settings 上で確定させ、サブシステムへの反映は1回に集約する
      this.settings.shadowMapSize = cfg.shadowMapSize;
      this.settings.rimLight = !!cfg.rimLight;
      this.settings.useCascadedShadows = this.xrMode ? false : !!cfg.useCascadedShadows;
      this.settings.msaa = this.xrMode ? 0 : (cfg.msaa || 0);
      this.settings.bloom = this.xrMode ? false : (snap && typeof snap.bloom === "boolean" ? snap.bloom : !!cfg.bloom);
      this.settings.sharpen = this.xrMode ? false : (snap && typeof snap.sharpen === "boolean" ? snap.sharpen : !!cfg.sharpen);
      this.settings.ssao = this.xrMode
        ? false
        : (snap && typeof snap.ssao === "boolean"
            ? snap.ssao
            : (this.resolvedQuality !== "low" ? true : !!cfg.ssao));
      if (snap && typeof snap.dof === "boolean") {
        this.settings.dof = snap.dof;
      }

      this.settings.ibl = snap ? !!snap.ibl : true;
      if (snap && typeof snap.iblIntensity === "number") {
        this.settings.iblIntensity = snap.iblIntensity;
      } else if (!(this.settings.iblIntensity > 0)) {
        this.settings.iblIntensity = 0.78;
      }

      // PBR への遷移時のみ contrast を微調整（暗室スタジオ HDR と PBR Neutral の自然なコントラストを活かす）
      if (prev !== "pbr") {
        this._savedContrast = this.settings.contrast;
        this.setContrast(Math.max(1.06, this._savedContrast + 0.06));
        this.settings.shadowDarkness = SHADOW_DARKNESS_PBR;
        if (this.shadowGenerator && typeof this.shadowGenerator.setDarkness === "function") {
          this.shadowGenerator.setDarkness(this._toBabylonShadowDarkness(SHADOW_DARKNESS_PBR));
        }
      }

      // 確定した最終設定に対して1回だけ適用
      this._applyCurrentPbrSettings(cfg);
      this._fitShadowFrustumToCasters();
    } else {
      // PBR 離脱前に FX を退避（復帰時用）
      if (prev === "pbr") {
        this._pbrFxSnapshot = {
          bloom: !!this.settings.bloom,
          dof: !!this.settings.dof,
          sharpen: !!this.settings.sharpen,
          ssao: !!this.settings.ssao,
          ibl: !!this.settings.ibl,
          iblIntensity: this.settings.iblIntensity
        };
      }
      if (this._savedContrast !== undefined) {
        this.setContrast(this._savedContrast);
      }
      if (prev !== "standard") {
        this.settings.shadowDarkness = SHADOW_DARKNESS_STANDARD;
        if (this.shadowGenerator && typeof this.shadowGenerator.setDarkness === "function") {
          this.shadowGenerator.setDarkness(this._toBabylonShadowDarkness(SHADOW_DARKNESS_STANDARD));
        }
      }
      // Standard 固定設定へ（解像度は supersampling 無し）
      this._applyPixelRatio(cfg);
      this._applyStandardBaseline();
    }
  }

  setXrMode(inXr) {
    const next = !!inXr;
    if (next === this.xrMode) return;
    this.xrMode = next;

    if (this.xrMode) {
      // XR 入場前のユーザー設定をスナップショット退避
      this._xrSnapshot = {
        exposure: this.settings.exposure,
        fxaa: this.settings.fxaa,
        bloom: this.settings.bloom,
        sharpen: this.settings.sharpen,
        ssao: this.settings.ssao,
        dof: this.settings.dof,
        msaa: this.settings.msaa,
        rimLight: this.settings.rimLight,
        useCascadedShadows: this.settings.useCascadedShadows
      };

      // SSAO / Bloom / DoF / シャープネス / CSM / リム / IBL を OFF
      if (this.pipeline) {
        this.pipeline.bloomEnabled = false;
        this.pipeline.depthOfFieldEnabled = false;
        this.pipeline.sharpenEnabled = false;
        this.pipeline.samples = 1;
      }
      if (this.ssaoPipeline) {
        this.ssaoPipeline.dispose();
        this.ssaoPipeline = null;
      }
      if (this.shadowGenerator instanceof CascadedShadowGenerator) {
        this.settings.useCascadedShadows = false;
        this._rebuildShadowGenerator();
      }
      if (this.rimLight) this.rimLight.setEnabled(false);
      this._syncIblForMaterialMode();
    } else {
      const cfg = QUALITY_PRESETS[this.resolvedQuality] || QUALITY_PRESETS.medium;
      // 退避したユーザー設定を復元（プリセット既定値で破壊しない）
      if (this._xrSnapshot) {
        Object.assign(this.settings, this._xrSnapshot);
        this._xrSnapshot = null;
      }
      if (this.materialMode === "standard") {
        this._applyPixelRatio(cfg);
        this._applyStandardBaseline();
      } else {
        this._applyCurrentPbrSettings(cfg);
      }
    }
  }

  dispose() {
    this._disposed = true;
    if (this._autoObserver) {
      this.scene.onAfterRenderObservable.remove(this._autoObserver);
      this._autoObserver = null;
    }
    if (this._keyLightGizmo) {
      this._keyLightGizmo.dispose();
      this._keyLightGizmo = null;
    }
    if (this.ssaoPipeline) {
      this.ssaoPipeline.dispose();
      this.ssaoPipeline = null;
    }
    if (this.pipeline) {
      this.pipeline.dispose();
      this.pipeline = null;
    }
    if (this.shadowGenerator) {
      this.shadowGenerator.dispose();
      this.shadowGenerator = null;
    }
    if (this.hemiLight) {
      this.hemiLight.dispose();
      this.hemiLight = null;
    }
    if (this.keyLight) {
      this.keyLight.dispose();
      this.keyLight = null;
    }
    if (this.fillLight) {
      this.fillLight.dispose();
      this.fillLight = null;
    }
    if (this.rimLight) {
      this.rimLight.dispose();
      this.rimLight = null;
    }
    this._casters.clear();
    if (this.scene) {
      this.scene.environmentTexture = null;
    }
    if (this._envTexture) {
      this._envTexture.dispose();
      this._envTexture = null;
    }
    if (this._fallbackEnvTexture) {
      this._fallbackEnvTexture.dispose();
      this._fallbackEnvTexture = null;
    }
  }
}
