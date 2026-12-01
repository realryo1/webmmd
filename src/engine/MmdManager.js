import { Vector3, Quaternion } from "@babylonjs/core/Maths/math.vector";
import { LoadAssetContainerAsync } from "@babylonjs/core/Loading/sceneLoader";
import { FileToolsOptions } from "@babylonjs/core/Misc/fileTools";
import { RegisterPmxLoader } from "babylon-mmd/esm/Loader/pmxLoader.pure";
import { RegisterMmdRuntimeModelAnimation } from "babylon-mmd/esm/Runtime/Animation/mmdRuntimeModelAnimation.pure";
import { RegisterMmdRuntimeCameraAnimation } from "babylon-mmd/esm/Runtime/Animation/mmdRuntimeCameraAnimation.pure";
import { MmdStandardMaterialBuilder } from "babylon-mmd/esm/Loader/mmdStandardMaterialBuilder";
import { MmdStandardMaterialProxy } from "babylon-mmd/esm/Runtime/mmdStandardMaterialProxy";
import { MmdRuntime } from "babylon-mmd/esm/Runtime/mmdRuntime";
import { MmdPhysics } from "babylon-mmd/esm/Runtime/Physics/mmdPhysics";
import { MmdCamera } from "babylon-mmd/esm/Runtime/mmdCamera.pure";
import { VmdLoader } from "babylon-mmd/esm/Loader/vmdLoader";
import { MmdPbrMaterialBuilder } from "./materials/MmdPbrMaterialBuilder";
import {
  findMatchingRayMmdPack,
  applyRayMmdPackToModel,
  disposeRayMmdResources
} from "./materials/RayMmdMaterialApplier";

// babylon-mmd 1.3 ツリーシェイク対応API: 各種ローダー/ランタイムアニメーションの副作用登録
RegisterPmxLoader();
RegisterMmdRuntimeModelAnimation();
RegisterMmdRuntimeCameraAnimation();

// 1x1透明PNGのBase64データからBlob URLを生成するヘルパー
const DUMMY_PNG_DATA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
let dummyBlobUrl = null;
function getDummyBlobUrl() {
  if (!dummyBlobUrl && typeof window !== "undefined") {
    try {
      const byteString = atob(DUMMY_PNG_DATA.split(",")[1]);
      const ab = new ArrayBuffer(byteString.length);
      const ia = new Uint8Array(ab);
      for (let i = 0; i < byteString.length; i++) {
        ia[i] = byteString.charCodeAt(i);
      }
      const blob = new Blob([ab], { type: "image/png" });
      dummyBlobUrl = URL.createObjectURL(blob);
    } catch (e) {
      console.warn("Failed to create dummy texture blob", e);
    }
  }
  return dummyBlobUrl;
}

function revokeDummyBlobUrl() {
  if (dummyBlobUrl) {
    URL.revokeObjectURL(dummyBlobUrl);
    dummyBlobUrl = null;
  }
}

function getBaseName(fileName) {
  const idx = fileName.lastIndexOf(".");
  return idx === -1 ? fileName : fileName.substring(0, idx);
}

function getExtension(fileName) {
  const idx = fileName.lastIndexOf(".");
  return idx === -1 ? "" : fileName.substring(idx + 1).toLowerCase();
}

const NON_IMAGE_EXTS = new Set(["sai", "psd", "txt", "zip"]);
const TEXTURE_EXTS = new Set(["png", "jpg", "jpeg", "bmp", "tga", "spa", "sph", "gif", "dds"]);
const AUDIO_EXTS = new Set(["wav", "mp3"]);

// 除外する不要な物理剛体のキーワード
const IGNORE_KEYWORDS = ["下着", "パンツ", "インナー", "アンダーウェア", "pants", "underwear", "inner"];

// 体幹・基幹ボーンのキーワード
const BODY_BASE_KEYWORDS = ["センター", "グルーブ", "腰", "骨盤", "下半身", "上半身", "首", "頭", "親", "体", "center", "groove", "waist", "pelvis", "lower body", "upper body", "neck", "head", "root", "spine", "hip", "torso", "body"];

// 揺れもののキーワード
const HAIR_KEYWORDS = ["髪", "ヘア", "hair", "ツインテ", "ポニテ", "前髪", "横髪", "後髪", "アホ毛", "サイド", "バック", "テール"];
const BREAST_KEYWORDS = ["胸", "おっぱい", "乳", "bust", "breast", "ちち"];
const SKIRT_KEYWORDS = ["スカート", "skirt", "裾", "フリル", "プリーツ"];
const ACCESSORY_KEYWORDS = ["リボン", "ribbon", "袖", "sleeve", "紐", "ひも", "帯", "飾り", "羽", "ウイング", "wing", "しっぽ", "尻尾", "tail"];

export class MmdManager {
  scene = null;
  camera = null; // デスクトップ用 ArcRotateCamera
  mmdPhysics = null;
  renderingManager = null;

  mmdRuntime = null;
  mmdCamera = null; // MMDカメラモーション再生用

  deployedModels = new Map(); // id -> { id, mesh, mmdModel, name, zipName, motions: Map, audio, audioAutoplayBlocked, userMorphOverrides, assetContainer }
  activeModelId = null;
  _modelIdCounter = 0;

  activeCameraMotion = null;
  activeCameraMotionName = null;
  cameraHandle = null;

  fileMap = new Map(); // relativePath -> { blobUrl, file }
  _fileIndexByKey = new Map(); // cleanPath -> indexedItem
  _fileNameIndex = new Map(); // fileName -> Array<indexedItem>
  _baseNameIndex = new Map(); // baseName -> Array<indexedItem>
  _audioBaseNameIndex = new Map(); // baseName -> blobUrl

  materialMode = "standard"; // "standard" | "pbr"
  keywordPresetsEnabled = true;
  _standardMaterialBuilder = null;
  _pbrMaterialBuilder = null;
  _workspaceFiles = [];

  breastPhysicsEnabled = true;
  breastPhysicsInertia = 1.0;
  physicsDisableGlobally = false;
  loopEnabled = false;
  boneLogEnabled = false;

  _loadingQueue = Promise.resolve();
  _beforeRenderObserver = null;
  _boneLogTimerId = null;

