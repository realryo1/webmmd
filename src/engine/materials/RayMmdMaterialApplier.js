import { Color3 } from "@babylonjs/core/Maths/math.color";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import { Material } from "@babylonjs/core/Materials/material";

const IMAGE_EXT_RE = /\.(png|jpg|jpeg|bmp|tga|dds|webp)$/i;

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function dirname(p) {
  const n = normalizePath(p);
  const idx = n.lastIndexOf("/");
  return idx >= 0 ? n.slice(0, idx) : "";
}

function basename(p) {
  const n = normalizePath(p);
  const idx = n.lastIndexOf("/");
  return idx >= 0 ? n.slice(idx + 1) : n;
}

function stripExt(name) {
  const b = basename(name);
  const idx = b.lastIndexOf(".");
  return idx >= 0 ? b.slice(0, idx) : b;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Shift-JIS / UTF-8 自動判定でテキストをデコードする */
export async function decodeTextFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (_) {
    try {
      return new TextDecoder("shift-jis").decode(buf);
    } catch (__) {
      return new TextDecoder("utf-8").decode(buf);
    }
  }
}

/**
 * Ray-MMD / MME の .emd ファイルをパースする。
 * @param {string} text
 */
export function parseEmdText(text) {
  const result = {
    defaultFx: null,
    materialFx: new Map(), // index -> fx file path
    materialShow: new Map() // index -> boolean
  };

  let inEffect = false;
  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inEffect = line.toLowerCase() === "[effect]";
      continue;
    }
    if (!inEffect) continue;

    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();

    if (key === "Obj") {
      if (val && val.toLowerCase() !== "none") {
        result.defaultFx = normalizePath(val);
      }
      continue;
    }

    const mShow = /^Obj\[(\d+)\]\.show$/i.exec(key);
    if (mShow) {
      const idx = parseInt(mShow[1], 10);
      result.materialShow.set(idx, val.toLowerCase() !== "false");
      continue;
    }

    const mFx = /^Obj\[(\d+)\]$/i.exec(key);
    if (mFx) {
      const idx = parseInt(mFx[1], 10);
      if (val && val.toLowerCase() !== "none") {
        result.materialFx.set(idx, normalizePath(val));
      }
    }
  }

  return result;
}

/** HLSL 定数式（float / float3(r,g,b)/255 / pow(float3(...), ...) 等）を安全に評価する */
function parseHlslNumberOrVec3(expr, isVec3 = false) {
  if (!expr) return isVec3 ? [1, 1, 1] : 0;
  let s = expr.replace(/;.*$/, "").replace(/\/\/.*$/, "").trim();

  // pow(inner, exp)
  const powMatch = /^pow\s*\((.+),\s*([^,]+)\)\s*$/i.exec(s);
  if (powMatch) {
    const base = parseHlslNumberOrVec3(powMatch[1], isVec3);
    const expVal = parseHlslNumberOrVec3(powMatch[2], false);
    if (Array.isArray(base)) {
      return base.map((v) => Math.pow(Math.max(0, v), expVal));
    }
    return Math.pow(Math.max(0, base), expVal);
  }

  // float3(a, b, c) / scale
  const vecDivMatch = /^float[234]\s*\(([^)]+)\)\s*\/\s*([0-9.]+)\s*$/i.exec(s);
  if (vecDivMatch) {
    const nums = vecDivMatch[1].split(",").map((x) => parseFloat(x.trim()) || 0);
    const div = parseFloat(vecDivMatch[2]) || 1;
    const v = [nums[0] / div, (nums[1] ?? nums[0]) / div, (nums[2] ?? nums[0]) / div];
    return isVec3 ? v : v[0];
  }

  // float3(a, b, c)
  const vecMatch = /^float[234]\s*\(([^)]+)\)\s*$/i.exec(s);
  if (vecMatch) {
    const nums = vecMatch[1].split(",").map((x) => parseFloat(x.trim()) || 0);
    const v = [nums[0], nums[1] ?? nums[0], nums[2] ?? nums[0]];
    return isVec3 ? v : v[0];
  }

  // 単純な除算 a / b
  const divMatch = /^([0-9.]+)\s*\/\s*([0-9.]+)$/.exec(s);
  if (divMatch) {
    const val = (parseFloat(divMatch[1]) || 0) / (parseFloat(divMatch[2]) || 1);
    return isVec3 ? [val, val, val] : val;
  }

  const num = parseFloat(s);
  if (Number.isFinite(num)) {
    return isVec3 ? [num, num, num] : num;
  }
  return isVec3 ? [1, 1, 1] : 0;
}

