import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PNG } from 'pngjs';
import {
  alphaBounds,
  assertSourcesExist,
  clamp,
  createEmpty,
  extractLayerAlpha,
  interpPiecewise,
  loadRequiredPng,
  smoothstep,
} from './rigkit/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(REPO_ROOT, '..');

const SRC_DIR = process.env.MINA_SRC_DIR || path.join(REPO_ROOT, 'assets-src', 'mina');
const OUT_DIR = process.env.MINA_OUT_DIR || path.join(REPO_ROOT, 'public', 'characters', 'mina');
const OUT_PARTS_DIR = path.join(OUT_DIR, 'parts');
const SANITY_PATH =
  process.env.MINA_SANITY_PATH || path.join(WORKSPACE_ROOT, 'scratch', 'mina_42layers_preview.png');
const EXPR_CHECK_PATH =
  process.env.MINA_EXPR_CHECK_PATH || path.join(WORKSPACE_ROOT, 'scratch', 'mina_42layers_expr_check.png');

const REQUIRED_SHEETS = [
  'sheet_back_hair.png',
  'sheet_hair_bangs.png',
  'sheet_hair_sides.png',
  'sheet_face_earless.png',
  'sheet_ears_only.png',
  'sheet_body_inner.png',
  'sheet_arms.png',
  'sheet_dress_silk.png',
  'sheet_dress_straps.png',
  'sheet_dress_lace.png',
  'sheet_features_neutral.png',
  'sheet_expr_alt.png',
  'sheet_mouth_pout_o.png',
];

const W = 864;
const H = 1152;
const MID_X = 436;
const PAD = 8;

assertSourcesExist(SRC_DIR, REQUIRED_SHEETS);

function loadNativeSheet(filename) {
  const raw = loadRequiredPng(SRC_DIR, filename, W, H);
  return extractLayerAlpha(raw, { mode: 'native', label: filename });
}

function copyRegion(src, filterFn) {
  const out = createEmpty(src.width, src.height);
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      const idx = (y * src.width + x) * 4;
      const a = src.data[idx + 3];
      if (a === 0) continue;
      const r = src.data[idx];
      const g = src.data[idx + 1];
      const b = src.data[idx + 2];
      const res = filterFn(x, y, r, g, b, a);
      if (res) {
        if (Array.isArray(res)) {
          out.data[idx] = res[0];
          out.data[idx + 1] = res[1];
          out.data[idx + 2] = res[2];
          out.data[idx + 3] = res[3];
        } else {
          out.data[idx] = r;
          out.data[idx + 1] = g;
          out.data[idx + 2] = b;
          out.data[idx + 3] = a;
        }
      }
    }
  }
  return out;
}

function alphaComposite(dst, src, dx = 0, dy = 0, opacity = 1) {
  const dw = dst.width;
  const dh = dst.height;
  for (let y = 0; y < src.height; y++) {
    const ty = Math.round(y + dy);
    if (ty < 0 || ty >= dh) continue;
    for (let x = 0; x < src.width; x++) {
      const tx = Math.round(x + dx);
      if (tx < 0 || tx >= dw) continue;
      const si = (y * src.width + x) * 4;
      const sa = (src.data[si + 3] / 255) * opacity;
      if (sa <= 0.001) continue;
      const di = (ty * dw + tx) * 4;
      const da = dst.data[di + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA > 0) {
        dst.data[di] = Math.round((src.data[si] * sa + dst.data[di] * da * (1 - sa)) / outA);
        dst.data[di + 1] = Math.round((src.data[si + 1] * sa + dst.data[di + 1] * da * (1 - sa)) / outA);
        dst.data[di + 2] = Math.round((src.data[si + 2] * sa + dst.data[di + 2] * da * (1 - sa)) / outA);
        dst.data[di + 3] = Math.round(outA * 255);
      }
    }
  }
}

/**
 * Clean the two minor defects on sheet_body_inner.png without generating new images:
 * 1) Trim the protruding shoulder-stump edges (y=247..330) so body_inner does not overlap arm_R/arm_L.
 * 2) Replace the exposed beige camisole top edge inside the V-neck (y=321..358) with clean chest skin
 *    sampled from y=318..320.
 */
