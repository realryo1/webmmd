import { Color3 } from "@babylonjs/core/Maths/math.color";
import { PBRMaterialBuilder } from "babylon-mmd/esm/Loader/pbrMaterialBuilder";

/** 前髪影・デカール等の特殊半透明（影投影・反射を抑える） */
const SHADOW_DECAL_KEYWORDS = [
  "hairshadow", "hair_shadow", "shadow", "前髪影", "顔影", "影用", "kage"
];

/** 発光（AutoLuminous 準拠の -L / _L サフィックスや明示キーワード） */
const EMISSIVE_KEYWORDS = [
  "emissive", "glow", "luminous", "neon", "led", "発光", "光", "lamp", "laser", "light"
];
const EMISSIVE_EXCLUDE_KEYWORDS = [
  "highlight", "ハイライト", "eyelight", "lighting", "flight", "slight", "night"
];

/** 瞳ハイライト */
const EYE_HIGHLIGHT_KEYWORDS = ["highlight", "ハイライト", "eye_hi", "eyehi", "eyelight"];

/** 瞳・目 */
const EYE_KEYWORDS = ["瞳", "eye", "白目", "眼", "iris", "pupil", "cornea"];
const EYE_EXCLUDE_KEYWORDS = ["eyelash", "eyebrow", "eyelid", "まつ毛", "睫毛", "眉"];

/** 金属・アクセサリ */
const METAL_KEYWORDS = [
  "髪飾", "ヘアピン", "ヘアアクセ", "アクセ", "金具", "バックル", "ボタン", "チェーン", "リング",
  "金属", "metal", "金", "銀", "鉄", "steel", "gold", "iron", "silver", "chrome",
  "headphone", "ヘッドホン", "ヘッドフォン", "glasses", "眼鏡", "メガネ", "frame", "armor", "鎧"
];
const METAL_EXCLUDE_KEYWORDS = [
  "銀杏", "金髪", "銀髪", "金色", "銀色", "金目", "銀目"
];

/** エナメル・ラテックス・ブーツ・光沢袖/ニーソ */
const GLOSSY_ENAMEL_KEYWORDS = [
  "boot", "ブーツ", "靴", "shoe", "heel", "sleeve", "袖", "アームカバー",
  "enamel", "エナメル", "latex", "ラテックス", "vinyl", "ビニール",
  "leather", "レザー", "革", "stocking", "ニーソ", "タイツ", "nail", "ネイル"
];

/** 髪 */
const HAIR_KEYWORDS = [
  "髪", "ヘア", "hair", "まつ毛", "睫毛", "eyebrow", "eyelash", "ツインテ", "ポニテ", "bang"
];

/** 肌・顔・体 */
const SKIN_KEYWORDS = ["肌", "skin", "顔", "face", "体", "body", "手", "足", "neck", "首", "arm", "leg"];
const SKIN_EXCLUDE_KEYWORDS = [
  "手袋", "足袋", "本体", "立体", "全体", "筐体", "球体", "機体", "車体", "船体",
  "手甲", "手錠", "足枷", "足輪", "手首飾", "足首飾", "hair", "髪"
];

/** サテン・布・衣類 */
const CLOTH_KEYWORDS = [
  "服", "cloth", "衣装", "スカート", "skirt", "シャツ", "shirt", "tops", "トップス",
  "necktie", "ネクタイ", "tie", "ribbon", "リボン", "手袋", "足袋", "靴下", "pantsu", "下着", "dress", "ドレス"
];

function hasAny(str, list) {
  return list.some((kw) => str.includes(kw));
}

function isEmissiveName(rawName, texPath = "") {
  const n = (rawName || "").toLowerCase().trim();
  const t = (texPath || "").toLowerCase();
  if (hasAny(n, EMISSIVE_EXCLUDE_KEYWORDS)) return false;
  // AutoLuminous / YYB 規約: 末尾 -L / _L、またはテクスチャ名に -l. / _l.
  if (/(?:^|[-_])l$/.test(n) || /[-_]l\.[a-z0-9]+$/.test(t)) return true;
  if (hasAny(n, EMISSIVE_KEYWORDS)) return true;
  return false;
}

function isEyeHighlightName(rawName) {
  const n = (rawName || "").toLowerCase().trim();
  if (n === "hl" || n === "eye_hl" || n === "hl+" || n === "eye-hl") return true;
  return hasAny(n, EYE_HIGHLIGHT_KEYWORDS);
}

