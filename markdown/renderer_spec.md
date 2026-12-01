# レンダラ周りの仕様

Babylon.js 描画基盤、MMD 表示、WebXR、グラフィックス設定の仕様まとめ。
実装の正は `src/engine/` および関連ソース。

---

## 1. 全体構成

**スタック:** `@babylonjs/core@9.18` / `@babylonjs/havok` / `@babylonjs/materials` / `babylon-mmd@1.3` / Vite + PWA

### 起動フロー

```
index.html (#renderCanvas)
  └─ src/main.js
       ├─ BabylonEngine.initialize(canvas)
       │    ├─ SdefInjector.OverrideEngineCreateEffect(engine)
       │    ├─ Havok / ArcRotateCamera / Ground
       │    └─ RenderingManager.initialize()
       ├─ MmdManager(scene, camera, physics, renderingManager)
       ├─ XrManager → setXrMode(true/false)
       └─ UIManager → graphics パネル + localStorage
```

| クラス | 役割 |
|---|---|
| `BabylonEngine` | Engine / Scene / Camera / Ground / Havok。ライト・影は RenderingManager へ委譲 |
| `RenderingManager` | ambient / 3点照明 / 影 / DRP / SSAO / IBL / 品質プリセット / XR モード |
| `MmdManager` | babylon-mmd 1.3 ローダ・アニメ・物理・Standard/PBR 切替 |
| `MmdPbrMaterialBuilder` | PBR 構築（sphere/toon 無効、キーワード質感オプション） |
| `XrManager` | WebXR + RenderingManager.setXrMode |
| `UIManager` | settings-graphics パネル連携 |

---

## 2. RenderingManager

### 2.1 照明

| ライト | 内容 |
|---|---|
| ambientColor | Standard: `(0.5, 0.5, 0.5)` / PBR: `(0.1, 0.1, 0.12)`（モード切替時に自動調整） |
| HemisphericLight | Standard: specular `(0,0,0)` / PBR: specular `(0.15, 0.15, 0.15)` |
| key (`dirLight`) | 主光源・影キャスタ。方位角 / 高度で方向・位置を制御 |
| fill | 影なし。**Standard では無効**（ライト数削減による軽量化。光量は hemi に統合） |
| rim | Standard デスクトップ: ON / Standard モバイル・XR: OFF |
| Standard ライト強度 | hemi `0.41` / key `0.52` / fill `0`（無効） / rim `0.14`（ambient 0.5 との重ねで肌白飛びを抑える） |
| キーライトギズモ | `KeyLightGizmo`（Unity 風）。シーン中央 `(0,10,0)` に向きだけ表示。`setKeyLightGizmoVisible` で切替 |

### 2.2 影

| 品質 | 方式 |
|---|---|
| low〜medium | `ShadowGenerator` + PCF |
| high〜ultra | `CascadedShadowGenerator`（`numCascades=2`, `autoCalcDepthBounds=true`） |

- bias / normalBias は MMD スケール向けに調整
- PCF フィルタ品質: Standard デスクトップ `MEDIUM` / Standard モバイル `LOW` / PBR `HIGH`
- Standard モバイル: 影マップ 512 + `refreshRate=2`（隔フレーム更新。144Hz で半レート落ちしにくくする）
- `alpha <= 0.01`（完全透明）のマテリアルのみキャスタ除外
- `receiveShadows` をモデル配下で有効化（モデルは cast + receive = 自己影あり）
- `settings.shadowEnabled`（既定 `true`）: 全体の影 ON/OFF。`setShadowEnabled` で即時反映。Standard / PBR 共通。品質プリセットでは上書きしない
- `settings.shadowDarkness`（0〜1、値が大きいほど影が濃い）: Standard 既定 `0.35` / PBR 既定 `0.75`
- `setShadowDarkness(v)` で即時反映。Babylon の `ShadowGenerator.setDarkness()` は `0=真っ黒 / 1=影なし` の仕様のため、`1 - darkness` に反転して渡す。モード切替時はモード既定へ戻す
- **PBR 影コントラスト連動**: 濃さ上昇に応じ hemi / fill / rim / ambient / 実効 IBL を減衰（キー影だけでなく影内の埋め光も暗くする）。倍率は `fill=1-d*0.85` / `hemi=1-d*0.70` / `rim=1-d*0.35` / `ambient=1-d*0.50` / `IBL=1-d*0.55`。`settings.iblIntensity` 自体は保持。Standard では連動なし
- UI: グラフィックスパネル「影」トグル + 「影の濃さ」スライダー（`webmmd-graphics-settings` に永続化）
- モデル別「影を落とす」UI は廃止。モデルはロード時にキャスタ登録（全体 OFF 時は投影しない）
- キーライトは `autoUpdateExtends=false` + キャスタ適合 `shadowFrustumSize`（MMD の巨大 AABB 対策）
- `forceBackFacesOnly` / 低めの bias・normalBias でセルフシャドウを確保
- PBR の IBL: スライダー値 × 影濃さ連動倍率を適用（下限 1.0 強制は廃止）。マテリアル側 `environmentIntensity≈0.42`（肌・顔材はさらに ×0.75）