function cleanBodyInner(src) {
  const out = copyRegion(src, () => true);

  // Sample clean chest skin reference row (average of y=318..320) per X column in [398..474]
  const skinRef = new Map();
  for (let x = 396; x <= 476; x++) {
    let sr = 0, sg = 0, sb = 0, cnt = 0;
    for (let sy = 317; sy <= 320; sy++) {
      const i = (sy * W + x) * 4;
      if (src.data[i + 3] > 200) {
        sr += src.data[i];
        sg += src.data[i + 1];
        sb += src.data[i + 2];
        cnt++;
      }
    }
    if (cnt > 0) {
      skinRef.set(x, [Math.round(sr / cnt), Math.round(sg / cnt), Math.round(sb / cnt)]);
    } else {
      skinRef.set(x, [252, 232, 218]);
    }
  }

  // Smooth chest skin across V-neck cone (y=321..358) so no camisole edge peeks out under lace_neckline
  for (let y = 321; y <= 358; y++) {
    const tY = (y - 321) / 37;
    const halfCone = Math.max(8, 38 - (y - 321) * 0.9);
    for (let x = 396; x <= 476; x++) {
      const dist = Math.abs(x - MID_X);
      if (dist > halfCone + 2) continue;
      const i = (y * W + x) * 4;
      if (out.data[i + 3] < 20) continue;

      const [refR, refG, refB] = skinRef.get(x);
      // Average with bright surrounding skin so cleavage shadow fades smoothly downward
      const [brightR, brightG, brightB] = [251, 231, 217];
      const shadowFade = clamp(1 - tY * 0.72, 0.28, 1);
      const targetR = Math.round(brightR * (1 - shadowFade) + refR * shadowFade);
      const targetG = Math.round(brightG * (1 - shadowFade) + refG * shadowFade);
      const targetB = Math.round(brightB * (1 - shadowFade) + refB * shadowFade);

      const edgeW = 1 - smoothstep(halfCone - 2, halfCone + 2, dist);
      const topW = smoothstep(320, 323, y);
      const w = edgeW * topW;
      out.data[i] = Math.round(out.data[i] * (1 - w) + targetR * w);
      out.data[i + 1] = Math.round(out.data[i + 1] * (1 - w) + targetG * w);
      out.data[i + 2] = Math.round(out.data[i + 2] * (1 - w) + targetB * w);
    }
  }

  // Trim protruding shoulder-stump overlaps along the armpit curve
  const leftCutPts = [
    [247, 368],
    [295, 367],
    [300, 364],
    [305, 361],
    [310, 358],
    [315, 356],
    [320, 354],
    [325, 352],
    [332, 349],
  ];
  const rightCutPts = [
    [247, 500],
    [295, 501],
    [300, 504],
    [305, 507],
    [310, 509],
    [315, 511],
    [320, 513],
    [325, 515],
    [332, 518],
  ];

  for (let y = 246; y <= 334; y++) {
    const lCut = interpPiecewise(y, leftCutPts);
    const rCut = interpPiecewise(y, rightCutPts);
    const topFade = y >= 328 ? smoothstep(334, 328, y) : 1;
    for (let x = 320; x <= 545; x++) {
      const i = (y * W + x) * 4;
      if (out.data[i + 3] === 0) continue;
      if (x < lCut + 1.5) {
        const keep = smoothstep(lCut - 1.5, lCut + 1.5, x);
        const factor = 1 - topFade * (1 - keep);
        out.data[i + 3] = Math.round(out.data[i + 3] * factor);
      } else if (x > rCut - 1.5) {
        const keep = 1 - smoothstep(rCut - 1.5, rCut + 1.5, x);
        const factor = 1 - topFade * (1 - keep);
        out.data[i + 3] = Math.round(out.data[i + 3] * factor);
      }
    }
  }

  return out;
}

/**
 * Split one eye of MinA's dark-brown/charcoal iris style into 7 Live2D micro-layers:
 * sclera, iris, highlight_main, highlight_sub, lashes_lower, lashes_upper, crease.
 */
