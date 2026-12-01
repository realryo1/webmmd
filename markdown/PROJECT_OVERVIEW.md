# webmmd カスタム拡張 — プロジェクト概要

## 概要

本プロジェクトは、ブラウザ上で MMD モデル（PMX）およびモーション（VMD）を表示・再生するビューアです。
描画エンジンは **Babylon.js 9.x**、MMD ランタイムは **babylon-mmd 1.3**、物理は **Havok** を用います。
**Vite + PWA** によりオフライン動作し、CDN 依存はありません。

レンダラ（照明・影・ポストFX・IBL・品質プリセット）の詳細は [`renderer_spec.md`](./renderer_spec.md) を参照してください。

---

## ファイル構成

```
mmd/
├── .github/workflows/deploy.yml
├── index.html
├── package.json
├── vite.config.js                 # PWA: globPatterns に env 含む
├── markdown/
│   ├── PROJECT_OVERVIEW.md
│   ├── deployment_guide.md
│   └── renderer_spec.md
├── public/
│   ├── icons/
│   └── env/                       # 同梱スタジオ HDR IBL（studio.env、PWA プリキャッシュ）
└── src/
    ├── main.js                    # エントリー（TextureAlphaChecker パッチ削除済み）
    ├── style.css
    ├── engine/
    │   ├── BabylonEngine.js       # Engine / Scene / Havok / RenderingManager 配線
    │   ├── RenderingManager.js    # 照明・影・ポストFX・IBL・品質プリセット
    │   ├── KeyLightGizmo.js       # キーライト位置の Unity 風可視化
    │   ├── MmdManager.js          # babylon-mmd 1.3 ローダ/アニメ/物理
    │   ├── XrManager.js           # WebXR + setXrMode 連携
    │   └── materials/
    │       ├── MmdPbrMaterialBuilder.js
    │       └── RayMmdMaterialApplier.js # Ray-MMD (.emd/.fx) パック自動検出・適用（normal/ 優先）
    ├── ui/UIManager.js
    └── utils/
        ├── AssetWorkspaceManager.js # 複数アセットフォルダ管理・並列スキャン・FileSystemObserver 自動監視
        ├── db.js                    # IndexedDB（複数フォルダハンドル永続化・旧単一キー自動移行）
        ├── zipLoader.js             # fflate + Web Worker 高速 ZIP 目次取得・選択解凍・LRU キャッシュ
        └── zipWorker.js             # ZIP セントラルディレクトリ解析・選択解凍 Worker
```

---

## アーキテクチャ

### 起動フロー

```
index.html
  └─ src/main.js
       ├─ BabylonEngine.initialize
       │    ├─ SdefInjector.OverrideEngineCreateEffect
       │    ├─ Havok / Camera / Ground
       │    └─ RenderingManager.initialize（3点照明・影・DRP・IBL）
       ├─ MmdManager(scene, camera, physics, renderingManager)
       ├─ XrManager → enter/exit で renderingManager.setXrMode
       └─ UIManager → グラフィックス設定を localStorage 永続化
```

### babylon-mmd 1.3 要点

| 領域 | API |
|---|---|
| ローダ | `RegisterPmxLoader` + `LoadAssetContainerAsync` + `pluginOptions.mmdmodel.materialBuilder` |
| モデル | `createMmdModel(mesh, { materialProxyConstructor, trimMetadata: false, buildPhysics })` |
| アニメ | `createRuntimeAnimation` / `setRuntimeAnimation` / `destroyRuntimeAnimation` |
| カメラ | `MmdCamera` + `mmdRuntime.addAnimatable` |
| 物理 | `rigidBodyStates`（0=kinematic / 1=dynamic）+ `initializeMmdModelPhysics` |
| URL | `FileToolsOptions.PreprocessUrl` |

### グラフィックス強化（RenderingManager）

- **マテリアル責務分離**:
  - **Standard**（既定）: MMD トゥーン（`MmdStandardMaterialBuilder`、アウトライン無効）。品質プリセットでは**解像度も含め固定**（`pixelRatio = 1` 固定、影・rim は `STANDARD_BASELINE` 固定）。Bloom / DoF / Sharpen / SSAO / IBL / MSAA は適用しない
  - **PBR**: 品質プリセットが解像度・影・MSAA・Bloom 等を制御（露出設定は維持）。IBL / SSAO / シネマティック FX あり。専用 UI は PBR 時のみ表示