### 2.3 ポストFX

`DefaultRenderingPipeline`:

| 効果 | Standard | PBR 既定 |
|---|---|---|
| Bloom | 無効（適用しない） | OFF（ultra で ON） |
| FXAA | 有効（ユーザー切替可）。**モバイル Standard では強制 OFF**（全画面パス回避） | ON |
| MSAA | 無効（samples=1） | プリセット依存 |
| DoF | 無効 | OFF（手動トグル） |
| シャープネス | 無効 | OFF（high / ultra で ON） |

`SSAO2RenderingPipeline`: デスクトップ + medium以上 + **PBR のみ**。medium 以上で既定 ON。未使用時は dispose。

**カメラ切替への追従（`setActiveCamera`）:**

- 通常カメラ（`ArcRotateCamera`）と `MmdCamera` の切替時に `renderingManager.setActiveCamera(camera)` を呼び出し、`DefaultRenderingPipeline` および `SSAO2RenderingPipeline` の対象カメラを現在のアクティブカメラへ追従させる。

**トーンマップ / 露出の適用方法（`_syncImageProcessingMode`）:**

- PBR: `applyByPostProcess=true`（ポストプロセスで一括適用）
- Standard: `applyByPostProcess=false`（マテリアルシェーダー内でインライン適用）。
  オフスクリーン RT + 全画面画像処理パスを丸ごと省略でき、FXAA OFF ならポストプロセス完全ゼロで直接描画になる（240fps 級の軽量化）
- 副作用: Standard では GridMaterial / ShadowOnlyMaterial / clearColor 等の非対応部にトーンマップ・露出がかからない（モデルには適用される）

### 2.4 IBL

1. `public/env/studio.env` または `default.env` を `CubeTexture.CreateFromPrefilteredData` で読込
2. 無ければ 128px `RawCubeTexture` で方向性のある屋内照明風フォールバック生成（mipmap 有効、面順序は Babylon 規約に従い `[+X, -X, +Y, -Y, +Z, -Z]`）
3. ReflectionProbe を environmentTexture に直接は付けない
4. Vite PWA `globPatterns` に `env` を含む
5. **PBR のみ** `environmentTexture` を設定。Standard では常に `null`

### 2.5 品質プリセット

`auto` / `low` / `medium` / `high` / `ultra`

**Standard**: 解像度も含めプリセットで変更しない（`pixelRatio` は常に 1 固定、supersampling しない）。影・rim 等も `STANDARD_BASELINE`（デスクトップ: 影 1024 / rim ON、モバイル: 影 512 / rim OFF）で固定。

**PBR**: 解像度スケールとシャドウ解像度もプリセットが唯一の入口。システムパネルの個別 UI は廃止済み。モバイルは `pixelRatio` 上限 1。品質プリセット変更時もユーザーの露出（`exposure`）設定は上書きせず保持する。

| プリセット | pixelRatio | shadowMapSize | CSM | MSAA | 主な効果（PBR） |
|---|---|---|---|---|---|
| low | 1 | 512 | OFF | 0 | 影 OFF※ |
| medium | 1 | 1024 | OFF | 0 | SSAO 既定 ON |
| high | 1.5 | 2048 | ON | 2 | SSAO / シャープネス |
| ultra | 2 | 2048 | ON | 4 | Bloom / SSAO / シャープネス |

※ 影 ON/OFF はユーザー UI が優先（プリセットの `shadowEnabled` は適用しない）

