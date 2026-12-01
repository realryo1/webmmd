import { WebXRState } from "@babylonjs/core/XR/webXRTypes";
import { WebXRFeatureName } from "@babylonjs/core/XR/webXRFeaturesManager";
import "@babylonjs/core/XR/features/WebXRControllerPointerSelection";
import "@babylonjs/core/XR/features/WebXRNearInteraction";
import "@babylonjs/core/XR/features/WebXRHandTracking";
import "@babylonjs/core/XR/features/WebXRBackgroundRemover";
import "@babylonjs/core/Helpers/sceneHelpers";
import { Vector3, Quaternion } from "@babylonjs/core/Maths/math.vector";
import { Color4 } from "@babylonjs/core/Maths/math.color";

export class XrManager {
  scene = null;
  ground = null;
  xrHelper = null;

  babylonEngine = null;
  _savedClearColor = null;
  _savedGroundEnabled = true;
  _savedShadowGroundEnabled = true;
  _savedCameraState = null;
  _isPassthroughActive = false;
  _desktopRestorePending = false;
  _restoreTimerId = null;

  _vrButtonElement = null;
  _onVrButtonClick = null;
  _beforeRenderObserver = null;

  // 自前移動制御用の状態 (加速なし、フレームレート非依存の一定速度)
  leftStickValues = { x: 0, y: 0 };
  rightStickX = 0;
  isMovingUp = false;
  isMovingDown = false;
  moveSpeed = 1.8; // m/sec (旧 0.03 m/frame @ 60fps 相当)
  verticalSpeed = 0.9; // m/sec (旧 0.015 m/frame @ 60fps 相当)
  rotationSpeed = 1.8; // rad/sec (旧 0.03 rad/frame @ 60fps 相当)

  // 毎フレームの GC 削減用ワークオブジェクト
  _tmpForward = new Vector3();
  _tmpRight = new Vector3();
  _tmpMoveDir = new Vector3();
  _tmpRotation = new Quaternion();

  constructor(scene, ground) {
    this.scene = scene;
    this.ground = ground;
  }

