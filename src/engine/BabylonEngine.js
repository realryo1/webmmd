import { Engine } from "@babylonjs/core/Engines/engine";
import { Scene } from "@babylonjs/core/scene";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder";
import { HavokPlugin } from "@babylonjs/core/Physics/v2/Plugins/havokPlugin";
import "@babylonjs/core/Physics/v2/physicsEngineComponent";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { PhysicsViewer } from "@babylonjs/core/Debug/physicsViewer";
import { GridMaterial } from "@babylonjs/materials/grid/gridMaterial";
import { ShadowOnlyMaterial } from "@babylonjs/materials/shadowOnly/shadowOnlyMaterial";
import HavokPhysics from "@babylonjs/havok";
import havokWasmUrl from "@babylonjs/havok/lib/esm/HavokPhysics.wasm?url";
import { SdefInjector } from "babylon-mmd/esm/Loader/sdefInjector";
import { RenderingManager } from "./RenderingManager";

const DEFAULT_BACKGROUND_HEX = "#0b1118";

export class BabylonEngine {
  engine = null;
  scene = null;
  camera = null;
  renderingManager = null;
  physicsPlugin = null;

  // RenderingManager 経由の互換プロパティ
  get dirLight() {
    return this.renderingManager?.keyLight ?? null;
  }

  ground = null;
  shadowGround = null;
  gridMaterial = null;
  solidMaterial = null;
  shadowOnlyMaterial = null;
  backgroundColor = DEFAULT_BACKGROUND_HEX;
  fpsLimit = null;
  updateTime = 0;
  drawTime = 0;
  performanceMonitoringEnabled = false;

  _physicsViewer = null;
  _showPhysicsViewer = false;
  _renderCallback = null;
  _restoreRafId = null;
  _fullscreenRafId = null;
  _perfObservers = null;

  setFpsLimit(limit) {
    this.fpsLimit =
      typeof limit === "number" && !isNaN(limit) && limit > 0 ? limit : null;
    this.applyFpsLimit();
  }

  applyFpsLimit() {
    if (!this.engine) return;
    // Babylon.js v9 組み込みの maxFPS（skip-frame 方式）。XR の rAF と競合しない。
    this.engine.maxFPS = this.fpsLimit === null ? undefined : this.fpsLimit;
  }

  setPerformanceMonitoringEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.performanceMonitoringEnabled === next) return;
    this.performanceMonitoringEnabled = next;
    if (next) {
      this._attachPerformanceObservers();
    } else {
      this._detachPerformanceObservers();
      this.updateTime = 0;
      this.drawTime = 0;
    }
  }

  _attachPerformanceObservers() {
    if (!this.scene || this._perfObservers) return;
    let updateStart = 0;
    let drawStart = 0;
    const onBeforeRender = this.scene.onBeforeRenderObservable.add(() => {
      updateStart = performance.now();
    });
    const onBeforeDraw = this.scene.onBeforeDrawPhaseObservable.add(() => {
      const now = performance.now();
      this.updateTime = now - updateStart;
      drawStart = now;
    });
    const onAfterRender = this.scene.onAfterRenderObservable.add(() => {
      this.drawTime = performance.now() - drawStart;
    });
    this._perfObservers = { onBeforeRender, onBeforeDraw, onAfterRender };
  }

  _detachPerformanceObservers() {
    if (!this._perfObservers) return;
    if (this.scene) {
      this.scene.onBeforeRenderObservable.remove(this._perfObservers.onBeforeRender);
      this.scene.onBeforeDrawPhaseObservable.remove(this._perfObservers.onBeforeDraw);
      this.scene.onAfterRenderObservable.remove(this._perfObservers.onAfterRender);
    }
    this._perfObservers = null;
  }

  async initialize(canvas) {
    // モバイルは MSAA（antialias）を切る。GPU 時間が増えると 144Hz が 72Hz に半レートロックしやすい
    const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    this.engine = new Engine(canvas, !isMobile, {
      // canvas のピクセルを直接読む機能は無いため false（描画バッファ保持はコピーが発生し高FPSの妨げになる）
      preserveDrawingBuffer: false,
      stencil: true,
      powerPreference: "high-performance",
      adaptToDeviceRatio: false
    });

    // SDEF: Engine 生成直後、ShadowGenerator より前
    SdefInjector.OverrideEngineCreateEffect(this.engine);

    this.scene = new Scene(this.engine);
    const initColor = Color3.FromHexString(this.backgroundColor);
    this.scene.clearColor = new Color4(initColor.r, initColor.g, initColor.b, 1.0);
    // scene.pick は未使用のため、pointermove ごとのメッシュピッキングを止める
    // （高ポリの MMD メッシュに対する picking は CPU 負荷が大きい）
    this.scene.skipPointerMovePicking = true;

    const havokInstance = await HavokPhysics({
      locateFile: () => havokWasmUrl
    });
    this.physicsPlugin = new HavokPlugin(false, havokInstance);
    // 60Hz 固定ステップ設定は MmdManager._applyPhysicsTimestep() に一元化
    this.scene.enablePhysics(new Vector3(0, -9.8 * 12.5, 0), this.physicsPlugin);

    this.camera = new ArcRotateCamera(
      "camera",
      -Math.PI / 2,
      Math.PI / 2 - 0.1,
      30,
      new Vector3(0, 10, 0),
      this.scene
    );
    this.camera.attachControl(canvas, true);
    this.camera.wheelPrecision = 15;
    this.camera.pinchPrecision = 200;
    this.camera.lowerRadiusLimit = 1;
    this.camera.upperRadiusLimit = 200;

    // 描画中枢
    this.renderingManager = new RenderingManager(this.engine, this.scene, this.camera);
    this.renderingManager.initialize();

    this.ground = MeshBuilder.CreateGround("ground", { width: 100, height: 100 }, this.scene);
    this.ground.receiveShadows = true;

    // GridMaterial は影の受けが弱いため、影専用の半透明受け面を重ねる
    this.shadowGround = MeshBuilder.CreateGround("shadowGround", { width: 100, height: 100 }, this.scene);
    this.shadowGround.position.y = 0.02;
    this.shadowGround.receiveShadows = true;
    this.shadowGround.isPickable = false;
    this.shadowOnlyMaterial = new ShadowOnlyMaterial("shadowOnly", this.scene);
    this.shadowOnlyMaterial.activeLight = this.dirLight;
    this.shadowGround.material = this.shadowOnlyMaterial;

    this.gridMaterial = new GridMaterial("gridMaterial", this.scene);
    this.gridMaterial.majorUnitFrequency = 5;
    this.gridMaterial.gridRatio = 1.0;
    this.gridMaterial.mainColor = new Color3(0.2, 0.3, 0.4);
    this.gridMaterial.lineColor = new Color3(0.1, 0.15, 0.2);
    this.gridMaterial.opacity = 0.8;

    this.solidMaterial = new StandardMaterial("solidMaterial", this.scene);
    this.solidMaterial.diffuseColor = initColor.clone();
    this.solidMaterial.specularColor = new Color3(0, 0, 0);

    this.ground.material = this.gridMaterial;

    if (this.performanceMonitoringEnabled) {
      this._attachPerformanceObservers();
    }

    this._renderCallback = () => {
      if (this.scene) {
        this.scene.render();
      }
    };
    this.engine.runRenderLoop(this._renderCallback);

    this.applyFpsLimit();

    window.addEventListener("resize", this.handleResize);
    document.addEventListener("fullscreenchange", this.handleFullscreenChange);
    document.addEventListener("webkitfullscreenchange", this.handleFullscreenChange);
    window.addEventListener("keydown", this.handleKeyDown);
  }

  handleResize = () => {
    if (this.engine) this.engine.resize();
  };

  handleFullscreenChange = () => {
    if (this._fullscreenRafId !== null) {
      cancelAnimationFrame(this._fullscreenRafId);
    }
    this._fullscreenRafId = requestAnimationFrame(() => {
      this._fullscreenRafId = null;
      if (this.engine) this.engine.resize();
    });
  };

  handleKeyDown = (e) => {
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
    if (e.key && e.key.toLowerCase() === "p") {
      this.togglePhysicsViewer();
    }
  };

  togglePhysicsViewer() {
    if (!this.scene || !this.physicsPlugin) return;

    if (!this._physicsViewer) {
      this._physicsViewer = new PhysicsViewer(this.scene);
    }

    this._showPhysicsViewer = !this._showPhysicsViewer;

    if (this._showPhysicsViewer) {
      this.scene.meshes.forEach((mesh) => {
        if (mesh.physicsBody) this._physicsViewer.showBody(mesh.physicsBody);
      });
      this.scene.transformNodes.forEach((node) => {
        if (node.physicsBody) this._physicsViewer.showBody(node.physicsBody);
      });
      console.log("PhysicsViewer enabled");
    } else {
      this.scene.meshes.forEach((mesh) => {
        if (mesh.physicsBody) this._physicsViewer.hideBody(mesh.physicsBody);
      });
      this.scene.transformNodes.forEach((node) => {
        if (node.physicsBody) this._physicsViewer.hideBody(node.physicsBody);
      });
      this._physicsViewer.dispose();
      this._physicsViewer = null;
      console.log("PhysicsViewer disabled");
    }
  }

  setGravity(magnitude) {
    const physicsEngine = this.scene?.getPhysicsEngine?.();
    if (physicsEngine) {
      physicsEngine.setGravity(new Vector3(0, -magnitude * 12.5, 0));
    }
  }

  getBackgroundColor() {
    return this.backgroundColor;
  }

  setBackgroundColor(hexColor) {
    if (!hexColor) return;
    this.backgroundColor = hexColor;
    if (this.scene) {
      const color = Color3.FromHexString(hexColor);
      this.scene.clearColor = new Color4(color.r, color.g, color.b, 1.0);
      if (this.solidMaterial) {
        this.solidMaterial.diffuseColor = color;
      }
    }
  }

  restoreAfterXr() {
    if (!this.engine || !this.scene) return;

    const canvas = this.engine.getRenderingCanvas();
    if (this.camera) {
      this.scene.activeCamera = this.camera;
      this.renderingManager?.setActiveCamera?.(this.camera);
      if (canvas) {
        this.camera.attachControl(canvas, true);
      }
    }

    if (canvas) {
      canvas.style.width = "100%";
      canvas.style.height = "100%";
    }

    this.scene.autoClear = true;
    this.applyFpsLimit();
    this.engine.resize();

    // XR 終了後にレンダーループが外れていた場合のみ公開 API で再登録
    if (this._renderCallback && this.engine.activeRenderLoops.length === 0) {
      this.engine.runRenderLoop(this._renderCallback);
    }

    if (this._restoreRafId !== null) {
      cancelAnimationFrame(this._restoreRafId);
    }
    this._restoreRafId = requestAnimationFrame(() => {
      this._restoreRafId = null;
      if (!this.engine) return;
      this.applyFpsLimit();
      this.engine.resize();
    });
  }

  setBackgroundMode(mode) {
    if (!this.ground) return;
    if (mode === "grid") {
      this.ground.material = this.gridMaterial;
      if (this.shadowGround) this.shadowGround.setEnabled(true);
    } else {
      this.ground.material = this.solidMaterial;
      // ソリッド床は StandardMaterial 自身が影を受けるので専用面は不要
      if (this.shadowGround) this.shadowGround.setEnabled(false);
    }
  }

  setShadowEnabled(enabled) {
    this.renderingManager?.setShadowEnabled(enabled);
  }

  setShadowDarkness(v) {
    this.renderingManager?.setShadowDarkness(v);
  }

  dispose() {
    window.removeEventListener("resize", this.handleResize);
    document.removeEventListener("fullscreenchange", this.handleFullscreenChange);
    document.removeEventListener("webkitfullscreenchange", this.handleFullscreenChange);
    window.removeEventListener("keydown", this.handleKeyDown);

    if (this._restoreRafId !== null) {
      cancelAnimationFrame(this._restoreRafId);
      this._restoreRafId = null;
    }
    if (this._fullscreenRafId !== null) {
      cancelAnimationFrame(this._fullscreenRafId);
      this._fullscreenRafId = null;
    }

    this._detachPerformanceObservers();

    if (this._physicsViewer) {
      this._physicsViewer.dispose();
      this._physicsViewer = null;
    }
    this.renderingManager?.dispose();
    this.renderingManager = null;
    if (this.engine) {
      this.engine.dispose();
    }
    this.engine = null;
    this.scene = null;
    this.camera = null;
    this.ground = null;
    this.shadowGround = null;
    this.gridMaterial = null;
    this.solidMaterial = null;
    this.shadowOnlyMaterial = null;
    this.physicsPlugin = null;
    this._renderCallback = null;
  }
}