/**
 * Ray-MMD 2.0 形式の .fx ファイルをパースする。
 * @param {string} text
 */
export function parseRayMmdFx(text) {
  const defines = new Map();
  const consts = new Map();

  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;

    const defMatch = /^#define\s+([A-Z0-9_]+)\s+(.+)$/i.exec(line);
    if (defMatch) {
      const key = defMatch[1].toUpperCase();
      let val = defMatch[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else if (/^-?\d+(\.\d+)?$/.test(val)) {
        val = Number(val);
      }
      defines.set(key, val);
      continue;
    }

    const constMatch = /^const\s+(float[234]?)\s+([A-Za-z0-9_]+)\s*=\s*(.+?);?\s*$/i.exec(line);
    if (constMatch) {
      const type = constMatch[1].toLowerCase();
      const name = constMatch[2];
      const expr = constMatch[3];
      const isVec = type === "float3" || type === "float4";
      consts.set(name, parseHlslNumberOrVec3(expr, isVec));
    }
  }

  return {
    albedoMapFrom: Number(defines.get("ALBEDO_MAP_FROM") ?? 0),
    albedoMapApplyScale: Number(defines.get("ALBEDO_MAP_APPLY_SCALE") ?? 0),
    albedoMapFile: String(defines.get("ALBEDO_MAP_FILE") || ""),
    albedo: consts.get("albedo") || [1, 1, 1],

    alphaMapFrom: Number(defines.get("ALPHA_MAP_FROM") ?? 0),
    alphaMapFile: String(defines.get("ALPHA_MAP_FILE") || ""),
    alpha: Number(consts.get("alpha") ?? 1),

    normalMapFrom: Number(defines.get("NORMAL_MAP_FROM") ?? 0),
    normalMapType: Number(defines.get("NORMAL_MAP_TYPE") ?? 0),
    normalMapFile: String(defines.get("NORMAL_MAP_FILE") || ""),
    normalMapScale: Number(consts.get("normalMapScale") ?? 1),
    normalMapLoopNum: Number(consts.get("normalMapLoopNum") ?? 1),

    smoothnessMapFrom: Number(defines.get("SMOOTHNESS_MAP_FROM") ?? 0),
    smoothnessMapFile: String(defines.get("SMOOTHNESS_MAP_FILE") || ""),
    smoothness: Number(consts.get("smoothness") ?? 0.5),

    metalnessMapFrom: Number(defines.get("METALNESS_MAP_FROM") ?? 0),
    metalnessMapFile: String(defines.get("METALNESS_MAP_FILE") || ""),
    metalness: Number(consts.get("metalness") ?? 0),

    specular: consts.get("specular") || [0.5, 0.5, 0.5],

    occlusionMapFrom: Number(defines.get("OCCLUSION_MAP_FROM") ?? 0),
    occlusionMapFile: String(defines.get("OCCLUSION_MAP_FILE") || ""),
    occlusion: Number(consts.get("occlusion") ?? 1),

    emissiveEnable: Number(defines.get("EMISSIVE_ENABLE") ?? 0),
    emissiveMapFrom: Number(defines.get("EMISSIVE_MAP_FROM") ?? 0),
    emissiveMapFile: String(defines.get("EMISSIVE_MAP_FILE") || ""),
    emissive: consts.get("emissive") || [1, 1, 1],
    emissiveIntensity: Number(consts.get("emissiveIntensity") ?? 1),

    customEnable: Number(defines.get("CUSTOM_ENABLE") ?? 0),
    customA: Number(consts.get("customA") ?? 0),
    customB: consts.get("customB") || [0, 0, 0],
    customBMapFrom: Number(defines.get("CUSTOM_B_MAP_FROM") ?? 0),
    customBMapFile: String(defines.get("CUSTOM_B_MAP_FILE") || "")
  };
}

/**
 * Ray-MMD マテリアルパックのファイルインデックスを構築する。
 * `normal/` フォルダ内の画像ファイルを特別インデックスに保持し、
 * ノーマルマップ解決時に最優先で参照できるようにする。
 *
 * @param {Array<{ path: string, file: File }>} entries
 */