function splitMinaEye(feat, side) {
  const isRight = side === 'R';
  const xMin = isRight ? 378 : 446;
  const xMax = isRight ? 424 : 492;
  const yMin = 128;
  const yMax = 160;

  // Empirically verified iris center & radii on sheet_features_neutral.png (864x1152)
  const cx = isRight ? 407.0 : 463.5;
  const cy = isRight ? 148.0 : 147.8;
  const rx = isRight ? 8.4 : 7.8;
  const ry = isRight ? 8.8 : 8.6;

  const scleraPng = createEmpty(W, H);
  const irisPng = createEmpty(W, H);
  const hlMainPng = createEmpty(W, H);
  const hlSubPng = createEmpty(W, H);
  const lashesUpperPng = createEmpty(W, H);
  const lashesLowerPng = createEmpty(W, H);
  const creasePng = createEmpty(W, H);

  const isInterior = new Uint8Array(W * H);

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const i = (y * W + x) * 4;
      const r = feat.data[i];
      const g = feat.data[i + 1];
      const b = feat.data[i + 2];
      const a = feat.data[i + 3];
      if (a < 15) continue;

      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const dIris = Math.hypot(dx, dy);

      // 1) Double-eyelid crease sits in the top arc (y <= 132, plus inner-corner taper)
      const innerCornerWing = isRight
        ? x >= 412 && y <= 135
        : x <= 457 && y <= 135;
      const outerCreaseTip = isRight
        ? x <= 399 && y <= 132
        : x >= 471 && y <= 132;
      if (y <= 132 || innerCornerWing || outerCreaseTip) {
        creasePng.data[i] = r;
        creasePng.data[i + 1] = g;
        creasePng.data[i + 2] = b;
        creasePng.data[i + 3] = a;
        continue;
      }

      // 2) Lower lashes sit below the bottom iris edge
      const isLowerLash = isRight
        ? y >= 158 || (y === 157 && x <= 406) || (y >= 156 && x <= 398)
        : y >= 157 || (y === 156 && x >= 467);
      if (isLowerLash) {
        lashesLowerPng.data[i] = r;
        lashesLowerPng.data[i + 1] = g;
        lashesLowerPng.data[i + 2] = b;
        lashesLowerPng.data[i + 3] = a;
        continue;
      }

      // 3) Upper lashes: top curved lash band + outer wings
      const inUpperLashBand = y <= 139;
      const inUpperArc = y <= 144 && (dIris > 0.92 || y <= 140) && lum < 120;
      const isOuterWing = isRight ? x <= 393 && lum < 190 : x >= 476 && lum < 190;
      const isInnerCornerDark = isRight ? x >= 420 && lum < 150 : x <= 450 && lum < 150;
      if (inUpperLashBand || inUpperArc || isOuterWing || isInnerCornerDark) {
        lashesUpperPng.data[i] = r;
        lashesUpperPng.data[i + 1] = g;
        lashesUpperPng.data[i + 2] = b;
        lashesUpperPng.data[i + 3] = a;
        continue;
      }

      // 4) Remaining pixels belong to eye interior (sclera, iris, highlights)
      isInterior[y * W + x] = 1;
    }
  }

  // Fill continuous sclera across interior columns so gaze shifts never expose holes
  const colTop = new Int32Array(W).fill(9999);
  const colBot = new Int32Array(W).fill(-1);
  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      if (isInterior[y * W + x]) {
        if (y < colTop[x]) colTop[x] = y;
        if (y > colBot[x]) colBot[x] = y;
      }
    }
  }
  for (let x = xMin; x <= xMax; x++) {
    if (colBot[x] < colTop[x]) continue;
    const topY = Math.max(yMin, colTop[x] - 2);
    const botY = Math.min(yMax, colBot[x] + 1);
    const span = Math.max(1, botY - topY);
    for (let y = topY; y <= botY; y++) {
      const t = (y - topY) / span;
      const shadow = Math.max(0, 1 - t / 0.36);
      const i = (y * W + x) * 4;
      scleraPng.data[i] = Math.round(248 - shadow * 26);
      scleraPng.data[i + 1] = Math.round(248 - shadow * 24);
      scleraPng.data[i + 2] = Math.round(246 - shadow * 22);
      scleraPng.data[i + 3] = y === topY ? 205 : y === botY ? 215 : 255;
    }
  }

  // Extract iris + main highlight + sub highlight
  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      if (!isInterior[y * W + x]) continue;
      const i = (y * W + x) * 4;
      const r = feat.data[i];
      const g = feat.data[i + 1];
      const b = feat.data[i + 2];
      const a = feat.data[i + 3];
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const d = Math.hypot(dx, dy);
      if (d > 1.05) continue;

      const edgeFade = d < 0.90 ? 1 : clamp((1.05 - d) / 0.15, 0, 1);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      // Main highlight: bright upper white dot strictly inside iris
      const inMainZone = isRight
        ? x >= 399 && x <= 405 && y >= 140 && y <= 145
        : x >= 458 && x <= 464 && y >= 140 && y <= 145;
      const isMainHighlight = inMainZone && lum > 175;

      // Sub highlight: luminous warm grey-brown lower crescent inside iris
      const isSubHighlight =
        !isMainHighlight &&
        d < 0.86 &&
        y >= cy + 2.5 &&
        lum >= 100 &&
        lum <= 210;

      if (isMainHighlight) {
        hlMainPng.data[i] = r;
        hlMainPng.data[i + 1] = g;
        hlMainPng.data[i + 2] = b;
        hlMainPng.data[i + 3] = Math.round(a * edgeFade);
        // Backfill dark charcoal-brown iris behind highlight
        irisPng.data[i] = 28;
        irisPng.data[i + 1] = 25;
        irisPng.data[i + 2] = 26;
        irisPng.data[i + 3] = Math.round(a * edgeFade);
      } else if (isSubHighlight) {
        hlSubPng.data[i] = r;
        hlSubPng.data[i + 1] = g;
        hlSubPng.data[i + 2] = b;
        hlSubPng.data[i + 3] = Math.round(a * 0.82 * edgeFade);
        // Backfill mid-dark iris behind sub-highlight
        irisPng.data[i] = Math.round(r * 0.55 + 32 * 0.45);
        irisPng.data[i + 1] = Math.round(g * 0.55 + 28 * 0.45);
        irisPng.data[i + 2] = Math.round(b * 0.55 + 28 * 0.45);
        irisPng.data[i + 3] = Math.round(a * edgeFade);
      } else {
        // Keep true dark iris pixels; avoid pulling white sclera bleed into iris rim
        if (lum > 185 && d > 0.84) continue;
        irisPng.data[i] = r;
        irisPng.data[i + 1] = g;
        irisPng.data[i + 2] = b;
        irisPng.data[i + 3] = Math.round(a * edgeFade);
      }
    }
  }

  return {
    scleraPng,
    irisPng,
    hlMainPng,
    hlSubPng,
    lashesUpperPng,
    lashesLowerPng,
    creasePng,
    center: [Number(cx.toFixed(1)), Number(cy.toFixed(1))],
  };
}

function buildNeckShadow(bodyInnerPng) {
  const neckShadow = createEmpty(W, H);
  const ncx = MID_X;
  const ncy = 224;
  const nrx = 24;
  const nry = 14;
  for (let y = ncy - 18; y <= ncy + 18; y++) {
    for (let x = ncx - 28; x <= ncx + 28; x++) {
      const bi = (y * W + x) * 4;
      if (bodyInnerPng.data[bi + 3] < 120 || bodyInnerPng.data[bi] < 150) continue;
      const d = Math.hypot((x - ncx) / nrx, (y - ncy) / nry);
      if (d < 1.0) {
        const falloff = Math.pow(1 - d, 1.55);
        neckShadow.data[bi] = 148;
        neckShadow.data[bi + 1] = 112;
        neckShadow.data[bi + 2] = 112;
        neckShadow.data[bi + 3] = Math.round(falloff * 115);
      }
    }
  }
  return neckShadow;
}