/**
 * MMD 向けスタジオ品質 PBR マテリアルビルダー。
 *
 * - Prefiltered HDR IBL（public/env/studio.env）を前提とした物理ベース質感
 * - 材質名・英語名・テクスチャ名・PMX specular/shininess を総合して
 *   エナメル(ClearCoat) / サテン(Sheen+Iridescence) / 髪(Anisotropy+Sheen) /
 *   肌(Soft+SubSurface) / 瞳(ClearCoat+微弱Emissive) / 発光(Emissive) を自動構築
 * - 既知制限: マテリアルモーフ非対応、アウトライン無効
 */
export class MmdPbrMaterialBuilder extends PBRMaterialBuilder {
  /**
   * キーワード質感プリセット（髪・肌・エナメル・サテン・金属・発光など）。
   * PBR モードでは既定 ON（UI から切替可）。
   */
  keywordPresetsEnabled = true;

  constructor() {
    super();
    this.loadSphereTexture = () => {};
    this.loadToonTexture = () => {};
    this.loadOutlineRenderingProperties = () => {};
  }

  loadGeneralScalarProperties(material, materialInfo, meshes) {
    const diffuse = materialInfo.diffuse;
    material.albedoColor = new Color3(diffuse[0], diffuse[1], diffuse[2]);

    // metallic-roughness ワークフローでは MMD の暗い specular を reflectivity に流用しない
    material.reflectivityColor = new Color3(1, 1, 1);
    material.ambientColor = new Color3(1, 1, 1);

    const alpha = materialInfo.diffuse[3];
    material.alpha = alpha;
    if (alpha === 0) {
      for (let i = 0; i < meshes.length; ++i) {
        const mesh = meshes[i];
        if (
          mesh.isVisible !== undefined &&
          mesh.material === material &&
          !mesh.material?.subMaterials
        ) {
          mesh.isVisible = false;
        }
      }
    }

    // 高品質スペキュラー AA・両面ライティング（スカートや髪の裏面黒潰れ防止）
    material.enableSpecularAntiAliasing = true;
    material.twoSidedLighting = true;
    material.usePhysicalLightFalloff = false;
    material.metallicF0Factor = 0.5;

    // PMX の specular 強度と shininess から汎用デフォルト roughness を推定
    const shininess = typeof materialInfo.shininess === "number" ? materialInfo.shininess : 5;
    const spec = materialInfo.specular || [0, 0, 0];
    const specLuma = spec[0] * 0.299 + spec[1] * 0.587 + spec[2] * 0.114;

    material.metallic = 0.0;
    if (specLuma > 0.25) {
      const n = Math.max(1, shininess);
      const rough = Math.pow(2 / (n + 2), 0.28);
      material.roughness = Math.max(0.14, Math.min(0.85, rough));
    } else {
      // MMD で specular=(0,0,0) の材質はマット〜セミマット想定が多い
      const rough = shininess >= 60 ? 0.50 : 0.65;
      material.roughness = rough;
    }

    // 本物の Prefiltered HDR スタジオ IBL を活かすバランス
    material.environmentIntensity = 0.85;
    material.directIntensity = 1.15;
    material.specularIntensity = 1.0;

    material.metadata = {
      ...(material.metadata || {}),
      pmxShininess: shininess,
      pmxSpecLuma: specLuma,
      pmxMaterialName: materialInfo.name || "",
      pmxEnglishName: materialInfo.englishName || "",
      pmxSphereMode: materialInfo.sphereTextureMode ?? 0
    };

    // テクスチャ読み込み前段階でも基本カテゴリを適用（テクスチャ無し材質対応）
    this._applyMaterialCategory(material, materialInfo, "");
  }

  async loadDiffuseTexture(
    uniqueId,
    material,
    materialInfo,
    imagePathTable,
    textureInfo,
    scene,
    assetContainer,
    rootUrl,
    referenceFileResolver,
    logger,
    onTextureLoadComplete
  ) {
    await super.loadDiffuseTexture(
      uniqueId,
      material,
      materialInfo,
      imagePathTable,
      textureInfo,
      scene,
      assetContainer,
      rootUrl,
      referenceFileResolver,
      logger,
      onTextureLoadComplete
    );

    const texPath = imagePathTable[textureInfo?.imagePathIndex ?? -1] || "";
    if (material.metadata) {
      material.metadata.pmxTexturePath = texPath;
    }

    // テクスチャパスとロード済み albedoTexture を踏まえて最終カテゴリ・Emissive を確定
    this._applyMaterialCategory(material, materialInfo, texPath);
  }