  async initialize(vrButtonElement) {
    try {
      // disableDefaultUI: true を指定してデフォルトUIの自動生成を防止
      // disableTeleportation: true を指定してデフォルトのテレポート＆スナップ回転を無効化
      // inputOptions.doNotLoadControllerMeshes: true で外部 CDN からのコントローラーメッシュ取得を遮断（PWA オフライン要件）
      this.xrHelper = await this.scene.createDefaultXRExperienceAsync({
        floorMeshes: [this.ground],
        uiOptions: {
          disableDefaultUI: true
        },
        inputOptions: {
          doNotLoadControllerMeshes: true
        },
        disableTeleportation: true,
        optionalFeatures: ["xr-legacy-passthrough", "background-removal"]
      });

      // 独自ボタン (overlay-vr-button) を利用可能にする
      if (vrButtonElement) {
        this._vrButtonElement = vrButtonElement;
        vrButtonElement.disabled = false;
        vrButtonElement.title = "VRモードを開始";

        this._onVrButtonClick = async () => {
          if (!this.xrHelper) return;
          const state = this.xrHelper.baseExperience.state;
          if (state === WebXRState.IN_XR) {
            await this.xrHelper.baseExperience.exitXRAsync();
          } else {
            // パススルーのチェック状態に合わせてAR/VRの起動セッションモードを切り替える
            const passthrough = localStorage.getItem("vr-passthrough-enabled") === "true";
            const sessionMode = passthrough ? "immersive-ar" : "immersive-vr";
            await this.xrHelper.baseExperience.enterXRAsync(sessionMode, "local-floor");
          }
        };
        vrButtonElement.addEventListener("click", this._onVrButtonClick);
      }

      // ボタン有無に関わらず状態監視（スマホのブラウザ終了ボタン含む）
      this.xrHelper.baseExperience.onStateChangedObservable.add((state) => {
        if (state === WebXRState.IN_XR) {
          // 保留中のデスクトップ復元タイマーがあればキャンセル
          if (this._restoreTimerId !== null) {
            clearTimeout(this._restoreTimerId);
            this._restoreTimerId = null;
          }

          if (vrButtonElement) {
            vrButtonElement.title = "VRモードを終了";
            vrButtonElement.classList.add("overlay-button--active");
          }

          // 終了時に戻すため、デスクトップ側のカメラ・背景・床状態を保存
          this._saveDesktopState();
          this._desktopRestorePending = true;

          this.babylonEngine?.renderingManager?.setXrMode(true);

          // worldScalingFactor を 12.5 に設定し、ジャイロトラッキングやIPDも含めて等身大化
          if (this.xrHelper.baseExperience.sessionManager) {
            this.xrHelper.baseExperience.sessionManager.worldScalingFactor = 12.5;
          }

          // パススルー設定の自動適用（重複処理を避け setPassthroughEnabled に一本化）
          const passthrough = localStorage.getItem("vr-passthrough-enabled") === "true";
          this.setPassthroughEnabled(passthrough);
        } else if (state === WebXRState.NOT_IN_XR) {
          if (vrButtonElement) {
            vrButtonElement.title = "VRモードを開始";
            vrButtonElement.classList.remove("overlay-button--active");
          }

          // worldScalingFactor を 1.0倍に戻す
          if (this.xrHelper.baseExperience.sessionManager) {
            this.xrHelper.baseExperience.sessionManager.worldScalingFactor = 1.0;
          }

          this.babylonEngine?.renderingManager?.setXrMode(false);

          // Babylon の session end 後処理より後ろで復元する
          this._scheduleDesktopRestore();
        }
      });

      // スマホの左上バツ等、ブラウザ主導の session.end でも確実に復元
      this.xrHelper.baseExperience.sessionManager.onXRSessionEnded.add(() => {
        this._scheduleDesktopRestore();
      });

      // コントローラーが追加されたときのバインディング (L/Rスティックの割り当てを固定)
      this.xrHelper.input.onControllerAddedObservable.add((controller) => {
        controller.onMotionControllerInitObservable.add((motionController) => {
          this.setupControllerInput(motionController);
        });
      });

      // 毎フレームの移動・回転・上下更新処理 (自前処理で一定速度・平面移動を実現)
      this._beforeRenderObserver = this.scene.onBeforeRenderObservable.add(() => {
        this.updateXrMovement();
      });

      console.log("WebXR initialized successfully");
    } catch (e) {
      console.warn("WebXR is not supported on this device/browser", e);
      if (vrButtonElement) {
        vrButtonElement.disabled = true;
        vrButtonElement.title = "WebXR はこのブラウザ/デバイスではサポートされていません";
      }
    }
  }

  _saveDesktopState() {
    if (this.babylonEngine?.camera) {
      const cam = this.babylonEngine.camera;
      this._savedCameraState = {
        alpha: cam.alpha,
        beta: cam.beta,
        radius: cam.radius,
        target: cam.target.clone()
      };
    }

    if (!this._savedClearColor && this.scene) {
      this._savedClearColor = this.scene.clearColor.clone();
    }

    if (!this._isPassthroughActive) {
      if (this.ground) {
        this._savedGroundEnabled = this.ground.isEnabled();
      }
      if (this.babylonEngine?.shadowGround) {
        this._savedShadowGroundEnabled = this.babylonEngine.shadowGround.isEnabled();
      }
    }
  }

  _scheduleDesktopRestore() {
    if (!this._desktopRestorePending && !this._savedCameraState && !this._savedClearColor) {
      return;
    }
    if (this._restoreTimerId !== null) {
      return;
    }

    // session end ハンドラ内では Babylon が直後に後処理を行うため1回だけ遅延復元する
    this._restoreTimerId = setTimeout(() => {
      this._restoreTimerId = null;
      this._restoreDesktopState();
    }, 50);
  }