function cropAndSave(png, id, pad = PAD) {
  const b = alphaBounds(png, 6);
  if (!b) {
    throw new Error(`Extracted part "${id}" is completely empty!`);
  }
  const x0 = Math.max(0, b.minX - pad);
  const y0 = Math.max(0, b.minY - pad);
  const x1 = Math.min(W - 1, b.maxX + pad);
  const y1 = Math.min(H - 1, b.maxY + pad);
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const cropped = new PNG({ width: cw, height: ch });
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const si = ((y0 + y) * W + (x0 + x)) * 4;
      const di = (y * cw + x) * 4;
      cropped.data[di] = png.data[si];
      cropped.data[di + 1] = png.data[si + 1];
      cropped.data[di + 2] = png.data[si + 2];
      cropped.data[di + 3] = png.data[si + 3];
    }
  }
  fs.writeFileSync(path.join(OUT_PARTS_DIR, `${id}.png`), PNG.sync.write(cropped));
  return {
    src: `./characters/mina/parts/${id}.png`,
    bounds: { x: x0, y: y0, w: cw, h: ch },
    rawBox: { x: b.minX, y: b.minY, w: b.maxX - b.minX + 1, h: b.maxY - b.minY + 1 },
  };
}

/**
 * Split the open A-mouth region of sheet_expr_alt.png into 4 Live2D micro-layers:
 * mouth_cavity (stencil mask backfilled behind teeth/tongue), mouth_tongue, mouth_teeth, mouth_lip_open.
 */
function splitMinaOpenMouth(exprSheet) {
  const xMin = 415;
  const xMax = 456;
  const yMin = 178;
  const yMax = 202; // Excludes isolated 4px stray speck below mouth at y=204..205

  const cavityPng = createEmpty(W, H);
  const tonguePng = createEmpty(W, H);
  const teethPng = createEmpty(W, H);
  const lipOpenPng = createEmpty(W, H);

  const isForeground = (x, y) => {
    if (x < xMin || x > xMax || y < yMin || y > yMax) return false;
    return exprSheet.data[(y * W + x) * 4 + 3] > 20;
  };

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const i = (y * W + x) * 4;
      const a = exprSheet.data[i + 3];
      if (a <= 12) continue;

      const r = exprSheet.data[i];
      const g = exprSheet.data[i + 1];
      const b = exprSheet.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      // Measure 4-neighbor distance (1 or 2) from transparent exterior
      const near1 = !isForeground(x - 1, y) || !isForeground(x + 1, y) || !isForeground(x, y - 1) || !isForeground(x, y + 1);
      const near2 =
        near1 ||
        !isForeground(x - 2, y) ||
        !isForeground(x + 2, y) ||
        !isForeground(x, y - 2) ||
        !isForeground(x, y + 2);

      const isTeeth = y <= 186 && r > 140 && g > 130 && b > 130 && Math.abs(r - b) < 35;
      const isTongue = y >= 188 && r >= 145 && r - b >= 22;

      // 1) Upper teeth (soft edge against cavity)
      if (isTeeth) {
        const w = clamp((lum - 125) / 80, 0, 1);
        teethPng.data[i] = r;
        teethPng.data[i + 1] = g;
        teethPng.data[i + 2] = b;
        teethPng.data[i + 3] = Math.round(a * w);
      }

      // 2) Pink tongue (soft edge against cavity)
      if (isTongue && !near1) {
        const w = clamp((r - b - 20) / 30, 0, 1);
        tonguePng.data[i] = r;
        tonguePng.data[i + 1] = g;
        tonguePng.data[i + 2] = b;
        tonguePng.data[i + 3] = Math.round(a * w);
      }

      // 3) Outer lip outline (perimeter ring around the mouth silhouette)
      if (near2 && !isTeeth && !(isTongue && !near1)) {
        lipOpenPng.data[i] = r;
        lipOpenPng.data[i + 1] = g;
        lipOpenPng.data[i + 2] = b;
        lipOpenPng.data[i + 3] = a;
      }

      // 4) Full mouth cavity mask (backfilled behind teeth & tongue so stencil never leaves gaps)
      if (isTeeth || isTongue) {
        cavityPng.data[i] = 109;
        cavityPng.data[i + 1] = 62;
        cavityPng.data[i + 2] = 62;
        cavityPng.data[i + 3] = a;
      } else {
        cavityPng.data[i] = r;
        cavityPng.data[i + 1] = g;
        cavityPng.data[i + 2] = b;
        cavityPng.data[i + 3] = a;
      }
    }
  }

  return { cavityPng, tonguePng, teethPng, lipOpenPng };
}

console.log('Loading 13 native RGBA sheets from', SRC_DIR);
const sheetBackHair = loadNativeSheet('sheet_back_hair.png');
const sheetHairBangs = loadNativeSheet('sheet_hair_bangs.png');
const sheetHairSides = loadNativeSheet('sheet_hair_sides.png');
const sheetFaceEarless = loadNativeSheet('sheet_face_earless.png');
const sheetEarsOnly = loadNativeSheet('sheet_ears_only.png');
const sheetBodyInnerRaw = loadNativeSheet('sheet_body_inner.png');
const sheetArms = loadNativeSheet('sheet_arms.png');
const sheetDressSilk = loadNativeSheet('sheet_dress_silk.png');
const sheetDressStraps = loadNativeSheet('sheet_dress_straps.png');
const sheetDressLace = loadNativeSheet('sheet_dress_lace.png');
const sheetFeatures = loadNativeSheet('sheet_features_neutral.png');
const sheetExprAlt = loadNativeSheet('sheet_expr_alt.png');
const sheetMouthPout = loadNativeSheet('sheet_mouth_pout_o.png');