  async setAlphaBlendMode(material, materialInfo, meshes, logger, getTextureAlphaChecker) {
    await super.setAlphaBlendMode(material, materialInfo, meshes, logger, getTextureAlphaChecker);
    // 顔系のアルファブレンド材質（まつ毛・眉毛・二重・まぶた補助パッチ・鼻影デカール等）は
    // 影投影/影受け・SSS を抑え、法線不連続による眉間・まぶた・鼻の不自然な黒ずみを防ぐ
    if (material.metadata?.isFaceSkin && material.transparencyMode === 2) {
      material.metadata.noShadowCast = true;
      material.metadata.noShadowReceive = true;
      if (material.subSurface) {
        material.subSurface.isTranslucencyEnabled = false;
      }
      if (material.sheen) {
        material.sheen.isEnabled = false;
      }
      material.specularIntensity = 0.08;

      // 不透明アルファ（alpha >= 0.99、テクスチャ透過）の顔パーツ（眉・まつ毛・二重・まぶた補助等）は
      // 逆光時に白く光り浮かない範囲で法線暗化を和らげる（Ray-MMD AlphaMap 適用時はそちらで上書き）
      if (material.alpha >= 0.99 && material.albedoTexture) {
        material.directIntensity = 0.65;
        material.environmentIntensity = 0.45;
        material.emissiveTexture = material.albedoTexture;
        material.emissiveColor = new Color3(1.0, 0.96, 0.94);
        material.emissiveIntensity = 0.28;
      }
    }
  }

  _classifyMaterial(materialInfo, texPath = "") {
    const rawName = (materialInfo.name || "").trim();
    const name = `${rawName} ${materialInfo.englishName || ""}`.toLowerCase();
    const tex = (texPath || "").toLowerCase().replace(/\\/g, "/");
    const texBase = tex.split("/").pop() || "";
    const shininess = typeof materialInfo.shininess === "number" ? materialInfo.shininess : 5;
    const spec = materialInfo.specular || [0, 0, 0];
    const specLuma = spec[0] * 0.299 + spec[1] * 0.587 + spec[2] * 0.114;

    // 1. 前髪影・デカール
    if (hasAny(name, SHADOW_DECAL_KEYWORDS) || texBase === "hs.png") {
      return "shadow_decal";
    }

    // 2. 発光パーツ（AutoLuminous -L / shininess > 100 / 明示キーワード）
    if (isEmissiveName(rawName, texPath) || shininess > 100.5) {
      return "emissive";
    }

    // 3. 瞳ハイライト
    if (isEyeHighlightName(rawName)) {
      return "eye_highlight";
    }

    // 4. 瞳・目（名前またはテクスチャ名が eye 系。face01+eye.png の誤爆を防ぐため肌より先に判定）
    if (
      !hasAny(name, EYE_EXCLUDE_KEYWORDS) &&
      (hasAny(name, EYE_KEYWORDS) || texBase.includes("eye"))
    ) {
      return "eye";
    }

    // 5. 金属・アクセサリ（髪飾り・ヘッドホン・眼鏡等）
    if (!hasAny(name, METAL_EXCLUDE_KEYWORDS) && hasAny(name, METAL_KEYWORDS)) {
      return "metal";
    }

    // 6. エナメル・ラテックス・ブーツ・光沢袖・光沢スカート
    if (
      hasAny(name, GLOSSY_ENAMEL_KEYWORDS) ||
      (hasAny(name, ["skirt", "スカート"]) && specLuma > 0.45 && shininess >= 60)
    ) {
      return "enamel";
    }

    // 7. 髪
    if (hasAny(name, HAIR_KEYWORDS) || texBase.includes("hair")) {
      return "hair";
    }

    // 8. 肌・顔・体
    if (
      !hasAny(name, SKIN_EXCLUDE_KEYWORDS) &&
      (hasAny(name, SKIN_KEYWORDS) || texBase.includes("face") || texBase.includes("body") || texBase.includes("skin"))
    ) {
      const isFace = name.includes("face") || name.includes("顔") || texBase.includes("face");
      return isFace ? "skin_face" : "skin_body";
    }

    // 9. 衣類（サテン光沢 vs マット布）
    if (hasAny(name, CLOTH_KEYWORDS) || texBase.includes("cloth") || texBase.includes("skirt")) {
      return shininess >= 50 ? "cloth_satin" : "cloth_matte";
    }

    // 10. 未分類でも高スペキュラー＋高 shininess なら光沢パーツ扱い
    if (specLuma > 0.6 && shininess >= 80) {
      return "enamel";
    }

    return "default";
  }