  _restoreDesktopState() {
    if (!this.scene) return;

    // 不透明背景へ強制復元（パススルー時の透明 clearColor 残りを防ぐ）
    if (this._savedClearColor) {
      const c = this._savedClearColor;
      this.scene.clearColor = new Color4(c.r, c.g, c.b, 1.0);
      this._savedClearColor = null;
    } else if (this.babylonEngine) {
      const bgColor = this.babylonEngine.getBackgroundColor?.() || "#0b1118";
      this.babylonEngine.setBackgroundColor(bgColor);
    } else {
      this.scene.clearColor = new Color4(0.04, 0.07, 0.09, 1.0);
    }

    if (this.ground) {
      this.ground.setEnabled(this._savedGroundEnabled);
    }
    if (this.babylonEngine?.shadowGround) {
      this.babylonEngine.shadowGround.setEnabled(this._savedShadowGroundEnabled);
    }
    this._isPassthroughActive = false;

    // Babylon が XR カメラ位置で ArcRotateCamera を上書きするため、保存値で戻す
    if (this.babylonEngine?.camera && this._savedCameraState) {
      const cam = this.babylonEngine.camera;
      const s = this._savedCameraState;
      cam.alpha = s.alpha;
      cam.beta = s.beta;
      cam.radius = s.radius;
      cam.setTarget(s.target.clone());
      this._savedCameraState = null;
    }

    this.leftStickValues.x = 0;
    this.leftStickValues.y = 0;
    this.rightStickX = 0;
    this.isMovingUp = false;
    this.isMovingDown = false;

    if (this.babylonEngine) {
      this.babylonEngine.restoreAfterXr();
    }

    this._desktopRestorePending = false;
  }

  setupControllerInput(motionController) {
    const isLeftHand = motionController.handedness === "left";
    const isRightHand = motionController.handedness === "right";

    // 左コントローラー: 移動 (Lスティック) + 上下 (X/Yボタン)
    if (isLeftHand) {
      const thumbstick = motionController.getComponentOfType("thumbstick");
      if (thumbstick) {
        thumbstick.onAxisValueChangedObservable.add((axes) => {
          this.leftStickValues.x = axes.x;
          this.leftStickValues.y = axes.y;
        });
      }

      const xButton = motionController.getComponent("x-button");
      const yButton = motionController.getComponent("y-button");
      if (xButton) {
        xButton.onButtonStateChangedObservable.add((state) => {
          this.isMovingDown = state.pressed;
        });
      }
      if (yButton) {
        yButton.onButtonStateChangedObservable.add((state) => {
          this.isMovingUp = state.pressed;
        });
      }
    }

    // 右コントローラー: 回転 (Rスティック)
    if (isRightHand) {
      const thumbstick = motionController.getComponentOfType("thumbstick");
      if (thumbstick) {
        thumbstick.onAxisValueChangedObservable.add((axes) => {
          this.rightStickX = axes.x;
        });
      }
    }
  }

  updateXrMovement() {
    if (!this.xrHelper || this.xrHelper.baseExperience.state !== WebXRState.IN_XR) {
      return;
    }

    const camera = this.xrHelper.baseExperience.camera;
    const scaling = this.xrHelper.baseExperience.sessionManager?.worldScalingFactor || 1.0;
    const rawDeltaMs = this.scene?.getEngine()?.getDeltaTime() ?? 16.666;
    const dt = Math.min(Math.max(rawDeltaMs / 1000, 0), 0.1);

    // 1. 前後左右の平面移動 (左スティック)
    if (Math.abs(this.leftStickValues.x) > 0.1 || Math.abs(this.leftStickValues.y) > 0.1) {
      // カメラの向きベクトルを ToRef で取得し、Y 成分を落として水平移動
      camera.getDirectionToRef(Vector3.ForwardReadOnly, this._tmpForward);
      this._tmpForward.y = 0;

      // 真上/真下を向いているときはゼロベクトル正規化（NaN）を回避
      if (this._tmpForward.lengthSquared() >= 1e-6) {
        this._tmpForward.normalize();

        // 左手座標系における右方向ベクトル
        Vector3.CrossToRef(Vector3.UpReadOnly, this._tmpForward, this._tmpRight);
        if (this._tmpRight.lengthSquared() >= 1e-6) {
          this._tmpRight.normalize();
        }

        // 移動ベクトルの算出 (yはプラス、xはマイナスで加算)
        this._tmpMoveDir.copyFrom(this._tmpForward).scaleInPlace(this.leftStickValues.y);
        this._tmpRight.scaleInPlace(-this.leftStickValues.x);
        this._tmpMoveDir.addInPlace(this._tmpRight);

        // worldScalingFactor と dt に合わせてフレームレート非依存で一定速度移動
        const speed = this.moveSpeed * scaling * dt;
        this._tmpMoveDir.scaleInPlace(speed);
        camera.position.addInPlace(this._tmpMoveDir);
      }
    }

    // 2. 右スティックによる滑らかな回転 (スムース回転)
    if (Math.abs(this.rightStickX) > 0.1) {
      const container = this.xrHelper.baseExperience.container;
      if (container) {
        if (!container.rotationQuaternion) {
          container.rotationQuaternion = Quaternion.Identity();
        }
        Quaternion.RotationAxisToRef(
          Vector3.UpReadOnly,
          -this.rightStickX * this.rotationSpeed * dt,
          this._tmpRotation
        );
        container.rotationQuaternion.multiplyInPlace(this._tmpRotation);
      }
    }

    // 3. 上下移動 (X/Yボタン)
    const vSpeed = this.verticalSpeed * scaling * dt;
    if (this.isMovingUp) {
      camera.position.y += vSpeed;
    }
    if (this.isMovingDown) {
      camera.position.y -= vSpeed;
    }
  }