// Clean body_inner defects (V-neck beige camisole + shoulder overlap onto arms)
const bodyInner = cleanBodyInner(sheetBodyInnerRaw);
const neckShadow = buildNeckShadow(bodyInner);

// Split symmetrical pairs at MID_X = 436
const armR = copyRegion(sheetArms, (x) => x < MID_X);
const armL = copyRegion(sheetArms, (x) => x >= MID_X);
const strapR = copyRegion(sheetDressStraps, (x) => x < MID_X);
const strapL = copyRegion(sheetDressStraps, (x) => x >= MID_X);
const earR = copyRegion(sheetEarsOnly, (x) => x < MID_X);
const earL = copyRegion(sheetEarsOnly, (x) => x >= MID_X);
const hairSideR = copyRegion(sheetHairSides, (x) => x < MID_X);
const hairSideL = copyRegion(sheetHairSides, (x) => x >= MID_X);

// Split dress silk at waist y = 430 (with 6px tuck overlap on skirt_dress behind bodice_dress)
const skirtDress = copyRegion(sheetDressSilk, (_x, y) => y >= 426);
const bodiceDress = copyRegion(sheetDressSilk, (_x, y, r, g, b, a) => {
  if (y > 433) return false;
  if (y >= 430) {
    const fade = 1 - smoothstep(430, 433, y);
    return [r, g, b, Math.round(a * fade)];
  }
  return true;
});

// Split dress lace into neckline (y < 500) and hem (y >= 500)
const laceNeckline = copyRegion(sheetDressLace, (_x, y) => y < 500);
const laceHem = copyRegion(sheetDressLace, (_x, y) => y >= 500);

// Split facial features from sheet_features_neutral.png
const browR = copyRegion(sheetFeatures, (x, y) => y <= 128 && x < MID_X);
const browL = copyRegion(sheetFeatures, (x, y) => y <= 128 && x >= MID_X);
const nose = copyRegion(sheetFeatures, (x, y) => y >= 165 && y <= 182 && x >= 425 && x <= 447);
const mouthClosed = copyRegion(sheetFeatures, (_x, y) => y >= 183 && y <= 202);
const eyeR = splitMinaEye(sheetFeatures, 'R');
const eyeL = splitMinaEye(sheetFeatures, 'L');

// Split alternate expressions from sheet_expr_alt.png and sheet_mouth_pout_o.png
const eyeRClosed = copyRegion(sheetExprAlt, (x, y) => y < 168 && x < MID_X);
const eyeLClosed = copyRegion(sheetExprAlt, (x, y) => y < 168 && x >= MID_X);
const openMouth = splitMinaOpenMouth(sheetExprAlt);
const mouthPout = copyRegion(sheetMouthPout, (x, y) => x >= 415 && x <= 456 && y >= 175 && y <= 210);

// Prepare output directories cleanly (only public/characters/mina/parts)
fs.mkdirSync(OUT_PARTS_DIR, { recursive: true });
for (const f of fs.readdirSync(OUT_PARTS_DIR)) {
  if (f.endsWith('.png')) fs.unlinkSync(path.join(OUT_PARTS_DIR, f));
}

// Save all 42 real parts with pad = 8px
const partTextures = {
  back_hair: sheetBackHair,
  arm_R: armR,
  arm_L: armL,
  body_inner: bodyInner,
  neck_shadow: neckShadow,
  skirt_dress: skirtDress,
  lace_hem: laceHem,
  bodice_dress: bodiceDress,
  strap_R: strapR,
  strap_L: strapL,
  lace_neckline: laceNeckline,
  ear_R: earR,
  ear_L: earL,
  face_base: sheetFaceEarless,
  nose,
  eye_R_sclera: eyeR.scleraPng,
  eye_L_sclera: eyeL.scleraPng,
  eye_R_iris: eyeR.irisPng,
  eye_L_iris: eyeL.irisPng,
  eye_R_highlight_sub: eyeR.hlSubPng,
  eye_L_highlight_sub: eyeL.hlSubPng,
  eye_R_highlight_main: eyeR.hlMainPng,
  eye_L_highlight_main: eyeL.hlMainPng,
  eye_R_lashes_lower: eyeR.lashesLowerPng,
  eye_L_lashes_lower: eyeL.lashesLowerPng,
  eye_R_lashes_upper: eyeR.lashesUpperPng,
  eye_L_lashes_upper: eyeL.lashesUpperPng,
  eye_R_crease: eyeR.creasePng,
  eye_L_crease: eyeL.creasePng,
  eye_R_closed: eyeRClosed,
  eye_L_closed: eyeLClosed,
  mouth_cavity: openMouth.cavityPng,
  mouth_tongue: openMouth.tonguePng,
  mouth_teeth: openMouth.teethPng,
  mouth_lip_open: openMouth.lipOpenPng,
  mouth_pout: mouthPout,
  mouth_closed: mouthClosed,
  brow_R: browR,
  brow_L: browL,
  hair_side_R: hairSideR,
  hair_side_L: hairSideL,
  hair_bangs: sheetHairBangs,
};