  _resetPluginLayers(material) {
    if (material.clearCoat) material.clearCoat.isEnabled = false;
    if (material.anisotropy) material.anisotropy.isEnabled = false;
    if (material.sheen) material.sheen.isEnabled = false;
    if (material.iridescence) material.iridescence.isEnabled = false;
    if (material.subSurface) material.subSurface.isTranslucencyEnabled = false;
    material.emissiveTexture = null;
    material.emissiveColor = new Color3(0, 0, 0);
    material.emissiveIntensity = 1.0;
    if (material.metadata) {
      material.metadata.noShadowCast = false;
      material.metadata.noShadowReceive = false;
      material.metadata.isFaceSkin = false;
    }
  }

  _applyMaterialCategory(material, materialInfo, texPath = "") {
    this._resetPluginLayers(material);

    const category = this._classifyMaterial(materialInfo, texPath);
    if (material.metadata) {
      material.metadata.pbrCategory = category;
    }

    // キーワード質感 OFF でも破綻防止の最小限（前髪影デカール・肌の環境光調整）のみ適用
    if (!this.keywordPresetsEnabled) {
      if (category === "shadow_decal") {
        material.roughness = 1.0;
        material.specularIntensity = 0.0;
        material.environmentIntensity = 0.0;
        if (material.metadata) material.metadata.noShadowCast = true;
      } else if (category === "skin_face" || category === "skin_body") {
        material.environmentIntensity = 0.62;
        material.directIntensity = 1.05;
        material.roughness = Math.max(material.roughness, 0.56);
        if (category === "skin_face" && material.metadata) {
          material.metadata.isFaceSkin = true;
        }
      }
      return;
    }

    switch (category) {
      case "shadow_decal": {
        material.roughness = 1.0;
        material.metallic = 0.0;
        material.specularIntensity = 0.0;
        material.environmentIntensity = 0.0;
        material.directIntensity = 0.75;
        if (material.metadata) material.metadata.noShadowCast = true;
        break;
      }

      case "emissive": {
        material.metallic = 0.0;
        material.roughness = 0.25;
        material.environmentIntensity = 0.5;
        if (material.albedoTexture) {
          material.emissiveTexture = material.albedoTexture;
          material.emissiveColor = new Color3(1.0, 1.0, 1.0);
        } else {
          material.emissiveColor = material.albedoColor.clone();
        }
        // HDR 発光で Bloom に美しく滲ませる
        material.emissiveIntensity = 2.6;
        break;
      }

      case "eye_highlight": {
        material.metallic = 0.0;
        material.roughness = 0.08;
        material.environmentIntensity = 0.4;
        if (material.albedoTexture) {
          material.emissiveTexture = material.albedoTexture;
          material.emissiveColor = new Color3(1.0, 1.0, 1.0);
        } else {
          material.emissiveColor = new Color3(1.0, 1.0, 1.0);
        }
        material.emissiveIntensity = 1.15;
        if (material.metadata) material.metadata.noShadowCast = true;
        break;
      }

      case "eye": {
        material.metallic = 0.0;
        material.roughness = 0.08;
        material.environmentIntensity = 0.9;
        material.directIntensity = 1.05;
        if (material.clearCoat) {
          material.clearCoat.isEnabled = true;
          material.clearCoat.intensity = 1.0;
          material.clearCoat.roughness = 0.04;
          material.clearCoat.indexOfRefraction = 1.5;
        }
        // 影の中でも瞳が沈みすぎない微弱な自己発光
        if (material.albedoTexture) {
          material.emissiveTexture = material.albedoTexture;
          material.emissiveColor = new Color3(1.0, 1.0, 1.0);
          material.emissiveIntensity = 0.22;
        }
        break;
      }

      case "metal": {
        material.metallic = 0.82;
        material.roughness = 0.22;
        material.environmentIntensity = 1.2;
        material.directIntensity = 1.2;
        if (material.clearCoat) {
          material.clearCoat.isEnabled = true;
          material.clearCoat.intensity = 0.5;
          material.clearCoat.roughness = 0.1;
        }
        break;
      }

      case "enamel": {
        // ニーソ・ブーツ・袖・光沢スカート: 漆黒の深み＋滑らかな縦ソフトボックスハイライト
        material.metallic = 0.08;
        material.roughness = 0.28;
        material.environmentIntensity = 1.05;
        material.directIntensity = 1.0;
        if (material.clearCoat) {
          material.clearCoat.isEnabled = true;
          material.clearCoat.intensity = 0.92;
          material.clearCoat.roughness = 0.13;
          material.clearCoat.indexOfRefraction = 1.65;
        }
        break;
      }

      case "hair": {
        // 髪: 深い毛束の陰影＋シルキーな異方性ハイライト
        material.metallic = 0.0;
        material.roughness = 0.30;
        material.environmentIntensity = 0.72;
        material.directIntensity = 0.92;
        if (material.anisotropy) {
          material.anisotropy.isEnabled = true;
          material.anisotropy.intensity = 0.75;
          material.anisotropy.direction.set(0, 1);
        }
        if (material.sheen) {
          material.sheen.isEnabled = true;
          material.sheen.intensity = 0.12;
          material.sheen.roughness = 0.50;
          material.sheen.albedoScaling = true;
        }
        break;
      }

      case "skin_face":
      case "skin_body": {
        // 肌: 滑らか・透明感・影が灰色にくすまない暖色系の血色感（SSS + 微弱散乱）
        const isSemiTransparentDecal = category === "skin_face" && material.alpha > 0.01 && material.alpha < 0.99;
        material.metallic = 0.0;
        material.roughness = 0.60;
        material.environmentIntensity = 0.58;
        material.directIntensity = 1.05;
        material.specularIntensity = 0.50;
        if (material.sheen) {
          material.sheen.isEnabled = !isSemiTransparentDecal;
          material.sheen.intensity = 0.10;
          material.sheen.roughness = 0.78;
          material.sheen.color = new Color3(1.0, 0.88, 0.84);
        }
        if (material.subSurface) {
          // 半透明の顔デカール（鼻影パッチ等）に SSS をかけると暗く浮くため無効化
          material.subSurface.isTranslucencyEnabled = !isSemiTransparentDecal;
          material.subSurface.translucencyIntensity = 0.20;
          material.subSurface.tintColor = new Color3(1.0, 0.68, 0.58);
        }
        // 影側が灰色に沈まないよう、ごく微弱な暖色散乱をテクスチャ経由で補う
        if (material.albedoTexture) {
          material.emissiveTexture = material.albedoTexture;
          material.emissiveColor = new Color3(1.0, 0.86, 0.80);
          material.emissiveIntensity = category === "skin_face" ? 0.14 : 0.09;
        }
        if (category === "skin_face" && material.metadata) {
          material.metadata.isFaceSkin = true;
          // アニメ調の顔は後頭部・前髪裏からのシャドウマップ貫通で破綻しやすいため受影を抑え、
          // 顔の立体陰影は PBR の法線シェーディング + IBL + SSAO2 に委ねる
          material.metadata.noShadowReceive = true;
          if (isSemiTransparentDecal) {
            // PBR では物理的な鼻・顔の立体陰影が自動で付くため、トゥーン用の半透明影パッチは控えめにして二重影を防ぐ
            material.alpha = material.alpha * 0.22;
            material.specularIntensity = 0.0;
            material.metadata.noShadowCast = true;
          }
        }
        break;
      }

      case "cloth_satin": {
        // サテン・パール調のトップス/ネクタイ: 落ち着いた銀灰の深み＋上品なパール虹色光沢
        material.metallic = 0.22;
        material.roughness = 0.27;
        material.environmentIntensity = 0.90;
        material.directIntensity = 0.95;
        if (material.sheen) {
          material.sheen.isEnabled = true;
          material.sheen.intensity = 0.14;
          material.sheen.roughness = 0.45;
          material.sheen.albedoScaling = true;
        }
        if (material.iridescence) {
          material.iridescence.isEnabled = true;
          material.iridescence.intensity = 0.58;
          material.iridescence.indexOfRefraction = 1.38;
          material.iridescence.minimumThickness = 160;
          material.iridescence.maximumThickness = 460;
        }
        break;
      }

      case "cloth_matte": {
        material.metallic = 0.0;
        material.roughness = 0.72;
        material.environmentIntensity = 0.75;
        material.directIntensity = 1.1;
        if (material.sheen) {
          material.sheen.isEnabled = true;
          material.sheen.intensity = 0.25;
          material.sheen.roughness = 0.7;
        }
        break;
      }

      default:
        break;
    }
  }
}