- auto: 端末スコア + 実測 FPS / `screen.refreshRate` 比で切替（144Hz で 72fps＝半レートでも品質を落とせる）
- DoF は手動トグル専用（プリセットでは上書きしない）
- XR 入場時: SSAO / Bloom / DoF / シャープネス / CSM 強制 OFF（`setXrMode(true)`）。XR 退場時（`setXrMode(false)`）に退避しておいたユーザー設定を復元

### 2.6 露出

`scene.imageProcessingConfiguration.exposure`（シーン IPC + ポストプロセス）で一元管理。`MmdStandardMaterial.cameraExposure` への個別同期は廃止済み。

### 2.7 PBR 照明・質感最適化

- モード切替時（`setMaterialMode`）に以下を自動調整:
  - `scene.ambientColor`: Standard `(0.5, 0.5, 0.5)` → PBR ベース `(0.06, 0.065, 0.08)`（影濃さ連動でさらに減衰）
  - `hemiLight.specular`: Standard `(0,0,0)` → PBR `(0.12, 0.12, 0.14)`
  - `toneMappingType`: Standard `ACES (1)` → PBR `Khronos PBR Neutral (2)`（肌色・シアンの色相ズレ防止）
  - `contrast`: Standard 既定値 → PBR 切替時に `+0.06`（最低 `1.06`）。Standard 復帰時に復元
  - `shadowDarkness`: Standard `0.35` → PBR `0.65`
- PBR ライト強度（`LIGHT_LEVELS_PBR`）: hemi `0.08` / key `1.25` / fill `0.08` / rim `0.65`  
  （キー方位 `32°` / 高度 `36°` の正面斜め前上から照らし、強めの背面リム＋同梱スタジオ HDR `public/env/studio.env` で立体感を構築）
- Bloom（PBR medium 以上で既定 ON）: `threshold=1.08`, `weight=0.28`, `kernel=96`（HDR 発光・強ハイライトのみ滲ませる）
- SSAO2（PBR デスクトップ medium 以上）: `ssaoRatio=0.65`, `radius=0.85`, `totalStrength=0.65`, `samples=16`, `bilateralSoften=1.0`
- マテリアル自動質感（`MmdPbrMaterialBuilder`、PBR 既定 ON）:
  - 全材質共通で `enableSpecularAntiAliasing=true`, `twoSidedLighting=true`
  - 材質名・英語名・テクスチャ名・PMX `specular`/`shininess` から自動分類：エナメル/ブーツ/袖（`clearCoat`）、サテン/トップス（`metallic=0.22` + `iridescence` + `sheen`）、髪（`anisotropy` + `sheen`）、肌（`subSurface` + 暖色微弱散乱）、瞳（`clearCoat` + 微弱発光）、発光パーツ（`-L` 等、`emissiveIntensity=2.6`）、前髪影デカール等（`noShadowCast=true`）、顔肌（`noShadowReceive=true` により背面からのシャドウマップ貫通を防止）
- Ray-MMD マテリアルパック対応（`RayMmdMaterialApplier`、PBR 時自動適用）:
  - アセットフォルダ内からモデル名一致の `.emd`（例: `YYBmikuEX/raymmd/YYB Hatsune Miku_default_1.0ver.emd`）と兄弟フォルダ（`normal/` 含む）を自動検出
  - `NORMAL_MAP_FILE` 解決時は `normal/` フォルダ内の同名ファイルを最優先して `bumpTexture` へ適用（DirectX 系 `invertNormalMapY=true`）
  - `OCCLUSION_MAP_FILE` → `ambientTexture`、`ALPHA_MAP_FILE` → `opacityTexture`、`Obj[i].show = false` → メッシュ非表示＆キャスタ除外、`smoothness`/`metalness`/`emissive`/`CUSTOM_ENABLE` を PBRMaterial へ変換適用

---

## 3. BabylonEngine（互換ラッパ）

| メソッド | 委譲先 |
|---|---|
| `setShadowEnabled` | `renderingManager.setShadowEnabled` |
| `setShadowDarkness` | `renderingManager.setShadowDarkness` |
| `dirLight` / `hemiLight` / `shadowGenerator` | getter で RenderingManager を参照 |