  setPassthroughEnabled(enabled) {
    if (!this.xrHelper) return;
    const baseExp = this.xrHelper.baseExperience;
    const fm = baseExp.featuresManager;
    const isInXr = baseExp.state === WebXRState.IN_XR;

    // WebXRのパススルー機能（ARカメラ背景）を有効/無効化
    try {
      if (enabled) {
        // 既に immersive-vr セッションで起動中の場合、動的パススルー切替は不可のため背景透明化・床非表示を抑止
        const currentSessionMode = baseExp.sessionManager?.sessionMode;
        if (isInXr && currentSessionMode && currentSessionMode !== "immersive-ar") {
          console.warn(
            `Cannot enable passthrough dynamically during '${currentSessionMode}' session. Re-enter XR with passthrough enabled.`
          );
          return;
        }
        fm.enableFeature(WebXRFeatureName.XR_LEGACY_PASSTHROUGH, "latest");
      } else {
        fm.disableFeature(WebXRFeatureName.XR_LEGACY_PASSTHROUGH);
      }

      // XR 実行中の場合、背景と床（ground / shadowGround）の状態も連動させる
      if (isInXr) {
        if (enabled) {
          if (!this._isPassthroughActive) {
            if (!this._savedClearColor && this.scene) {
              this._savedClearColor = this.scene.clearColor.clone();
            }
            if (this.ground) {
              this._savedGroundEnabled = this.ground.isEnabled();
            }
            if (this.babylonEngine?.shadowGround) {
              this._savedShadowGroundEnabled = this.babylonEngine.shadowGround.isEnabled();
            }
          }
          if (this.scene) {
            this.scene.clearColor = new Color4(0, 0, 0, 0);
          }
          if (this.ground) {
            this.ground.setEnabled(false);
          }
          if (this.babylonEngine?.shadowGround) {
            this.babylonEngine.shadowGround.setEnabled(false);
          }
          this._isPassthroughActive = true;
        } else {
          if (this._savedClearColor && this.scene) {
            const c = this._savedClearColor;
            this.scene.clearColor = new Color4(c.r, c.g, c.b, 1.0);
            this._savedClearColor = null;
          } else if (this.babylonEngine) {
            const bgColor = this.babylonEngine.getBackgroundColor?.() || "#0b1118";
            this.babylonEngine.setBackgroundColor(bgColor);
          }
          if (this.ground) {
            this.ground.setEnabled(this._savedGroundEnabled);
          }
          if (this.babylonEngine?.shadowGround) {
            this.babylonEngine.shadowGround.setEnabled(this._savedShadowGroundEnabled);
          }
          this._isPassthroughActive = false;
        }
      }
    } catch (e) {
      console.warn("Failed to toggle Passthrough feature", e);
    }
  }

  dispose() {
    if (this._restoreTimerId !== null) {
      clearTimeout(this._restoreTimerId);
      this._restoreTimerId = null;
    }

    if (this._vrButtonElement && this._onVrButtonClick) {
      this._vrButtonElement.removeEventListener("click", this._onVrButtonClick);
    }
    this._vrButtonElement = null;
    this._onVrButtonClick = null;

    if (this._beforeRenderObserver && this.scene) {
      this.scene.onBeforeRenderObservable.remove(this._beforeRenderObserver);
    }
    this._beforeRenderObserver = null;

    if (this.xrHelper) {
      this.xrHelper.dispose();
      this.xrHelper = null;
    }

    this.scene = null;
    this.ground = null;
    this.babylonEngine = null;
  }
}