const saved = {};
for (const [id, png] of Object.entries(partTextures)) {
  saved[id] = cropAndSave(png, id, PAD);
}

const mouthBox = saved.mouth_closed.rawBox;
const mouthCenter = [
  Number((mouthBox.x + mouthBox.w / 2).toFixed(1)),
  Number((mouthBox.y + mouthBox.h / 2).toFixed(1)),
];
const headPivot = [MID_X, 214.0];
const neckPivot = [MID_X, 246.0];

// Complete 42-layer MinA table zIndex assignments
const parts = [
  { id: 'back_hair', name: 'Back Hair', nameZh: '波浪黑长后发', group: 'hair', zIndex: 0, pivot: [MID_X, 110], meshCols: 16, meshRows: 14, ...saved.back_hair },
  { id: 'arm_R', name: 'Right Arm', nameZh: '右臂与手', group: 'body', zIndex: 1, pivot: [355, 265], meshCols: 10, meshRows: 14, ...saved.arm_R },
  { id: 'arm_L', name: 'Left Arm', nameZh: '左臂与手', group: 'body', zIndex: 2, pivot: [515, 265], meshCols: 10, meshRows: 14, ...saved.arm_L },
  { id: 'body_inner', name: 'Body, Neck & Bare Legs', nameZh: '内搭躯干、颈部与双腿', group: 'body', zIndex: 3, pivot: neckPivot, meshCols: 16, meshRows: 36, ...saved.body_inner },
  { id: 'neck_shadow', name: 'Dynamic Chin Shadow', nameZh: '动态下颌颈影', group: 'body', zIndex: 4, pivot: [MID_X, 224], meshCols: 6, meshRows: 4, clipBy: 'body_inner', ...saved.neck_shadow },
  { id: 'skirt_dress', name: 'Silk Dress Skirt', nameZh: '黑丝滑裙摆', group: 'body', zIndex: 5, pivot: [MID_X, 430], meshCols: 16, meshRows: 14, ...saved.skirt_dress },
  { id: 'lace_hem', name: 'Hem Lace Trim', nameZh: '裙摆蕾丝花边', group: 'body', zIndex: 6, pivot: [MID_X, 430], meshCols: 14, meshRows: 6, ...saved.lace_hem },
  { id: 'bodice_dress', name: 'Silk Dress Bodice', nameZh: '黑丝滑吊带胸衣', group: 'body', zIndex: 7, pivot: [MID_X, 340], meshCols: 14, meshRows: 12, ...saved.bodice_dress },
  { id: 'strap_R', name: 'Right Dress Strap', nameZh: '右肩细吊带', group: 'accessory', zIndex: 8, pivot: [366, 250], meshCols: 4, meshRows: 12, ...saved.strap_R },
  { id: 'strap_L', name: 'Left Dress Strap', nameZh: '左肩细吊带', group: 'accessory', zIndex: 9, pivot: [503, 250], meshCols: 4, meshRows: 12, ...saved.strap_L },
  { id: 'lace_neckline', name: 'V-Neck Lace Trim', nameZh: 'V领蕾丝花边', group: 'body', zIndex: 10, pivot: [MID_X, 330], meshCols: 10, meshRows: 6, ...saved.lace_neckline },
  { id: 'ear_R', name: 'Right Ear', nameZh: '右耳（反视差景深）', group: 'head', zIndex: 11, pivot: [386, 161], meshCols: 4, meshRows: 4, ...saved.ear_R },
  { id: 'ear_L', name: 'Left Ear', nameZh: '左耳（反视差景深）', group: 'head', zIndex: 12, pivot: [485, 161], meshCols: 4, meshRows: 4, ...saved.ear_L },
  { id: 'face_base', name: 'Earless Face (Freckles)', nameZh: '无耳脸部底模（雀斑）', group: 'head', zIndex: 13, pivot: headPivot, meshCols: 14, meshRows: 14, ...saved.face_base },
  { id: 'nose', name: 'Nose Tip', nameZh: '鼻尖（高景深视差）', group: 'face', zIndex: 14, pivot: [434, 173], meshCols: 2, meshRows: 2, ...saved.nose },
  { id: 'eye_R_sclera', name: 'Right Sclera (Mask)', nameZh: '右眼眼白（蒙版）', group: 'face', zIndex: 15, pivot: eyeR.center, meshCols: 8, meshRows: 4, ...saved.eye_R_sclera },
  { id: 'eye_L_sclera', name: 'Left Sclera (Mask)', nameZh: '左眼眼白（蒙版）', group: 'face', zIndex: 16, pivot: eyeL.center, meshCols: 8, meshRows: 4, ...saved.eye_L_sclera },
  { id: 'eye_R_iris', name: 'Right Iris (Jelly)', nameZh: '右眼虹膜（果冻物理）', group: 'face', zIndex: 17, pivot: eyeR.center, meshCols: 6, meshRows: 6, clipBy: 'eye_R_sclera', ...saved.eye_R_iris },
  { id: 'eye_L_iris', name: 'Left Iris (Jelly)', nameZh: '左眼虹膜（果冻物理）', group: 'face', zIndex: 18, pivot: eyeL.center, meshCols: 6, meshRows: 6, clipBy: 'eye_L_sclera', ...saved.eye_L_iris },
  { id: 'eye_R_highlight_sub', name: 'Right Sub-Highlight', nameZh: '右眼次高光', group: 'face', zIndex: 19, pivot: eyeR.center, meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera', ...saved.eye_R_highlight_sub },
  { id: 'eye_L_highlight_sub', name: 'Left Sub-Highlight', nameZh: '左眼次高光', group: 'face', zIndex: 20, pivot: eyeL.center, meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera', ...saved.eye_L_highlight_sub },
  { id: 'eye_R_highlight_main', name: 'Right Main Highlight', nameZh: '右眼主高光', group: 'face', zIndex: 21, pivot: eyeR.center, meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera', ...saved.eye_R_highlight_main },
  { id: 'eye_L_highlight_main', name: 'Left Main Highlight', nameZh: '左眼主高光', group: 'face', zIndex: 22, pivot: eyeL.center, meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera', ...saved.eye_L_highlight_main },
  { id: 'eye_R_lashes_lower', name: 'Right Lower Lash', nameZh: '右眼下睫毛', group: 'face', zIndex: 23, pivot: eyeR.center, meshCols: 6, meshRows: 2, ...saved.eye_R_lashes_lower },
  { id: 'eye_L_lashes_lower', name: 'Left Lower Lash', nameZh: '左眼下睫毛', group: 'face', zIndex: 24, pivot: eyeL.center, meshCols: 6, meshRows: 2, ...saved.eye_L_lashes_lower },
  { id: 'eye_R_lashes_upper', name: 'Right Upper Lash', nameZh: '右眼上睫毛', group: 'face', zIndex: 25, pivot: eyeR.center, meshCols: 8, meshRows: 4, ...saved.eye_R_lashes_upper },
  { id: 'eye_L_lashes_upper', name: 'Left Upper Lash', nameZh: '左眼上睫毛', group: 'face', zIndex: 26, pivot: eyeL.center, meshCols: 8, meshRows: 4, ...saved.eye_L_lashes_upper },
  { id: 'eye_R_crease', name: 'Right Double Eyelid', nameZh: '右眼双眼皮褶皱', group: 'face', zIndex: 27, pivot: eyeR.center, meshCols: 6, meshRows: 2, ...saved.eye_R_crease },
  { id: 'eye_L_crease', name: 'Left Double Eyelid', nameZh: '左眼双眼皮褶皱', group: 'face', zIndex: 28, pivot: eyeL.center, meshCols: 6, meshRows: 2, ...saved.eye_L_crease },
  { id: 'eye_R_closed', name: 'Right Closed Smile', nameZh: '右眼微笑闭眼', group: 'face', zIndex: 29, pivot: eyeR.center, meshCols: 8, meshRows: 4, ...saved.eye_R_closed },
  { id: 'eye_L_closed', name: 'Left Closed Smile', nameZh: '左眼微笑闭眼', group: 'face', zIndex: 30, pivot: eyeL.center, meshCols: 8, meshRows: 4, ...saved.eye_L_closed },
  { id: 'mouth_cavity', name: 'Mouth Cavity (Mask)', nameZh: '口腔内壁（蒙版）', group: 'face', zIndex: 31, pivot: mouthCenter, meshCols: 8, meshRows: 6, ...saved.mouth_cavity },
  { id: 'mouth_tongue', name: 'Mouth Tongue', nameZh: '舌头（蒙版裁剪）', group: 'face', zIndex: 32, pivot: mouthCenter, meshCols: 8, meshRows: 4, clipBy: 'mouth_cavity', ...saved.mouth_tongue },
  { id: 'mouth_teeth', name: 'Upper Teeth', nameZh: '上排牙齿（蒙版裁剪）', group: 'face', zIndex: 33, pivot: mouthCenter, meshCols: 8, meshRows: 4, clipBy: 'mouth_cavity', ...saved.mouth_teeth },
  { id: 'mouth_lip_open', name: 'Open Lip Outline', nameZh: '张口唇线（A/I/E）', group: 'face', zIndex: 34, pivot: mouthCenter, meshCols: 8, meshRows: 6, ...saved.mouth_lip_open },
  { id: 'mouth_pout', name: 'Rounded Pout O/U', nameZh: '嘟嘴圆唇（O/U 专用）', group: 'face', zIndex: 35, pivot: mouthCenter, meshCols: 8, meshRows: 6, ...saved.mouth_pout },
  { id: 'mouth_closed', name: 'Closed Lip Line', nameZh: '闭口微笑唇线', group: 'face', zIndex: 36, pivot: mouthCenter, meshCols: 8, meshRows: 4, ...saved.mouth_closed },
  { id: 'brow_R', name: 'Right Eyebrow', nameZh: '右眉毛', group: 'face', zIndex: 37, pivot: [400, 122], meshCols: 8, meshRows: 2, ...saved.brow_R },
  { id: 'brow_L', name: 'Left Eyebrow', nameZh: '左眉毛', group: 'face', zIndex: 38, pivot: [468, 122], meshCols: 8, meshRows: 2, ...saved.brow_L },
  { id: 'hair_side_R', name: 'Right Side Hair', nameZh: '右侧发', group: 'hair', zIndex: 39, pivot: [380, 130], meshCols: 10, meshRows: 14, ...saved.hair_side_R },
  { id: 'hair_side_L', name: 'Left Side Hair', nameZh: '左侧发', group: 'hair', zIndex: 40, pivot: [492, 130], meshCols: 10, meshRows: 14, ...saved.hair_side_L },
  { id: 'hair_bangs', name: 'Front Bangs & Crown', nameZh: '前刘海与头顶发冠', group: 'hair', zIndex: 41, pivot: [MID_X, 70], meshCols: 14, meshRows: 12, ...saved.hair_bangs },
].map(({ rawBox, ...rest }) => ({
  ...rest,
  visible: true,
  opacity: 1,
}));

const rigManifest = {
  schema: 2,
  modelName: 'MinA · 42-Layer Rig (v2)',
  version: '1.0.0-42layers',
  canvasWidth: W,
  canvasHeight: H,
  headPivot,
  neckPivot,
  eyeLCenter: eyeL.center,
  eyeRCenter: eyeR.center,
  mouthCenter,
  bust: {
    left: [468, 355],
    right: [402, 355],
    radius: [36, 36],
    amount: 0.45,
  },
  notes: 'Complete 42-layer rig extracted from 13 native RGBA sheets in assets-src/mina/.',
  parts,
};

fs.writeFileSync(path.join(OUT_DIR, 'rig.json'), JSON.stringify(rigManifest, null, 2));

// Save avatar.png from face_base crop (or master head crop) for pack portrait badge
const avatarSrc = PNG.sync.read(fs.readFileSync(path.join(OUT_PARTS_DIR, 'face_base.png')));
fs.writeFileSync(path.join(OUT_DIR, 'avatar.png'), PNG.sync.write(avatarSrc));

// Render 42-layer sanity composite in exact zIndex order onto dark slate background
const comp = createEmpty(W, H);
for (let i = 0; i < comp.data.length; i += 4) {
  comp.data[i] = 20;
  comp.data[i + 1] = 26;
  comp.data[i + 2] = 42;
  comp.data[i + 3] = 255;
}
const sortedParts = [...parts].sort((a, b) => a.zIndex - b.zIndex);
for (const p of sortedParts) {
  const img = PNG.sync.read(fs.readFileSync(path.join(OUT_PARTS_DIR, `${p.id}.png`)));
  alphaComposite(comp, img, p.bounds.x, p.bounds.y, p.opacity);
}
fs.mkdirSync(path.dirname(SANITY_PATH), { recursive: true });
fs.writeFileSync(SANITY_PATH, PNG.sync.write(comp));

// Render 3-panel zoomed facial expression sanity check (Neutral / Closed+OpenA / Open+PoutO)
function renderExpressionPanel(skipSet) {
  const panelW = 192;
  const panelH = 192;
  const xOff = 340;
  const yOff = 60;
  const full = createEmpty(W, H);
  for (let i = 0; i < full.data.length; i += 4) {
    full.data[i] = 240;
    full.data[i + 1] = 242;
    full.data[i + 2] = 248;
    full.data[i + 3] = 255;
  }
  for (const p of sortedParts) {
    if (skipSet.has(p.id)) continue;
    const img = PNG.sync.read(fs.readFileSync(path.join(OUT_PARTS_DIR, `${p.id}.png`)));
    alphaComposite(full, img, p.bounds.x, p.bounds.y, p.opacity);
  }
  const scale = 2;
  const crop = new PNG({ width: panelW * scale, height: panelH * scale });
  for (let y = 0; y < panelH; y++) {
    for (let x = 0; x < panelW; x++) {
      const si = ((yOff + y) * W + (xOff + x)) * 4;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const di = ((y * scale + sy) * crop.width + (x * scale + sx)) * 4;
          crop.data[di] = full.data[si];
          crop.data[di + 1] = full.data[si + 1];
          crop.data[di + 2] = full.data[si + 2];
          crop.data[di + 3] = full.data[si + 3];
        }
      }
    }
  }
  return crop;
}

const openEyeIds = [
  'eye_R_sclera', 'eye_L_sclera', 'eye_R_iris', 'eye_L_iris',
  'eye_R_highlight_sub', 'eye_L_highlight_sub', 'eye_R_highlight_main', 'eye_L_highlight_main',
  'eye_R_lashes_lower', 'eye_L_lashes_lower', 'eye_R_lashes_upper', 'eye_L_lashes_upper',
  'eye_R_crease', 'eye_L_crease',
];
const closedEyeIds = ['eye_R_closed', 'eye_L_closed'];
const openMouthIds = ['mouth_cavity', 'mouth_tongue', 'mouth_teeth', 'mouth_lip_open'];

const pNeutral = renderExpressionPanel(new Set([...closedEyeIds, ...openMouthIds, 'mouth_pout']));
const pBlinkOpen = renderExpressionPanel(new Set([...openEyeIds, 'mouth_pout', 'mouth_closed']));
const pOpenPout = renderExpressionPanel(new Set([...closedEyeIds, ...openMouthIds, 'mouth_closed']));

const exprCheck = createEmpty(pNeutral.width * 3, pNeutral.height);
alphaComposite(exprCheck, pNeutral, 0, 0, 1);
alphaComposite(exprCheck, pBlinkOpen, pNeutral.width, 0, 1);
alphaComposite(exprCheck, pOpenPout, pNeutral.width * 2, 0, 1);
fs.writeFileSync(EXPR_CHECK_PATH, PNG.sync.write(exprCheck));

console.log(`Exported ${parts.length}/42 parts + rig.json to ${OUT_DIR}`);
console.log(`Wrote 42-layer sanity composite to ${SANITY_PATH}`);
console.log(`Wrote 3-expression face sanity check to ${EXPR_CHECK_PATH}`);