その他（重力・背景・FPS制限・XR 復元・PhysicsViewer）は従来どおり。

**エンジン/シーンの軽量化設定:**

- `preserveDrawingBuffer: false` / `adaptToDeviceRatio: false`
- `powerPreference: "high-performance"`
- モバイルは `antialias: false`（MSAA オフ）
- `scene.skipPointerMovePicking = true`

---

## 4. MMD（babylon-mmd 1.3）

### 4.1 ロード

```js
RegisterPmxLoader();
RegisterMmdRuntimeModelAnimation();
RegisterMmdRuntimeCameraAnimation();

LoadAssetContainerAsync(url, scene, {
  pluginExtension: ".pmx",
  pluginOptions: { mmdmodel: { materialBuilder } }
});

createMmdModel(mesh, {
  materialProxyConstructor: MmdStandardMaterialProxy, // PBR 時は null
  trimMetadata: false,
  buildPhysics: true
});
```

### 4.2 アニメ / カメラ

- モデル: `createRuntimeAnimation` → `setRuntimeAnimation(handle|null)` → `destroyRuntimeAnimation`
- カメラ: `new MmdCamera` + `mmdRuntime.addAnimatable`（`mmdRuntime.camera` は削除済み）
- `motions` Map: `name → { animation, handle }`

### 4.3 物理

- `rigidBodyStates[i]`: `0` = kinematic（アニメ追従）, `1` = dynamic
- 再初期化: `mmdRuntime.initializeMmdModelPhysics(model)`
- 胸物理: メタデータ最適化 + `mesh.getChildTransformNodes` 上の `physicsBody` へ damping / gravityFactor
- グローバル無効: 全 `rigidBodyStates` を 0 + 物理タイムステップ 0

### 4.4 Standard / PBR 切替

- YAML 往復禁止。専用スナップショット（位置・回転・モーション名・モーフ・再生時刻）
- 旧 AssetContainer / メッシュ / マテリアルを明示 dispose 後に再ロード
- Standard: `MmdStandardMaterialBuilder` + `MmdStandardMaterialProxy`。アウトライン（トゥーンエッジ）は無効のまま
- PBR 離脱時に Bloom / DoF / Sharpen / SSAO / IBL を `_pbrFxSnapshot` へ退避し、復帰時に復元

### 4.5 PBR 既知制限

- sphere / toon 無効（v1）
- マテリアルモーフ非対応（UI に明記）
- キーワード質感プリセットはオプション（既定 OFF）

---

## 5. UI（settings-graphics）

| コントロール | 表示 | 動作 |
|---|---|---|
| 品質プリセット | 常時 | `setQualityPreset`（Standard は解像度も含め `pixelRatio = 1` / `STANDARD_BASELINE` 固定） |
| マテリアル | 常時 | `switchMaterialMode`（再ロード） |
| 露出 / FXAA | 常時 | RenderingManager |
| Bloom / DoF / シャープ / SSAO / IBL / キーワード質感 | **PBR のみ**（`.graphics-pbr-only`） | RenderingManager |
| キーライト方位・高度・強度 / 位置表示 / 影 / 影の濃さ | 常時 | `setKeyLightDirection` / `setShadowEnabled` 等 |

永続化キー: `localStorage["webmmd-graphics-settings"]`  
シーン YAML の `settings.graphics` にも往復。

---

## 6. 関連ファイル

```
src/engine/BabylonEngine.js
src/engine/RenderingManager.js
src/engine/KeyLightGizmo.js
src/engine/MmdManager.js
src/engine/materials/MmdPbrMaterialBuilder.js
src/engine/XrManager.js
src/ui/UIManager.js
src/main.js
index.html
public/env/README.txt
vite.config.js
```

---

## 7. 既知の注意点

- XR 終了時は `_restoreDesktopState` + `restoreAfterXr` + `setXrMode(false)` でデスクトップ表示とユーザー設定を復元
- IBL フォールバックは 128px mipmap 有効の方向性あるキューブマップ（面順序 `[+X, -X, +Y, -Y, +Z, -Z]`、prefiltered ではないため `studio.env` には劣る）
- 旧 API（`ImportMeshAsync` / `addAnimation` / `physicsEnabled` / `dirLight._shadowGenerator` / TextureAlphaChecker パッチ）は削除済み