export function buildRayMmdFileIndex(entries) {
  const byPath = new Map();
  const byName = new Map();
  const normalDirByName = new Map(); // normal/ フォルダ内の同名ファイル（最優先）

  for (const item of entries) {
    if (!item?.file) continue;
    const p = normalizePath(item.path || item.file.webkitRelativePath || item.file.name);
    const pLower = p.toLowerCase();
    const nameLower = basename(pLower);
    const entry = { path: p, file: item.file };

    byPath.set(pLower, entry);
    if (!byName.has(nameLower)) byName.set(nameLower, []);
    byName.get(nameLower).push(entry);

    // パスに /normal/ または先頭 normal/ を含む画像を最優先ノーマル候補として登録
    if (IMAGE_EXT_RE.test(nameLower) && /(^|\/)normal\//i.test(pLower)) {
      normalDirByName.set(nameLower, entry);
    }
  }

  function resolveFile(targetFileName, baseDir = "", { preferNormalDir = false } = {}) {
    if (!targetFileName) return null;
    const cleanTarget = normalizePath(targetFileName);
    const nameLower = basename(cleanTarget).toLowerCase();

    // 1. ノーマルマップ時は normal/ フォルダ内を最優先
    if (preferNormalDir && normalDirByName.has(nameLower)) {
      return normalDirByName.get(nameLower);
    }

    // 2. 呼び出し元 (.emd / .fx) と同じディレクトリからの相対パス
    if (baseDir) {
      const candidate = normalizePath(`${baseDir}/${cleanTarget}`).toLowerCase();
      if (byPath.has(candidate)) return byPath.get(candidate);
      const sameDirName = normalizePath(`${baseDir}/${basename(cleanTarget)}`).toLowerCase();
      if (byPath.has(sameDirName)) return byPath.get(sameDirName);
    }

    // 3. パス直接一致
    if (byPath.has(cleanTarget.toLowerCase())) {
      return byPath.get(cleanTarget.toLowerCase());
    }

    // 4. ファイル名一致（normal/ 以外を優先、なければ最初）
    const list = byName.get(nameLower);
    if (list && list.length > 0) {
      if (!preferNormalDir) {
        const nonNormal = list.find((e) => !/(^|\/)normal\//i.test(e.path));
        if (nonNormal) return nonNormal;
      }
      return list[0];
    }

    return null;
  }

  return { entries, byPath, byName, normalDirByName, resolveFile };
}

/**
 * ワークスペース内のファイル一覧から、指定 PMX モデルに対応する Ray-MMD パック（.emd + 周辺フォルダ）を自動検出する。
 *
 * 例: `model/YYBmikuEX/raymmd/YYB Hatsune Miku_default_1.0ver.emd` が見つかった場合、
 * 親フォルダ `model/YYBmikuEX/` 配下全体（兄弟の `normal/` フォルダ含む）をパックとして返す。
 *
 * @param {string} pmxFileName
 * @param {File[]} workspaceFiles
 */
export function findMatchingRayMmdPack(pmxFileName, workspaceFiles) {
  if (!pmxFileName || !Array.isArray(workspaceFiles) || workspaceFiles.length === 0) {
    return null;
  }
  const targetBase = stripExt(pmxFileName).toLowerCase();

  // .emd 候補を収集（Ray-MMD らしいパスを優先）
  const emdCandidates = [];
  for (const file of workspaceFiles) {
    const rel = normalizePath(file.webkitRelativePath || file.name);
    if (!rel.toLowerCase().endsWith(".emd")) continue;
    const emdBase = stripExt(rel).toLowerCase();
    if (emdBase === targetBase) {
      const isRayMmdDir = /(^|\/)raymmd(\/|$)/i.test(rel);
      emdCandidates.push({ path: rel, file, score: isRayMmdDir ? 10 : 1 });
    }
  }

  if (emdCandidates.length === 0) return null;
  emdCandidates.sort((a, b) => b.score - a.score);
  const chosenEmd = emdCandidates[0];

  // .emd のディレクトリが `.../raymmd` なら、1階層上（例: `.../YYBmikuEX`）をパックルートにして
  // 兄弟フォルダの `normal/` も自動的に含める
  const emdDir = dirname(chosenEmd.path);
  let packRoot = emdDir;
  if (/(^|\/)raymmd$/i.test(emdDir)) {
    const parent = dirname(emdDir);
    if (parent) packRoot = parent;
  }

  const prefix = packRoot ? `${packRoot.toLowerCase()}/` : "";
  const packEntries = [];
  for (const file of workspaceFiles) {
    const rel = normalizePath(file.webkitRelativePath || file.name);
    if (!prefix || rel.toLowerCase().startsWith(prefix)) {
      packEntries.push({ path: rel, file });
    }
  }

  return {
    emdEntry: chosenEmd,
    packRoot,
    packEntries
  };
}

/**
 * 読み込んだ MMD モデル（PBR モード）へ Ray-MMD マテリアルパックを適用する。
 *
 * @param {{
 *   modelEntry: object,
 *   scene: import("@babylonjs/core/scene").Scene,
 *   renderingManager?: object | null,
 *   emdEntry: { path: string, file: File },
 *   packEntries: Array<{ path: string, file: File }>
 * }} params
 */
export async function applyRayMmdPackToModel({
  modelEntry,
  scene,
  renderingManager = null,
  emdEntry,
  packEntries
}) {
  if (!modelEntry?.assetContainer || !scene || !emdEntry?.file) {
    return { appliedCount: 0, hiddenCount: 0, normalPriorityCount: 0 };
  }

  // 以前の Ray-MMD 適用リソースがあれば解放
  disposeRayMmdResources(modelEntry);

  const emdText = await decodeTextFile(emdEntry.file);
  const emd = parseEmdText(emdText);
  const emdDir = dirname(emdEntry.path);
  const index = buildRayMmdFileIndex(packEntries);

  const materials = modelEntry.assetContainer.materials || [];
  const rootMesh = modelEntry.mesh;
  const childMeshes = rootMesh?.getChildMeshes ? rootMesh.getChildMeshes(false) : [];

  // material -> 対応メッシュ一覧
  const matToMeshes = new Map();
  for (const m of childMeshes) {
    if (!m?.material) continue;
    if (!matToMeshes.has(m.material)) matToMeshes.set(m.material, []);
    matToMeshes.get(m.material).push(m);
  }

  const createdTextures = [];
  const createdBlobUrls = [];
  const textureCache = new Map(); // resolvedPath -> Texture
  const fxCache = new Map(); // resolvedPath -> parsedFx

  async function loadFx(fxRelPath) {
    if (!fxRelPath) return null;
    const entry = index.resolveFile(fxRelPath, emdDir);
    if (!entry) return null;
    const key = entry.path.toLowerCase();
    if (fxCache.has(key)) return fxCache.get(key);
    const txt = await decodeTextFile(entry.file);
    const parsed = parseRayMmdFx(txt);
    const wrapped = { parsed, dir: dirname(entry.path), path: entry.path };
    fxCache.set(key, wrapped);
    return wrapped;
  }

  function loadImageTexture(fileName, fxDir, { preferNormalDir = false, noMipmap = false, invertY = true } = {}) {
    const entry = index.resolveFile(fileName, fxDir, { preferNormalDir });
    if (!entry) return { texture: null, fromNormalDir: false, path: "" };
    const cacheKey = `${entry.path.toLowerCase()}|${invertY ? 1 : 0}`;
    if (textureCache.has(cacheKey)) {
      return {
        texture: textureCache.get(cacheKey),
        fromNormalDir: /(^|\/)normal\//i.test(entry.path),
        path: entry.path
      };
    }
    const blobUrl = URL.createObjectURL(entry.file);
    createdBlobUrls.push(blobUrl);
    const tex = new Texture(blobUrl, scene, noMipmap, invertY, Texture.TRILINEAR_SAMPLINGMODE);
    tex.name = `raymmd:${entry.path}`;
    createdTextures.push(tex);
    textureCache.set(cacheKey, tex);
    return {
      texture: tex,
      fromNormalDir: /(^|\/)normal\//i.test(entry.path),
      path: entry.path
    };
  }

  let appliedCount = 0;
  let hiddenCount = 0;
  let normalPriorityCount = 0;

  for (let i = 0; i < materials.length; i++) {
    const mat = materials[i];
    if (!mat) continue;

    // 1. Obj[i].show = false の適用（トゥーン用 AO 重ねメッシュや鼻影 B、hairshadow を非表示）
    if (emd.materialShow.has(i) && emd.materialShow.get(i) === false) {
      const meshes = matToMeshes.get(mat) || [];
      for (const m of meshes) {
        m.isVisible = false;
        if (renderingManager?.shadowGenerator) {
          renderingManager.shadowGenerator.removeShadowCaster(m, false);
        }
      }
      if (mat.metadata) {
        mat.metadata.noShadowCast = true;
        mat.metadata.rayMmdHidden = true;
      }
      hiddenCount++;
      continue;
    }

    // 2. 対応する .fx を解決（個別指定 > デフォルト Obj）
    const fxPath = emd.materialFx.get(i) || emd.defaultFx;
    if (!fxPath) continue;
    const fxWrap = await loadFx(fxPath);
    if (!fxWrap) continue;

    const fx = fxWrap.parsed;
    const fxDir = fxWrap.dir;
    const cat = mat.metadata?.pbrCategory || "default";

    // 3. Normal Map（normal/ フォルダ最優先！）
    if (fx.normalMapFrom === 1 && fx.normalMapFile) {
      const { texture: nTex, fromNormalDir } = loadImageTexture(fx.normalMapFile, fxDir, {
        preferNormalDir: true
      });
      if (nTex) {
        if (fx.normalMapLoopNum && fx.normalMapLoopNum !== 1) {
          nTex.uScale = fx.normalMapLoopNum;
          nTex.vScale = fx.normalMapLoopNum;
        }
        nTex.level = clamp(fx.normalMapScale, 0.1, 2.0);
        mat.bumpTexture = nTex;
        // MMD / DirectX 系の法線マップ規約（緑チャンネル下向き）
        mat.invertNormalMapX = false;
        mat.invertNormalMapY = true;
        if (fromNormalDir) normalPriorityCount++;
      }
    }

    // 4. Occlusion Map (AO)
    if (fx.occlusionMapFrom === 1 && fx.occlusionMapFile) {
      const { texture: aoTex } = loadImageTexture(fx.occlusionMapFile, fxDir, {
        preferNormalDir: false
      });
      if (aoTex) {
        mat.ambientTexture = aoTex;
        mat.useAmbientInGrayScale = true;
        // Ray-MMD の occlusion=1.5 を Babylon PBR で黒潰れしすぎない範囲へ変換
        mat.ambientTextureStrength = clamp(fx.occlusion * 0.45, 0.2, 0.85);
      }
    }

    // 5. Alpha Map（例: face.fx の raymmd/face.png → 眉間の楕円をアルファで完全に切り抜く！）
    if (fx.alphaMapFrom === 1 && fx.alphaMapFile) {
      const { texture: aTex } = loadImageTexture(fx.alphaMapFile, fxDir, {
        preferNormalDir: false
      });
      if (aTex) {
        aTex.hasAlpha = true;
        aTex.getAlphaFromRGB = false;
        mat.opacityTexture = aTex;
        mat.useAlphaFromAlbedoTexture = false;
        mat.transparencyMode = Material.MATERIAL_ALPHABLEND;
        // 眉間の楕円がアルファで完全に消えたため、顔パーツの過度な自己発光補正を解除し自然な見た目に
        if (mat.metadata?.isFaceSkin) {
          mat.directIntensity = 0.85;
          mat.environmentIntensity = 0.48;
          mat.emissiveTexture = null;
          mat.emissiveColor = new Color3(0, 0, 0);
          mat.emissiveIntensity = 1.0;
          mat.metadata.noShadowCast = true;
          mat.metadata.noShadowReceive = true;
        }
      }
    }

    // 6. Albedo スケール（ALBEDO_MAP_APPLY_SCALE == 1 かつ albedo 指定）
    if (fx.albedoMapApplyScale === 1 && Array.isArray(fx.albedo)) {
      const [ar, ag, ab] = fx.albedo;
      // 髪などで極端に暗くなりすぎるのを防ぎつつ色味を反映
      const luma = ar * 0.299 + ag * 0.587 + ab * 0.114;
      const mix = luma < 0.65 ? 0.45 : 0.75;
      mat.albedoColor = new Color3(
        1 * (1 - mix) + ar * mix,
        1 * (1 - mix) + ag * mix,
        1 * (1 - mix) + ab * mix
      );
    }

    // 7. Smoothness -> Roughness / Metalness -> Metallic
    if (fx.smoothnessMapFrom === 0) {
      mat.roughness = clamp(1.0 - fx.smoothness, 0.08, 0.92);
    }
    if (fx.metalnessMapFrom === 0) {
      // Ray-MMD の clothes.fx のようにサテン布で metalness=1.0 を使う例があるため、
      // 布系はスタジオ IBL で黒潰れしないよう上限を抑える
      const maxMetal = cat === "cloth_satin" || cat === "cloth_matte" ? 0.48 : 0.88;
      mat.metallic = clamp(fx.metalness, 0.0, maxMetal);
    }

    // 8. Emissive
    if (fx.emissiveEnable === 1) {
      if (fx.emissiveMapFrom === 3 && mat.albedoTexture) {
        mat.emissiveTexture = mat.albedoTexture;
      } else if (fx.emissiveMapFrom === 1 && fx.emissiveMapFile) {
        const { texture: eTex } = loadImageTexture(fx.emissiveMapFile, fxDir);
        if (eTex) mat.emissiveTexture = eTex;
      }
      const [er, eg, eb] = Array.isArray(fx.emissive) ? fx.emissive : [1, 1, 1];
      mat.emissiveColor = new Color3(er, eg, eb);
      mat.emissiveIntensity = clamp(fx.emissiveIntensity * 2.4, 1.5, 4.0);
    }

    // 9. Ray-MMD CUSTOM_ENABLE (ShadingModelID)
    if (fx.customEnable === 1) {
      // SHADINGMODELID_SKIN
      if (mat.subSurface) {
        mat.subSurface.isTranslucencyEnabled = true;
        mat.subSurface.translucencyIntensity = clamp(fx.customA * 0.35, 0.12, 0.28);
        if (Array.isArray(fx.customB)) {
          mat.subSurface.tintColor = new Color3(
            clamp(fx.customB[0], 0, 1),
            clamp(fx.customB[1], 0, 1),
            clamp(fx.customB[2], 0, 1)
          );
        }
      }
    } else if (fx.customEnable === 3) {
      // SHADINGMODELID_ANISOTROPY (髪等)
      if (mat.anisotropy) {
        mat.anisotropy.isEnabled = true;
        mat.anisotropy.intensity = clamp(fx.customA * 0.85, 0.4, 0.85);
        mat.anisotropy.direction.set(0, 1);
      }
      if (mat.sheen) {
        mat.sheen.isEnabled = true;
        mat.sheen.intensity = 0.14;
        mat.sheen.roughness = 0.48;
      }
    } else if (fx.customEnable === 5) {
      // SHADINGMODELID_CLOTH
      if (mat.sheen) {
        mat.sheen.isEnabled = true;
        mat.sheen.intensity = clamp(fx.customA * 0.45, 0.15, 0.45);
      }
    } else if (fx.customEnable === 6) {
      // SHADINGMODELID_CLEAR_COAT
      if (mat.clearCoat) {
        mat.clearCoat.isEnabled = true;
        mat.clearCoat.intensity = clamp(fx.customA, 0.5, 1.0);
        mat.clearCoat.roughness = 0.1;
      }
    }

    // エナメル・高光沢パーツ（ブーツ・袖・スカート）は ClearCoat を維持してスタジオハイライトを際立たせる
    if (cat === "enamel" && mat.clearCoat) {
      mat.clearCoat.isEnabled = true;
      mat.clearCoat.intensity = 0.9;
      mat.clearCoat.roughness = 0.13;
    }

    if (mat.metadata) {
      mat.metadata.rayMmdFx = fxWrap.path;
    }
    appliedCount++;
  }

  // シャドウ受影状態を最新メタデータへ同期
  if (renderingManager && rootMesh) {
    renderingManager.enableReceiveShadows(rootMesh);
  }

  modelEntry.rayMmdResources = {
    emdPath: emdEntry.path,
    textures: createdTextures,
    blobUrls: createdBlobUrls
  };

  console.info(
    `[RayMMD] 適用完了 (${basename(emdEntry.path)}): 材質 ${appliedCount}件, 非表示 ${hiddenCount}件, normalフォルダ優先 ${normalPriorityCount}件`
  );

  return { appliedCount, hiddenCount, normalPriorityCount };
}

/**
 * モデルに適用された Ray-MMD リソースを解放する。
 */
export function disposeRayMmdResources(modelEntry) {
  const res = modelEntry?.rayMmdResources;
  if (!res) return;
  for (const tex of res.textures || []) {
    try {
      tex.dispose();
    } catch (_) {
      // ignore
    }
  }
  for (const url of res.blobUrls || []) {
    try {
      URL.revokeObjectURL(url);
    } catch (_) {
      // ignore
    }
  }
  modelEntry.rayMmdResources = null;
}