- **品質プリセット**: auto / low / medium / high / ultra（端末スコア + 実測 FPS）。PBR 時は解像度・シャドウ解像度もプリセットに一本化（個別 UI 廃止）
- **影**: 低〜中は ShadowGenerator+PCF、高以上は CascadedShadowGenerator（`numCascades=2`, `autoCalcDepthBounds=true`）。**影 ON/OFF** は Standard / PBR 共通トグル（品質プリセットでは上書きしない）。濃さは UI 調整可（Standard 0.35 / PBR 0.65 既定、`ShadowGenerator.setDarkness(1 - darkness)` で反転適用）。**PBR では濃さに応じ hemi/fill/rim/ambient/IBL を緩やかに連動減衰**。モデルはロード時にキャスタ登録（`alpha <= 0.01` および前髪影デカール等の `noShadowCast` 材質は除外）。フラスタム絞り込み + forceBackFacesOnly
- **ポストFX**: DefaultRenderingPipeline。FXAA は両モード。Bloom / MSAA / DoF / シャープネスは **PBR のみ**。PBR では **Khronos PBR Neutral** トーンマッピング（`toneMappingType=2`）と HDR 領域のみ拾うソフト Bloom（`threshold=1.08`, `weight=0.28`, `kernel=96`、medium 以上で既定 ON）を採用。`MmdCamera` 切替時は `setActiveCamera` によりパイプラインおよび SSAO2 をアクティブカメラへ追従
- **SSAO2**: デスクトップ・medium以上 + PBR で有効。MMD スケール向け調整（`radius=0.85`, `totalStrength=0.65`, `samples=16`, `ssaoRatio=0.65`）で medium 以上既定 ON
- **IBL**: 暗室スタジオ＋ソフトボックス／縦ストリップ／リムライト構成の Prefiltered HDR 環境マップ **`public/env/studio.env`** をローカル同梱（PWA プリキャッシュ・CDN 不使用）。`CreateFromPrefilteredData` で読込、既定強度 0.78（**PBR のみ**適用）。万一欠損時は 128px キューブをフォールバック生成
- **マテリアル切替**: 専用スナップショットで再ロード（YAML往復なし）。PBR FX 設定はモード離脱時にスナップショット退避
- **PBR 照明・質感最適化**:
  - キーライト初期方位をモデル正面斜め前上（方位 32° / 高度 36°）へ最適化し、強めの背面リムライトと暗室スタジオ HDR IBL を組み合わせた立体照明を構築
  - `MmdPbrMaterialBuilder`: 材質名・英語名・テクスチャ名・PMX `specular`/`shininess` から自動分類（PBR 既定 ON）。エナメル/ブーツ/袖の **ClearCoat**、サテン/トップスの **Iridescence + Sheen**、髪の **Anisotropy + Sheen**、肌の **SubSurface + 暖色微弱散乱**、瞳の **ClearCoat + 微弱発光**、AutoLuminous (`-L` 等) パーツの **HDR Emissive**、顔への背面シャドウ貫通防止（`noShadowReceive`）、および `enableSpecularAntiAliasing` / `twoSidedLighting` を適用
  - **Ray-MMD マテリアルパック対応（`RayMmdMaterialApplier`）**: アセットワークスペース内からモデル名一致の `.emd` + `.fx` 群を自動検出し、PBR モード時に Normal Map（**`normal/` フォルダ内の同名ファイルを最優先**）、AO Map（`OCCLUSION_MAP_FILE`）、Alpha Map（`ALPHA_MAP_FILE`）、`Obj[i].show = false`（非表示指定）、Smoothness / Metalness / Emissive / `CUSTOM_ENABLE`（Skin / Anisotropy / Cloth / ClearCoat）を自動適用
- **キーライトギズモ**: シーン中央に Unity 風の向き表示（黄球 + 平行レイ）。グラフィックスパネルで ON/OFF、`webmmd-graphics-settings` に永続化
- **XR**: 入場時に SSAO / Bloom / DoF / シャープネス / CSM を OFF、退場時に退避したユーザー設定を復元。WebXR コントローラーメッシュは外部 CDN 取得を無効化（オフライン動作・完全 CDN 排除）

### ファイル管理・ワークスペース強化（AssetWorkspaceManager）

- **複数アセットフォルダ対応**: モデル用・モーション用など複数フォルダを登録・個別削除でき、IndexedDB（`assets-folders`）に永続化（旧単一キーから自動移行）。起動時に許可済み（Chrome/Edge 永続許可）フォルダを権限確認なしで並列自動読み込み、未許可フォルダは1クリック一括再接続。
- **自動フォルダ監視**: `FileSystemObserver`（Chrome/Edge 133+）でエクスプローラー上のファイル追加・削除・変更をリアルタイム検知し、デバウンス付きで一覧を自動更新（非対応環境ではウィンドウフォーカス復帰時の差分検知＋手動再スキャンボタンで補完）。
- **画面全体ドラッグ＆ドロップ**: フォルダ（登録＆自動監視開始）、PMX（テクスチャ同梱含む即ロード）、VMD（モーション／カメラ自動判別＆即適用）、ZIP（自動展開し PMX ロードまたは VMD 適用）、YAML（シーン復元）、音声ファイルに対応。

### パフォーマンス・UI・バンドル最適化

- **バンドル最適化**: `@babylonjs/core` のサブパスインポート化によるツリーシェイク適用
- **UI 改善**: ステータス表示の整理、モーダル表示・操作の最適化

### データ永続化

| ストレージ | キー | 内容 |
|---|---|---|
| IndexedDB | `webmmd-assets-db` | アセットフォルダハンドル（トランザクション完了/エラー時に確実に接続クローズ） |
| localStorage | `webmmd-graphics-settings` | 品質・マテリアル・Bloom/IBL・影 ON/OFF・影の濃さ 等 |
| localStorage | 既存キー群 | FPS制限、物理無効、パネル状態など |

---

## 既知の制限

- **PBR**: マテリアルモーフ非対応。sphere / toon マップは v1 で無効。
- **IBL**: `public/env/studio.env` を同梱し PWA プリキャッシュ。欠損時のみ簡易フォールバックを使用。
- **胸物理の慣性スライダー**: ランタイムは transformNode の `physicsBody` を走査して damping/gravity を調整。必要に応じて物理再初期化で近似。