  constructor(scene, camera, _physicsPlugin, renderingManager = null) {
    this.scene = scene;
    this.camera = camera;
    this.renderingManager = renderingManager;

    // MmdRuntimeの初期化
    const mmdPhysics = new MmdPhysics(scene);
    this.mmdPhysics = mmdPhysics;
    this.mmdRuntime = new MmdRuntime(scene, mmdPhysics);
    this.mmdRuntime.register(scene);

    // MMDカメラモーション再生用のMmdCameraを生成しランタイムに登録
    this.mmdCamera = new MmdCamera("mmdCamera", new Vector3(0, 10, 0), scene);
    this.mmdRuntime.addAnimatable(this.mmdCamera);

    // マテリアルビルダー（共有インスタンス）を準備
    this._standardMaterialBuilder = new MmdStandardMaterialBuilder();
    // トゥーンエッジ（アウトライン）の適用を無効化
    this._standardMaterialBuilder.loadOutlineRenderingProperties = () => {};
    this._pbrMaterialBuilder = new MmdPbrMaterialBuilder();

    // 描画 FPS 非依存の 60Hz 固定ステップを適用
    this._applyPhysicsTimestep();

    // 音声同期用オブザーバーの登録
    this._beforeRenderObserver = this.scene.onBeforeRenderObservable.add(() => {
      if (!this.mmdRuntime) return;
      const runtimeTime = this.mmdRuntime.currentTime;
      const isPlaying = this.mmdRuntime.isAnimationPlaying;

      // モーションループ再生の処理
      if (this.loopEnabled && !isPlaying) {
        const duration = this.mmdRuntime.animationFrameTimeDuration;
        const currentFrame = this.mmdRuntime.currentFrameTime;
        if (duration > 0 && currentFrame >= duration) {
          this.reset();
          this.play();
          return;
        }
      }

      for (const model of this.deployedModels.values()) {
        const audio = model.audio;
        if (!audio) continue;

        if (!audio.loop) {
          audio.loop = true;
        }

        // 再生状態の同期（自動再生ブロック時は毎フレームの play() 連打を抑止）
        if (isPlaying && audio.paused) {
          if (!model.audioAutoplayBlocked) {
            audio.play().catch((e) => {
              model.audioAutoplayBlocked = true;
              console.warn("Audio play blocked:", e);
            });
          }
        } else if (!isPlaying && !audio.paused) {
          audio.pause();
        }

        // 再生速度微調整（playbackRate）による同期
        if (isPlaying && !audio.paused) {
          // Safariでのロード・デコード待ちのフリーズを防ぐため、
          // readyStateが 2 (HAVE_CURRENT_DATA) 未満の場合は同期処理を行わない
          if (audio.readyState < 2) {
            continue;
          }

          const audioTime = audio.currentTime;
          const diff = runtimeTime - audioTime; // 正なら音声が遅れている、負なら音声が進んでいる

          // ロード直後のズレに対応するため、強制シークのしきい値を 2.0 秒に緩和
          if (Math.abs(diff) > 2.0) {
            audio.currentTime = runtimeTime;
            if (audio.playbackRate !== 1.0) audio.playbackRate = 1.0;
          } else if (diff > 0.05) {
            // 音声が遅れている -> 再生速度を1.02倍にする
            if (audio.playbackRate !== 1.02) audio.playbackRate = 1.02;
          } else if (diff < -0.05) {
            // 音声が進んでいる -> 再生速度を0.98倍にする
            if (audio.playbackRate !== 0.98) audio.playbackRate = 0.98;
          } else if (Math.abs(diff) <= 0.02) {
            // ズレがほぼない -> 等倍再生に戻す
            if (audio.playbackRate !== 1.0) audio.playbackRate = 1.0;
          }
        } else {
          // 停止時は等倍に戻す
          if (audio.playbackRate !== 1.0) audio.playbackRate = 1.0;
        }
      }
    });

    // スペースキー押下時のボーンログリスナ登録
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this._handleKeyDown);
    }
  }

  _handleKeyDown = (e) => {
    const target = e.target;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (e.key === " " || e.code === "Space") {
      if (this._boneLogTimerId !== null) {
        clearTimeout(this._boneLogTimerId);
      }
      this._boneLogTimerId = setTimeout(() => {
        this._boneLogTimerId = null;
        if (this.boneLogEnabled) {
          this.dumpCurrentPoseAndMotion();
        }
      }, 100);
    }
  };

  setKeywordPresetsEnabled(enabled) {
    this.keywordPresetsEnabled = Boolean(enabled);
    if (this._pbrMaterialBuilder) {
      this._pbrMaterialBuilder.keywordPresetsEnabled = this.keywordPresetsEnabled;
    }
  }

  _removeFromIndices(cleanPath) {
    const prev = this._fileIndexByKey.get(cleanPath);
    if (!prev) return;
    this._fileIndexByKey.delete(cleanPath);

    const byName = this._fileNameIndex.get(prev.fileName);
    if (byName) {
      const idx = byName.indexOf(prev);
      if (idx !== -1) byName.splice(idx, 1);
      if (byName.length === 0) this._fileNameIndex.delete(prev.fileName);
    }

    const byBase = this._baseNameIndex.get(prev.baseName);
    if (byBase) {
      const idx = byBase.indexOf(prev);
      if (idx !== -1) byBase.splice(idx, 1);
      if (byBase.length === 0) this._baseNameIndex.delete(prev.baseName);
    }

    if (AUDIO_EXTS.has(prev.ext) && this._audioBaseNameIndex.get(prev.baseName) === prev.entry.blobUrl) {
      this._audioBaseNameIndex.delete(prev.baseName);
    }
  }

  _addToIndices(cleanPath, entry) {
    const segments = cleanPath.split("/").filter((s) => s && s !== ".");
    if (segments.length === 0) return;

    const fileName = segments[segments.length - 1];
    const baseName = getBaseName(fileName);
    const ext = getExtension(fileName);
    const item = {
      key: cleanPath,
      segments,
      fileName,
      baseName,
      ext,
      isNonImage: NON_IMAGE_EXTS.has(ext),
      entry
    };

    this._fileIndexByKey.set(cleanPath, item);

    let byName = this._fileNameIndex.get(fileName);
    if (!byName) {
      byName = [];
      this._fileNameIndex.set(fileName, byName);
    }
    byName.push(item);

    let byBase = this._baseNameIndex.get(baseName);
    if (!byBase) {
      byBase = [];
      this._baseNameIndex.set(baseName, byBase);
    }
    byBase.push(item);

    if (AUDIO_EXTS.has(ext)) {
      this._audioBaseNameIndex.set(baseName, entry.blobUrl);
    }
  }

  // ファイルをマップに追加（相対パス -> { blobUrl, file }）および事前索引構築
  addFiles(files) {
    for (const file of files) {
      const path = file.webkitRelativePath || file.path || file.name;
      const cleanPath = path.replace(/\\/g, "/").toLowerCase();

      // 既存のURLおよび索引エントリがあれば解放
      if (this.fileMap.has(cleanPath)) {
        URL.revokeObjectURL(this.fileMap.get(cleanPath).blobUrl);
        this._removeFromIndices(cleanPath);
      }

      const blob = file instanceof File ? file : file.blob;
      const blobUrl = URL.createObjectURL(blob);
      const entry = { blobUrl, file };
      this.fileMap.set(cleanPath, entry);
      this._addToIndices(cleanPath, entry);
    }
  }

  _scorePathCandidate(urlSegments, candidate) {
    const keySegments = candidate.segments;
    let score = 0;
    let urlIdx = urlSegments.length - 1;
    let keyIdx = keySegments.length - 1;

    while (urlIdx >= 0 && keyIdx >= 0) {
      const uSeg = urlSegments[urlIdx];
      const kSeg = keySegments[keyIdx];

      if (uSeg === "..") {
        urlIdx--;
        keyIdx--;
        continue;
      }

      if (urlIdx === urlSegments.length - 1) {
        score++;
      } else if (uSeg === kSeg) {
        score++;
      } else {
        break;
      }
      urlIdx--;
      keyIdx--;
    }

    if (candidate.isNonImage) {
      score -= 100;
    }
    return score;
  }

  resolvePath(url) {
    let cleanUrl = url;
    try {
      // 日本語（エンコード済み文字）やスペースをデコードする
      cleanUrl = decodeURIComponent(cleanUrl);
    } catch (_) {
      // URIデコードに失敗した場合はそのまま
    }
    cleanUrl = cleanUrl.replace(/\\/g, "/").toLowerCase();

    // "blob:https://..." や "http://..." のスキーマを除去
    cleanUrl = cleanUrl.replace(/^blob:/, "").replace(/^https?:\/\/[^\/]+/, "");

    // パスをセグメントに分割し、空要素や "." を除去する
    const urlSegments = cleanUrl.split("/").filter((s) => s && s !== ".");
    if (urlSegments.length === 0) return null;

    const urlFileName = urlSegments[urlSegments.length - 1];
    const urlBaseName = getBaseName(urlFileName);

    let bestMatchEntry = null;
    let maxScore = -Infinity;

    // 1. ファイル名完全一致を最優先で索引検索
    const exactCandidates = this._fileNameIndex.get(urlFileName);
    if (exactCandidates && exactCandidates.length > 0) {
      for (let i = 0; i < exactCandidates.length; i++) {
        const candidate = exactCandidates[i];
        const score = this._scorePathCandidate(urlSegments, candidate);
        if (score > maxScore) {
          maxScore = score;
          bestMatchEntry = candidate.entry;
        }
      }
    } else {
      // 2. 完全一致が無い場合のみベース名一致を索引検索
      const baseCandidates = this._baseNameIndex.get(urlBaseName);
      if (baseCandidates && baseCandidates.length > 0) {
        for (let i = 0; i < baseCandidates.length; i++) {
          const candidate = baseCandidates[i];
          const score = this._scorePathCandidate(urlSegments, candidate);
          if (score > maxScore) {
            maxScore = score;
            bestMatchEntry = candidate.entry;
          }
        }
      }
    }

    if (bestMatchEntry) {
      return bestMatchEntry.blobUrl;
    }

    // 解決に失敗したテクスチャに対しては、ダミーの1x1透明画像を返してエラーを回避する
    if (urlFileName) {
      const ext = getExtension(urlFileName);
      if (TEXTURE_EXTS.has(ext)) {
        const dummy = getDummyBlobUrl();
        if (dummy) return dummy;
      }
    }

    return null;
  }

  // ロード処理中のリクエストURLをフックしてBlob URLを解決するラッパー
  // 並行ロードでグローバルな FileToolsOptions.PreprocessUrl が競合しないよう直列化する
  async wrapLoading(action) {
    const run = async () => {
      const original = FileToolsOptions.PreprocessUrl;
      FileToolsOptions.PreprocessUrl = (url) => {
        const resolved = this.resolvePath(url);
        return resolved ? resolved : original(url);
      };
      try {
        return await action();
      } finally {
        FileToolsOptions.PreprocessUrl = original;
      }
    };

    const next = this._loadingQueue.then(run, run);
    this._loadingQueue = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  // materialMode に応じた共有マテリアルビルダーを返す
  _getMaterialBuilder() {
    return this.materialMode === "pbr" ? this._pbrMaterialBuilder : this._standardMaterialBuilder;
  }

  // 既存モデルと重ならない初期 X 座標スロット（0, 6, -6, 12, -12, ...）を探す
  _findAvailableInitialX() {
    const step = 6.0;
    const occupied = [];
    for (const model of this.deployedModels.values()) {
      if (model.mesh) {
        occupied.push(model.mesh.position.x);
      }
    }

    for (let k = 0; k < 100; k++) {
      const candidates = k === 0 ? [0] : [k * step, -k * step];
      for (const x of candidates) {
        const isTaken = occupied.some((ox) => Math.abs(ox - x) < 1.5);
        if (!isTaken) return x;
      }
    }
    return this.deployedModels.size * step;
  }

  async loadModel(pmxFileName, zipName = null) {
    const cleanPath = pmxFileName.replace(/\\/g, "/").toLowerCase();
    let entry = this.fileMap.get(cleanPath);
    if (!entry) {
      // 部分一致で検索
      for (const [key, e] of this.fileMap.entries()) {
        if (key.endsWith("/" + cleanPath) || cleanPath.endsWith("/" + key)) {
          entry = e;
          break;
        }
      }
    }

    if (!entry) {
      throw new Error(`Model file ${pmxFileName} not found in uploaded assets.`);
    }

    const tLoadStart = performance.now();
    // ReferenceFileResolver による解決をバイパスし、PreprocessUrl フックを用いてテクスチャ等を完全に解決する
    const pmxBlobUrl = entry.blobUrl;
    const materialBuilder = this._getMaterialBuilder();

    const container = await this.wrapLoading(async () => {
      return await LoadAssetContainerAsync(pmxBlobUrl, this.scene, {
        pluginExtension: ".pmx",
        pluginOptions: {
          mmdmodel: {
            materialBuilder
          }
        }
      });
    });
    const tAfterPmx = performance.now();

    container.addAllToScene();
    const mesh = container.meshes[0];

    // 既存モデルと重ならない空きスロットへ初期配置
    const initialX = this._findAvailableInitialX();
    mesh.position.set(initialX, 0, 0);

    // モデルのスケールは常に等倍（1.0）
    mesh.scaling.set(1.0, 1.0, 1.0);

    // トゥーンエッジ（アウトライン）を全マテリアルで無効化
    this._disableModelOutlines(mesh);

    // 描画マネージャ経由でシャドウキャスタ・受影を設定
    if (this.renderingManager) {
      this.renderingManager.addShadowCaster(mesh, true);
      this.renderingManager.enableReceiveShadows(mesh);
    }

    // 物理パラメータの自動最適化 (体幹FollowBone・揺れもの・除外フィルター等)
    this._optimizeModelPhysicsMetadata(mesh);

    // つま先IKの変形階層不整合を自動修正
    if (mesh.metadata && mesh.metadata.bones) {
      const bonesMetadata = mesh.metadata.bones;
      const leftLegIk = bonesMetadata.find((b) => b.name === "左足ＩＫ");
      const rightLegIk = bonesMetadata.find((b) => b.name === "右足ＩＫ");
      const leftToeIk = bonesMetadata.find((b) => b.name === "左つま先ＩＫ");
      const rightToeIk = bonesMetadata.find((b) => b.name === "右つま先ＩＫ");

      if (leftLegIk && leftToeIk && leftToeIk.transformOrder <= leftLegIk.transformOrder) {
        leftToeIk.transformOrder = leftLegIk.transformOrder + 1;
      }
      if (rightLegIk && rightToeIk && rightToeIk.transformOrder <= rightLegIk.transformOrder) {
        rightToeIk.transformOrder = rightLegIk.transformOrder + 1;
      }
    }

    // MmdRuntimeにモデルを登録
    const mmdModel = this.mmdRuntime.createMmdModel(mesh, {
      materialProxyConstructor: this.materialMode === "standard" ? MmdStandardMaterialProxy : null,
      trimMetadata: false,
      buildPhysics: true
    });

    // 物理初期化バグを防ぐため、レストポーズに戻してから物理状態を構築する
    if (mesh.skeleton) {
      mesh.skeleton.returnToRestPose();
    }
    mesh.computeWorldMatrix(true);

    this._applyRigidBodyStatesAfterCreate(mmdModel, mesh);
    this.mmdRuntime.initializeMmdModelPhysics(mmdModel);
    this._optimizeBreastPhysicsDirectly(mmdModel, mesh);
    this._optimizeBodyBasePhysicsDirectly(mmdModel, mesh);
    const tEnd = performance.now();
    console.info(
      `[Perf] モデル読込 (${pmxFileName}): 合計 ${(tEnd - tLoadStart).toFixed(0)}ms (PMX/テクスチャ: ${(tAfterPmx - tLoadStart).toFixed(0)}ms, 物理・構築: ${(tEnd - tAfterPmx).toFixed(0)}ms)`
    );

    const id = "model_" + this._modelIdCounter++;
    const modelEntry = {
      id,
      mesh,
      mmdModel,
      name: pmxFileName,
      zipName: zipName,
      motions: new Map(), // name -> { animation, handle }
      audio: null,
      audioAutoplayBlocked: false,
      userMorphOverrides: new Map(),
      assetContainer: container,
      rayMmdResources: null
    };
    this.deployedModels.set(id, modelEntry);
    this.activeModelId = id;

    // PBR モード時はアセットワークスペースから対応する Ray-MMD マテリアルパックを自動検出・適用
    if (this.materialMode === "pbr" && this._workspaceFiles.length > 0) {
      await this._tryAutoApplyRayMmd(modelEntry);
    }

    if (this.boneLogEnabled) {
      const boneCount = mmdModel.runtimeBones?.length ?? mesh.skeleton?.bones?.length ?? 0;
      console.log(`[MMD Model Loaded] ${pmxFileName} (ID: ${id}, Bones: ${boneCount})`);
    }

    return { id, mesh, mmdModel };
  }

  async loadMotion(vmdFileName, modelId = this.activeModelId) {
    const model = this.deployedModels.get(modelId);
    if (!model) {
      const available = Array.from(this.deployedModels.keys()).join(", ") || "(none)";
      throw new Error(
        `No active model or target model not found to load motion. (requested: ${modelId ?? "null"}, available: ${available})`
      );
    }

    // 既存のすべてのモーションと音声を解除する
    if (model.audio) {
      model.audio.pause();
      model.audio.src = "";
      model.audio = null;
    }
    model.audioAutoplayBlocked = false;

    for (const entry of model.motions.values()) {
      const handle = entry?.handle;
      if (handle !== undefined && handle !== null) {
        model.mmdModel.destroyRuntimeAnimation(handle);
      }
    }
    model.mmdModel.setRuntimeAnimation(null);
    model.motions.clear();

    // 再生時間を0にリセット
    this.mmdRuntime.seekAnimation(0);

    // モーション由来のモーフ残存をクリアし、ユーザー手動設定のみ復元
    this._restoreUserMorphOverrides(model);

    // スケルトンを初期姿勢に戻してから物理を再構築する
    if (model.mesh.skeleton) {
      model.mesh.skeleton.returnToRestPose();
    }
    model.mesh.computeWorldMatrix(true);

    // すべてのIKソルバーの状態を 1 (有効) にリセット
    if (model.mmdModel.ikSolverStates) {
      model.mmdModel.ikSolverStates.fill(1);
    }

    this.mmdRuntime.initializeMmdModelPhysics(model.mmdModel);
    this._optimizeBreastPhysicsDirectly(model.mmdModel, model.mesh);
    this._optimizeBodyBasePhysicsDirectly(model.mmdModel, model.mesh);

    const vmdBlobUrl = this.resolvePath(vmdFileName);
    if (!vmdBlobUrl) {
      throw new Error(`Motion file ${vmdFileName} not found.`);
    }

    const vmdLoader = new VmdLoader(this.scene);
    const animation = await this.wrapLoading(async () => {
      return await vmdLoader.loadAsync(vmdFileName, vmdBlobUrl);
    });

    const handle = model.mmdModel.createRuntimeAnimation(animation);
    model.mmdModel.setRuntimeAnimation(handle);
    model.motions.set(vmdFileName, { animation, handle });

    // 同名音声ファイル（.wav / .mp3）を事前索引から取得
    const lastSlash = vmdFileName.lastIndexOf("/");
    const fileNameOnly = lastSlash !== -1 ? vmdFileName.substring(lastSlash + 1) : vmdFileName;
    const lowerBase = getBaseName(fileNameOnly).toLowerCase();
    const audioBlobUrl = this._audioBaseNameIndex.get(lowerBase) || null;

    if (audioBlobUrl) {
      model.audio = new Audio(audioBlobUrl);
      model.audio.loop = true;
      model.audio.currentTime = this.mmdRuntime.currentTime;
      if (this.mmdRuntime.isAnimationPlaying) {
        model.audio.play().catch((e) => {
          model.audioAutoplayBlocked = true;
          console.warn("Audio play blocked:", e);
        });
      }
    }

    if (this.boneLogEnabled) {
      const trackCount =
        (animation.boneTracks?.length || 0) + (animation.movableBoneTracks?.length || 0);
      console.log(`[MMD Motion Loaded] ${vmdFileName} for ${model.name} (Tracks: ${trackCount})`);
    }
  }

  async loadCameraMotion(vmdFileName) {
    const vmdBlobUrl = this.resolvePath(vmdFileName);
    if (!vmdBlobUrl) {
      throw new Error(`Camera motion file ${vmdFileName} not found.`);
    }

    const vmdLoader = new VmdLoader(this.scene);
    const cameraAnimation = await this.wrapLoading(async () => {
      return await vmdLoader.loadAsync(vmdFileName, vmdBlobUrl);
    });

    // 既存のカメラモーションがあれば先に破棄する
    if (this.cameraHandle !== null && this.cameraHandle !== undefined) {
      this.mmdCamera.setRuntimeAnimation(null);
      this.mmdCamera.destroyRuntimeAnimation(this.cameraHandle);
      this.cameraHandle = null;
    }

    const handle = this.mmdCamera.createRuntimeAnimation(cameraAnimation);
    this.mmdCamera.setRuntimeAnimation(handle);

    this.activeCameraMotion = cameraAnimation;
    this.activeCameraMotionName = vmdFileName;
    this.cameraHandle = handle;

    // MMDカメラへ切り替え（RenderingManager にも通知してポストプロセス等を追従させる）
    this.scene.activeCamera = this.mmdCamera;
    this.renderingManager?.setActiveCamera?.(this.mmdCamera);
  }

  get isPlaying() {
    return this.mmdRuntime ? this.mmdRuntime.isAnimationPlaying : false;
  }

  unlockAudios() {
    for (const model of this.deployedModels.values()) {
      if (model.audio) {
        model.audioAutoplayBlocked = false;
        // Safari等の自動再生制限を解除するためのダミー再生
        model.audio
          .play()
          .then(() => {
            if (!this.mmdRuntime.isAnimationPlaying) {
              model.audio.pause();
            }
          })
          .catch((e) => {
            model.audioAutoplayBlocked = true;
            console.warn("Failed to unlock audio:", e);
          });
      }
    }
  }

  play() {
    this.mmdRuntime.playAnimation();
    for (const model of this.deployedModels.values()) {
      if (model.audio) {
        model.audioAutoplayBlocked = false;
        model.audio.play().catch((e) => {
          model.audioAutoplayBlocked = true;
          console.warn("Audio play blocked:", e);
        });
      }
    }
  }

  pause() {
    this.mmdRuntime.pauseAnimation();
    for (const model of this.deployedModels.values()) {
      if (model.audio) {
        model.audio.pause();
      }
    }
  }

  reset() {
    this.mmdRuntime.seekAnimation(0);
    const isPlaying = this.mmdRuntime.isAnimationPlaying;
    for (const model of this.deployedModels.values()) {
      if (model.audio) {
        model.audioAutoplayBlocked = false;
        model.audio.currentTime = 0;
        if (!isPlaying) {
          model.audio.pause();
        }
      }
      if (!isPlaying && model.mmdModel) {
        // 初期姿勢（Tポーズ）での物理リセット
        if (model.mesh.skeleton) {
          model.mesh.skeleton.returnToRestPose();
        }
        model.mesh.computeWorldMatrix(true);
        this.mmdRuntime.initializeMmdModelPhysics(model.mmdModel);
        this._optimizeBreastPhysicsDirectly(model.mmdModel, model.mesh);
        this._optimizeBodyBasePhysicsDirectly(model.mmdModel, model.mesh);
      }
    }
  }

  removeMotion(vmdFileName, modelId = this.activeModelId) {
    const model = this.deployedModels.get(modelId);
    if (!model || !model.motions.has(vmdFileName)) return;

    const entry = model.motions.get(vmdFileName);
    const handle = entry?.handle;
    model.mmdModel.setRuntimeAnimation(null);
    if (handle !== undefined && handle !== null) {
      model.mmdModel.destroyRuntimeAnimation(handle);
    }
    model.motions.delete(vmdFileName);

    if (model.audio) {
      model.audio.pause();
      model.audio.src = "";
      model.audio = null;
    }
    model.audioAutoplayBlocked = false;
  }

  removeCameraMotion() {
    if (this.mmdCamera) {
      this.mmdCamera.setRuntimeAnimation(null);
      if (this.cameraHandle !== null && this.cameraHandle !== undefined) {
        this.mmdCamera.destroyRuntimeAnimation(this.cameraHandle);
      }
    }
    this.cameraHandle = null;
    this.activeCameraMotion = null;
    this.activeCameraMotionName = null;

    // MMDカメラがアクティブだった場合はデスクトップ用カメラへ戻す
    if (this.scene && this.scene.activeCamera === this.mmdCamera) {
      this.scene.activeCamera = this.camera;
      this.renderingManager?.setActiveCamera?.(this.camera);
    }
  }

  removeModel(modelId) {
    const model = this.deployedModels.get(modelId);
    if (!model) return;

    this.deployedModels.delete(modelId);
    this._disposeModelEntry(model);
    if (this.activeModelId === modelId) {
      const keys = Array.from(this.deployedModels.keys());
      this.activeModelId = keys.length > 0 ? keys[0] : null;
    }
  }

  setModelPosition(modelId, x, y, z) {
    const model = this.deployedModels.get(modelId);
    if (model) {
      model.mesh.position.set(x, y, z);
    }
  }

  setModelRotation(modelId, xDeg, yDeg, zDeg) {
    const model = this.deployedModels.get(modelId);
    if (model) {
      const xRad = (xDeg * Math.PI) / 180;
      const yRad = (yDeg * Math.PI) / 180;
      const zRad = (zDeg * Math.PI) / 180;
      if (model.mesh.rotationQuaternion) {
        model.mesh.rotationQuaternion = Quaternion.RotationYawPitchRoll(yRad, xRad, zRad);
      } else {
        model.mesh.rotation.set(xRad, yRad, zRad);
      }
    }
  }

  clearDeployedModels() {
    const models = Array.from(this.deployedModels.values());
    this.deployedModels.clear();
    this.activeModelId = null;
    for (const model of models) {
      this._disposeModelEntry(model);
    }
    this.removeCameraMotion();
  }

  setLoopEnabled(enabled) {
    this.loopEnabled = enabled;
  }

  clear() {
    this.clearDeployedModels();

    // Blob URLを解放してメモリリークを防ぐ
    for (const entry of this.fileMap.values()) {
      URL.revokeObjectURL(entry.blobUrl);
    }
    this.fileMap.clear();
    this._fileIndexByKey.clear();
    this._fileNameIndex.clear();
    this._baseNameIndex.clear();
    this._audioBaseNameIndex.clear();
  }

  /**
   * マテリアルモード（standard / pbr）を切り替える (Phase 4-b)
   *
   * 現在配置されているモデル群を一旦破棄し、選択したマテリアルビルダーで読み直す。
   * 位置・回転・モーション・カメラモーション・モーフ・再生位置/状態はスナップショットから復元する。
   */
  async switchMaterialMode(mode) {
    const targetMode = mode === "pbr" ? "pbr" : "standard";
    if (targetMode === this.materialMode) return;

    const wasPlaying = this.isPlaying;
    const currentFrameTime = this.mmdRuntime.currentFrameTime;
    const savedCameraMotionName = this.activeCameraMotionName;

    // 現在配置されているモデルのスナップショットを保存
    const snapshots = [];
    for (const model of this.deployedModels.values()) {
      const rotationDeg = this._getMeshRotationDeg(model.mesh);
      snapshots.push({
        name: model.name,
        zipName: model.zipName,
        position: [model.mesh.position.x, model.mesh.position.y, model.mesh.position.z],
        rotation: rotationDeg,
        motionKeys: Array.from(model.motions.keys()),
        morphs: model.userMorphOverrides ? Array.from(model.userMorphOverrides.entries()) : []
      });
    }

    this.pause();
    this.clearDeployedModels();

    this.materialMode = targetMode;
    if (this.renderingManager) {
      this.renderingManager.setMaterialMode(targetMode);
    }
    this._pbrMaterialBuilder.keywordPresetsEnabled = this.keywordPresetsEnabled;

    for (const snap of snapshots) {
      const { id } = await this.loadModel(snap.name, snap.zipName);
      this.setModelPosition(id, snap.position[0], snap.position[1], snap.position[2]);
      this.setModelRotation(id, snap.rotation[0], snap.rotation[1], snap.rotation[2]);

      for (const motionName of snap.motionKeys) {
        await this.loadMotion(motionName, id);
      }
      for (const [morphName, value] of snap.morphs) {
        this.setMorphValue(id, morphName, value);
      }
    }

    if (savedCameraMotionName) {
      await this.loadCameraMotion(savedCameraMotionName);
    }

    await this.mmdRuntime.seekAnimation(currentFrameTime, true);
    if (wasPlaying) {
      this.play();
    }
  }

  // メッシュの現在の回転をオイラー角（度）で取得するヘルパー
  _getMeshRotationDeg(mesh) {
    const toDeg = (rad) => (rad * 180) / Math.PI;
    if (mesh.rotationQuaternion) {
      const euler = mesh.rotationQuaternion.toEulerAngles();
      return [toDeg(euler.x), toDeg(euler.y), toDeg(euler.z)];
    }
    return [toDeg(mesh.rotation.x), toDeg(mesh.rotation.y), toDeg(mesh.rotation.z)];
  }

  // 生存中の他モデル・シーン共有リソースが参照しているテクスチャ/スケルトン/アニメーショングループを収集
  _collectInUseResources(excludingModel) {
    const textures = new Set();
    const internalTextures = new Set();
    const skeletons = new Set();
    const animationGroups = new Set();

    const recordTexture = (tex) => {
      if (!tex) return;
      textures.add(tex);
      if (tex._texture) {
        internalTextures.add(tex._texture);
      }
    };

    const recordMaterialTextures = (mat) => {
      if (!mat) return;
      if (typeof mat.getActiveTextures === "function") {
        for (const tex of mat.getActiveTextures()) {
          recordTexture(tex);
        }
      }
      if (mat.subMaterials) {
        for (const sub of mat.subMaterials) {
          recordMaterialTextures(sub);
        }
      }
    };

    if (this.scene?.environmentTexture) {
      recordTexture(this.scene.environmentTexture);
    }

    for (const other of this.deployedModels.values()) {
      if (other === excludingModel) continue;
      const container = other.assetContainer;
      if (container) {
        for (const tex of container.textures || []) recordTexture(tex);
        for (const mat of container.materials || []) recordMaterialTextures(mat);
        for (const skel of container.skeletons || []) {
          if (skel) skeletons.add(skel);
        }
        for (const ag of container.animationGroups || []) {
          if (ag) animationGroups.add(ag);
        }
      }
      if (other.mesh?.skeleton) {
        skeletons.add(other.mesh.skeleton);
      }
    }

    return { textures, internalTextures, skeletons, animationGroups };
  }

  // モデル1体分の全リソースを解放する共通処理
  /** アセットワークスペースの全ファイル一覧を同期し、PBR 展開中モデルへ Ray-MMD パックがあれば自動適用する */
  setWorkspaceFiles(files) {
    this._workspaceFiles = Array.isArray(files) ? files : [];
  }

  async _tryAutoApplyRayMmd(modelEntry) {
    if (!modelEntry || this.materialMode !== "pbr") return null;
    const pack = findMatchingRayMmdPack(modelEntry.name, this._workspaceFiles);
    if (!pack) return null;
    try {
      return await applyRayMmdPackToModel({
        modelEntry,
        scene: this.scene,
        renderingManager: this.renderingManager,
        emdEntry: pack.emdEntry,
        packEntries: pack.packEntries
      });
    } catch (err) {
      console.warn("[RayMMD] 自動適用に失敗:", err);
      return null;
    }
  }

  async autoApplyRayMmdToDeployedModels() {
    if (this.materialMode !== "pbr" || this._workspaceFiles.length === 0) return 0;
    let appliedModels = 0;
    for (const modelEntry of this.deployedModels.values()) {
      if (modelEntry.rayMmdResources) continue;
      const res = await this._tryAutoApplyRayMmd(modelEntry);
      if (res && res.appliedCount > 0) appliedModels++;
    }
    return appliedModels;
  }

  _disposeModelEntry(model) {
    if (!model) return;
    disposeRayMmdResources(model);

    if (model.audio) {
      model.audio.pause();
      model.audio.src = "";
      model.audio = null;
    }
    model.audioAutoplayBlocked = false;

    if (model.mmdModel) {
      for (const entry of model.motions.values()) {
        const handle = entry?.handle;
        if (handle !== undefined && handle !== null) {
          model.mmdModel.destroyRuntimeAnimation(handle);
        }
      }
    }
    model.motions.clear();

    if (this.renderingManager && model.mesh) {
      this.renderingManager.removeShadowCaster(model.mesh);
    }

    if (model.mmdModel) {
      this.mmdRuntime.destroyMmdModel(model.mmdModel);
      model.mmdModel = null;
    }

    // 他生存中モデル・シーン共有リソースと参照が重複しないものだけ安全に dispose する
    const inUse = this._collectInUseResources(model);

    if (model.assetContainer) {
      const container = model.assetContainer;

      // 破棄候補テクスチャを container.textures と各マテリアルから収集
      const candidateTextures = new Set();
      for (const tex of container.textures || []) {
        if (tex) candidateTextures.add(tex);
      }
      for (const mat of container.materials || []) {
        if (mat && typeof mat.getActiveTextures === "function") {
          for (const tex of mat.getActiveTextures()) {
            if (tex) candidateTextures.add(tex);
          }
        }
      }

      const candidateSkeletons = [...(container.skeletons || [])];
      if (model.mesh?.skeleton && !candidateSkeletons.includes(model.mesh.skeleton)) {
        candidateSkeletons.push(model.mesh.skeleton);
      }
      const candidateAnimGroups = [...(container.animationGroups || [])];

      try {
        container.removeAllFromScene();
      } catch (_) {
        // already removed
      }

      for (const ag of candidateAnimGroups) {
        if (ag && !inUse.animationGroups.has(ag)) {
          try {
            ag.dispose();
          } catch (_) {
            // ignore
          }
        }
      }

      for (const mesh of [...(container.meshes || [])]) {
        try {
          mesh?.dispose(false, false);
        } catch (_) {
          // ignore
        }
      }

      for (const skel of candidateSkeletons) {
        if (skel && !inUse.skeletons.has(skel)) {
          try {
            skel.dispose();
          } catch (_) {
            // ignore
          }
        }
      }

      // 重要: material.dispose(true, true) は使わない。
      // forceDisposeEffect=true は同種マテリアルが共有する Effect を壊すため false のままにする。
      for (const mat of [...(container.materials || [])]) {
        try {
          mat?.dispose(false, false);
        } catch (_) {
          // ignore
        }
      }

      // 他モデルや環境テクスチャから未参照のテクスチャのみ GPU リソースごと解放
      for (const tex of candidateTextures) {
        if (inUse.textures.has(tex)) continue;
        if (tex._texture && inUse.internalTextures.has(tex._texture)) continue;
        try {
          tex.dispose();
        } catch (_) {
          // ignore
        }
      }

      container.meshes = [];
      container.materials = [];
      container.textures = [];
      container.skeletons = [];
      container.animationGroups = [];
      model.assetContainer = null;
    } else if (model.mesh) {
      const skel = model.mesh.skeleton;
      try {
        model.mesh.dispose(false, false);
      } catch (_) {
        // ignore
      }
      if (skel && !inUse.skeletons.has(skel)) {
        try {
          skel.dispose();
        } catch (_) {
          // ignore
        }
      }
    }

    model.mesh = null;
  }

  /** モデル配下の全マテリアルでアウトライン描画を無効化する */
  _disableModelOutlines(rootMesh) {
    const meshes = rootMesh.getChildMeshes
      ? [rootMesh, ...rootMesh.getChildMeshes(false)]
      : [rootMesh];

    for (const mesh of meshes) {
      const materials = [];
      if (mesh.material) {
        if (mesh.material.subMaterials) {
          materials.push(...mesh.material.subMaterials);
        } else {
          materials.push(mesh.material);
        }
      }
      for (const material of materials) {
        if (material && "renderOutline" in material) {
          material.renderOutline = false;
        }
      }
    }
  }

  // メッシュのボーン配列をメタデータ優先で統一取得する
  _getModelBones(mesh) {
    return mesh?.metadata?.bones || (mesh?.skeleton ? mesh.skeleton.bones : []);
  }

  // PMXメタデータ（剛体・ジョイント）を走査して自動最適化する
  _optimizeModelPhysicsMetadata(mesh) {
    if (!mesh.metadata || !mesh.metadata.rigidBodies) return;

    const rigidBodies = mesh.metadata.rigidBodies;
    const joints = mesh.metadata.joints || [];
    const bones = this._getModelBones(mesh);

    // 1. 剛体 (RigidBody) の最適化
    for (let i = 0; i < rigidBodies.length; ++i) {
      const rb = rigidBodies[i];
      const bone = bones[rb.boneIndex];
      const boneName = bone ? bone.name || "" : "";
      const rbName = rb.name || "";
      const targetName = (rbName + "_" + boneName).toLowerCase();

      // 不要物理の除外 (FollowBoneにして衝突対象から外す)
      const shouldIgnore = IGNORE_KEYWORDS.some((kw) => targetName.includes(kw));
      if (shouldIgnore) {
        rb.physicsMode = 0; // FollowBone
        if (rb.type !== undefined) rb.type = 0;
        rb.collisionMask = 0; // 他のものと衝突させない
        continue;
      }

      // 体幹・基幹ボーンの剛体は物理演算で動かさず、必ずアニメーションに追従させる (FollowBone)
      const isBodyBase = BODY_BASE_KEYWORDS.some((kw) => targetName.includes(kw));
      if (isBodyBase) {
        rb.physicsMode = 0; // FollowBone
        if (rb.type !== undefined) rb.type = 0;
        continue;
      }

      const isHair = HAIR_KEYWORDS.some((kw) => targetName.includes(kw));
      const isBreast = BREAST_KEYWORDS.some((kw) => targetName.includes(kw));
      const isSkirt = SKIRT_KEYWORDS.some((kw) => targetName.includes(kw));
      const isAccessory = ACCESSORY_KEYWORDS.some((kw) => targetName.includes(kw));

      if (isHair || isBreast || isSkirt || isAccessory) {
        if (isBreast) {
          rb.mass = Math.max(rb.mass, 1.0);
          rb.repulsion = 0.0;
          rb.friction = Math.max(rb.friction, 0.8);
          rb.collisionMask = 0;
          rb.linearDamping = Math.max(rb.linearDamping, 0.3);
          rb.angularDamping = Math.max(rb.angularDamping, 0.3);
        } else if (isHair) {
          rb.mass = Math.max(rb.mass, 0.4);
          rb.repulsion = 0.05;
          rb.friction = Math.max(rb.friction, 0.5);
          rb.linearDamping = Math.max(rb.linearDamping, 0.15);
          rb.angularDamping = Math.max(rb.angularDamping, 0.25);
        } else if (isSkirt) {
          rb.mass = Math.max(rb.mass, 0.6);
          rb.repulsion = 0.05;
          rb.friction = Math.max(rb.friction, 0.6);
          rb.linearDamping = Math.max(rb.linearDamping, 0.15);
          rb.angularDamping = Math.max(rb.angularDamping, 0.25);
        } else {
          rb.mass = Math.max(rb.mass, 0.3);
          rb.repulsion = 0.05;
          rb.friction = Math.max(rb.friction, 0.5);
          rb.linearDamping = Math.max(rb.linearDamping, 0.15);
          rb.angularDamping = Math.max(rb.angularDamping, 0.25);
        }
      }
    }

    // 2. ジョイント (Joint) の回転制限の最適化 (ねじれやポリゴンの引き伸ばし防止)
    for (let i = 0; i < joints.length; ++i) {
      const joint = joints[i];
      const rbA = rigidBodies[joint.rigidbodyIndexA];
      const rbB = rigidBodies[joint.rigidbodyIndexB];
      if (!rbA || !rbB) continue;

      const boneA = bones[rbA.boneIndex];
      const boneB = bones[rbB.boneIndex];
      const boneAName = boneA ? boneA.name || "" : "";
      const boneBName = boneB ? boneB.name || "" : "";
      const nameConcat = (
        joint.name +
        "_" +
        rbA.name +
        "_" +
        rbB.name +
        "_" +
        boneAName +
        "_" +
        boneBName
      ).toLowerCase();

      const isHairJoint = HAIR_KEYWORDS.some((kw) => nameConcat.includes(kw));
      const isBreastJoint = BREAST_KEYWORDS.some((kw) => nameConcat.includes(kw));
      const isSkirtJoint = SKIRT_KEYWORDS.some((kw) => nameConcat.includes(kw));
      const isAccessoryJoint = ACCESSORY_KEYWORDS.some((kw) => nameConcat.includes(kw));

      if (isHairJoint || isBreastJoint || isSkirtJoint || isAccessoryJoint) {
        let xLimit = (20 * Math.PI) / 180;
        let yzLimit = (8 * Math.PI) / 180;

        if (isBreastJoint) {
          xLimit = (15 * Math.PI) / 180;
          yzLimit = (10 * Math.PI) / 180;
        } else if (isSkirtJoint) {
          xLimit = (25 * Math.PI) / 180;
          yzLimit = (10 * Math.PI) / 180;
        }

        joint.rotationMin[0] = Math.max(joint.rotationMin[0], -xLimit);
        joint.rotationMax[0] = Math.min(joint.rotationMax[0], xLimit);

        joint.rotationMin[1] = Math.max(joint.rotationMin[1], -yzLimit);
        joint.rotationMax[1] = Math.min(joint.rotationMax[1], yzLimit);

        joint.rotationMin[2] = Math.max(joint.rotationMin[2], -yzLimit);
        joint.rotationMax[2] = Math.min(joint.rotationMax[2], yzLimit);
      }
    }
  }

  /**
   * createMmdModel 直後に呼び出し、rigidBodyStates (0=キネマティック/アニメ追従, 1=物理演算) の初期値を設定する。
   */
  _applyRigidBodyStatesAfterCreate(mmdModel, mesh) {
    if (!mmdModel || !mmdModel.rigidBodyStates || !mesh.metadata || !mesh.metadata.rigidBodies) return;

    const rigidBodies = mesh.metadata.rigidBodies;
    const bones = this._getModelBones(mesh);
    const states = mmdModel.rigidBodyStates;

    for (let i = 0; i < rigidBodies.length && i < states.length; ++i) {
      const rb = rigidBodies[i];
      const bone = bones[rb.boneIndex];
      const boneName = bone ? bone.name || "" : "";
      const targetName = ((rb.name || "") + "_" + boneName).toLowerCase();

      const isIgnored = IGNORE_KEYWORDS.some((kw) => targetName.includes(kw));
      const isBodyBase = BODY_BASE_KEYWORDS.some((kw) => targetName.includes(kw));
      const isBreast = BREAST_KEYWORDS.some((kw) => targetName.includes(kw));

      if (isIgnored || isBodyBase) {
        states[i] = 0;
      } else if (isBreast && !this.breastPhysicsEnabled) {
        states[i] = 0;
      } else {
        states[i] = 1;
      }
    }

    if (this.physicsDisableGlobally) {
      states.fill(0);
    }
  }

  /**
   * メッシュ直下（および子孫）の物理トランスフォームノードを走査し、
   * PMXメタデータの剛体配列とインデックスを対応付けながらコールバックする。
   */
  _iteratePhysicsNodes(mesh, callback) {
    if (!mesh || typeof mesh.getChildTransformNodes !== "function") return;
    const rigidBodies = mesh.metadata?.rigidBodies || [];
    if (rigidBodies.length === 0) return;

    const nameQueues = new Map();
    for (let i = 0; i < rigidBodies.length; ++i) {
      const key = rigidBodies[i].name || "";
      if (!nameQueues.has(key)) nameQueues.set(key, []);
      nameQueues.get(key).push(i);
    }

    const nodes = mesh.getChildTransformNodes(false);
    for (const node of nodes) {
      if (!node || !node.physicsBody) continue;
      const queue = nameQueues.get(node.name || "");
      const rbIndex = queue && queue.length > 0 ? queue.shift() : -1;
      const rb = rbIndex >= 0 ? rigidBodies[rbIndex] : null;
      callback(node, rbIndex, rb);
    }
  }

  // 胸剛体の物理を直接最適化（ON/OFFおよび強度反映）
  _optimizeBreastPhysicsDirectly(mmdModel, mesh) {
    if (!mmdModel || !mesh) return;

    const bones = this._getModelBones(mesh);
    const states = mmdModel.rigidBodyStates;

    // 全体の物理演算が無効のときは胸物理を有効化しない
    const enabled =
      !this.physicsDisableGlobally && this.breastPhysicsEnabled && this.breastPhysicsInertia > 0.0;
    const inertia = this.breastPhysicsInertia;

    // 慣性力倍率 1.0 で従来相当の減衰。高倍率でも効き続けるよう漸近曲線にする
    const linearDamping = enabled ? Math.max(0.02, 1.0 / (1.0 + 2.3 * inertia)) : 1.0;
    const angularDamping = enabled ? Math.max(0.015, 1.0 / (1.0 + 3.0 * inertia)) : 1.0;
    const gravityFactor = enabled ? Math.min(2.5, 0.7 + 0.3 * inertia) : 0.0;

    this._iteratePhysicsNodes(mesh, (node, rbIndex, rb) => {
      if (rbIndex < 0 || !rb) return;
      const bone = bones[rb.boneIndex];
      const boneName = bone ? bone.name || "" : "";
      const targetName = ((node.name || "") + "_" + (rb.name || "") + "_" + boneName).toLowerCase();
      const isBreast = BREAST_KEYWORDS.some((kw) => targetName.includes(kw));
      if (!isBreast) return;

      const body = node.physicsBody;
      if (!body) return;

      if (!enabled) {
        if (states && rbIndex < states.length) states[rbIndex] = 0;
        if (typeof body.setGravityFactor === "function") {
          body.setGravityFactor(0.0);
        }
      } else {
        if (states && rbIndex < states.length) states[rbIndex] = 1;
        if (typeof body.setLinearDamping === "function") {
          body.setLinearDamping(linearDamping);
        }
        if (typeof body.setAngularDamping === "function") {
          body.setAngularDamping(angularDamping);
        }
        if (typeof body.setGravityFactor === "function") {
          body.setGravityFactor(gravityFactor);
        }
      }
    });
  }

  // 体幹剛体の物理を直接最適化（物理演算による上書きを完全に防ぐ）
  _optimizeBodyBasePhysicsDirectly(mmdModel, mesh) {
    if (!mmdModel || !mesh) return;

    const bones = this._getModelBones(mesh);
    const states = mmdModel.rigidBodyStates;

    this._iteratePhysicsNodes(mesh, (node, rbIndex, rb) => {
      if (rbIndex < 0 || !rb) return;
      const bone = bones[rb.boneIndex];
      const boneName = bone ? bone.name || "" : "";
      const targetName = ((node.name || "") + "_" + (rb.name || "") + "_" + boneName).toLowerCase();
      const isBodyBase = BODY_BASE_KEYWORDS.some((kw) => targetName.includes(kw));
      if (!isBodyBase) return;

      if (states && rbIndex < states.length) states[rbIndex] = 0;

      const body = node.physicsBody;
      if (body && typeof body.setGravityFactor === "function") {
        body.setGravityFactor(0.0);
      }
    });
  }

  /**
   * 物理ワールドを 60Hz 固定ステップにする。
   * setSubTimeStep により描画 FPS（制限含む）に依存せず実時間で進める。
   */
  _applyPhysicsTimestep() {
    if (!this.scene || typeof this.scene.getPhysicsEngine !== "function") return;
    const physicsEngine = this.scene.getPhysicsEngine();
    if (!physicsEngine) return;

    if (this.physicsDisableGlobally) {
      physicsEngine.setTimeStep(0);
      physicsEngine.setSubTimeStep(0);
      return;
    }

    physicsEngine.setTimeStep(1 / 60);
    physicsEngine.setSubTimeStep(1000 / 60);
  }

  updateBreastPhysicsSettings(enabled, inertia) {
    this.breastPhysicsEnabled = enabled;
    this.breastPhysicsInertia = inertia;

    // 全体の物理演算が無効のときは設定値のみ保持し、剛体を再有効化しない
    if (this.physicsDisableGlobally) return;

    for (const model of this.deployedModels.values()) {
      if (!model.mmdModel) continue;
      this._applyRigidBodyStatesAfterCreate(model.mmdModel, model.mesh);
      this._optimizeBreastPhysicsDirectly(model.mmdModel, model.mesh);
      this._optimizeBodyBasePhysicsDirectly(model.mmdModel, model.mesh);
      // 減衰値が大きく変わった際の速度残留による破綻を防ぐため、剛体の位置・速度を再初期化する
      this.mmdRuntime.initializeMmdModelPhysics(model.mmdModel);
    }
  }

  setPhysicsDisableGlobally(disabled) {
    this.physicsDisableGlobally = disabled;

    for (const model of this.deployedModels.values()) {
      if (!model.mmdModel) continue;
      if (disabled) {
        model.mmdModel.rigidBodyStates.fill(0);
      } else {
        this._applyRigidBodyStatesAfterCreate(model.mmdModel, model.mesh);
        this._optimizeBreastPhysicsDirectly(model.mmdModel, model.mesh);
        this._optimizeBodyBasePhysicsDirectly(model.mmdModel, model.mesh);
      }
    }

    this._applyPhysicsTimestep();
  }

  getMorphTargets(modelId) {
    const model = this.deployedModels.get(modelId);
    if (!model || !model.mmdModel || !model.mmdModel.morph) return [];

    const targets = [];
    const morphs = model.mmdModel.morph.morphs;
    for (let i = 0; i < morphs.length; i++) {
      const morph = morphs[i];
      const weight = model.mmdModel.morph.getMorphWeightFromIndex(i);
      targets.push({ name: morph.name, value: weight, index: i });
    }
    return targets;
  }

  setMorphValue(modelId, morphName, value) {
    const model = this.deployedModels.get(modelId);
    if (!model || !model.mmdModel || !model.mmdModel.morph) return;

    model.mmdModel.morph.setMorphWeight(morphName, value);
    if (!model.userMorphOverrides) {
      model.userMorphOverrides = new Map();
    }
    model.userMorphOverrides.set(morphName, value);
  }

  /**
   * モーション由来のモーフを全クリアし、ユーザー手動設定値のみ再適用する
   */
  _restoreUserMorphOverrides(model) {
    const morph = model?.mmdModel?.morph;
    if (!morph) return;

    morph.resetMorphWeights();

    const overrides = model.userMorphOverrides;
    if (overrides && overrides.size > 0) {
      for (const [morphName, weight] of overrides.entries()) {
        morph.setMorphWeight(morphName, weight);
      }
    }

    // ウェイト変更をメッシュへ即反映（次フレーム待ちを避ける）
    if (typeof morph.update === "function") {
      morph.update();
    }
  }

  // ボーンログ（UIチェックボックス有効時、スペースキー押下で主要ボーンの最小サマリーを出力）
  dumpCurrentPoseAndMotion() {
    if (!this.boneLogEnabled || !this.mmdRuntime) return;
    const runtimeTime = this.mmdRuntime.currentTime;
    const isPlaying = this.mmdRuntime.isAnimationPlaying;
    const frameIndex = runtimeTime * 30;

    console.group(
      `[MMD Bone Log] Time=${runtimeTime.toFixed(3)}s, Frame=${frameIndex.toFixed(1)}, Playing=${isPlaying}`
    );
    const targetBoneNames = ["すべての親", "センター", "グルーブ", "腰", "左足ＩＫ", "右足ＩＫ"];
    for (const [id, model] of this.deployedModels.entries()) {
      const bonesSource = model.mmdModel?.runtimeBones || [];
      const summary = {};
      for (const boneName of targetBoneNames) {
        const bone = bonesSource.find((b) => b.name === boneName);
        if (!bone) continue;
        const pos = new Vector3();
        if (typeof bone.getAnimationPositionOffsetToRef === "function") {
          bone.getAnimationPositionOffsetToRef(pos);
        } else if (bone.linkedBone?.position) {
          pos.copyFrom(bone.linkedBone.position);
        }
        summary[boneName] = `${pos.x.toFixed(3)}, ${pos.y.toFixed(3)}, ${pos.z.toFixed(3)}`;
      }
      console.log(`Model ${model.name} (${id}):`, summary);
    }
    console.groupEnd();
  }

  dispose() {
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", this._handleKeyDown);
    }

    if (this._boneLogTimerId !== null) {
      clearTimeout(this._boneLogTimerId);
      this._boneLogTimerId = null;
    }

    if (this._beforeRenderObserver && this.scene) {
      this.scene.onBeforeRenderObservable.remove(this._beforeRenderObserver);
    }
    this._beforeRenderObserver = null;

    this.clear();

    if (this.mmdCamera) {
      this.mmdCamera.dispose();
      this.mmdCamera = null;
    }

    if (this.mmdRuntime) {
      if (this.scene) {
        this.mmdRuntime.unregister(this.scene);
        this.mmdRuntime.dispose(this.scene);
      }
      this.mmdRuntime = null;
    }

    revokeDummyBlobUrl();

    this.mmdPhysics = null;
    this.renderingManager = null;
    this.camera = null;
    this.scene = null;
  }
}
