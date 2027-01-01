#!/usr/bin/env node
/**
 * zcode-shopshots — zero-dependency MCP stdio server for e-commerce product shot sets.
 *
 * This plugin does NOT call any image API. It owns the shot recipe library and the
 * orchestration: it turns a product profile into a reviewed shot plan and a list of
 * final prompts, gating everything that would be printed on an image (facts only,
 * banned-word scan, character caps). The actual generation is done by zcode-imager's
 * edit_image / generate_image(s), which the Agent calls with the prompts produced here.
 *
 * ZCode plugin-host contract: ES module exporting main(); stdout carries JSON-RPC only.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_NAME = 'zcode-shopshots';
const SERVER_VERSION = '0.1.1';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** zcode-imager's generate_images accepts at most this many prompts per call. */
const IMAGER_BATCH_LIMIT = 10;
/** Placeholder the Agent replaces with the path returned by the base-image call. */
const BASE_IMAGE_PLACEHOLDER = '<base_image_path>';

// ---------------------------------------------------------------------------
// Static data (loaded once; these are data files, editable without touching code)
// ---------------------------------------------------------------------------

const readJson = (file) => JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
const SHOTS = readJson('recipes/shots.json').recipes;
const BUNDLES = readJson('recipes/bundles.json').bundles;
const PLATFORMS = readJson('platforms.json');
const BANNED = readJson('banned-words.json');

const SHOT_BY_ID = new Map(SHOTS.map((shot) => [shot.id, shot]));
const BUNDLE_BY_ID = new Map(BUNDLES.map((bundle) => [bundle.id, bundle]));
const TYPE_NAMES = {
  'white-background': '白底图', hero: '商品主图', model: '模特图', scene: '场景图',
  material: '材质细节', trust: '信任收口', ad: '广告图', detail: '详情图',
};
/** text.format → the template variable that carries the gated on-image text. */
const PRINT_VAR = {
  selling_points_top3_short: 'selling_points_3',
  materials_short: 'materials_short',
  specs_short: 'specs_short',
  specs_full: 'specs_full',
  promo: 'promo',
  tagline: 'tagline',
  certifications: 'certifications',
  pain_point: 'pain_point_title',
  qa: 'qa',
};

// ---------------------------------------------------------------------------
// Errors & helpers
// ---------------------------------------------------------------------------

class UserFacingError extends Error {
  constructor(message, hint) {
    super(hint ? `${message}\n${hint}` : message);
    this.name = 'UserFacingError';
  }
}

const asArray = (value) => (Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value]);
const cleanList = (value) => asArray(value).map((entry) => String(entry).trim()).filter(Boolean);
const clipText = (text, limit) => (text.length <= limit ? text : `${text.slice(0, limit)}…`);
const firstLine = (value) => String(value ?? '').replace(/[，。！!；;].*$/, '').trim();
/** First `count` items, each shortened to `limit` chars at a natural pause (space / 、 / ，) when possible — never mid-phrase when a pause exists. */
const head = (list, count, limit) => cleanList(list).slice(0, count).map((entry) => {
  if (entry.length <= limit) return entry;
  const window = entry.slice(0, limit);
  const pause = Math.max(window.lastIndexOf(' '), window.lastIndexOf('、'), window.lastIndexOf('，'));
  return (pause >= Math.floor(limit / 2) ? window.slice(0, pause) : window).trim();
});

function platformIds(value) {
  const ids = cleanList(value);
  if (!ids.length) return [];
  const unknown = ids.filter((id) => !PLATFORMS.platforms[id]);
  if (unknown.length) throw new UserFacingError(`未知平台：${unknown.join('、')}。可选：${PLATFORMS.platform_order.map((id) => PLATFORMS.platforms[id].name).join(' / ')}`);
  return ids;
}

/** Load a recipe or throw a user-facing error naming the valid ids. */
function shot(id) {
  const found = SHOT_BY_ID.get(String(id ?? '').trim());
  if (!found) throw new UserFacingError(`未知镜头：${String(id)}。用 list_recipes 查看可用镜头。`);
  return found;
}

/** Output size for a shot: explicit override > the shot's own size (detail-page segments are portrait) > the platform's exact size or its legacy fallback. */
function sizeFor(platformId, sizeMode = 'exact', override, shotDef) {
  if (override) return override;
  if (shotDef?.size) return shotDef.size;
  const platform = PLATFORMS.platforms[platformId];
  return sizeMode === 'legacy' ? platform.legacy_size : platform.size;
}

// ---------------------------------------------------------------------------
// Gates: the checks that protect what gets printed on an image
// ---------------------------------------------------------------------------

/** Category keys (food / cosmetics / …) become active when the Chinese category text contains one of their keywords. */
function categoryKeys(category) {
  const text = String(category ?? '').toLowerCase();
  return Object.keys(BANNED.categories).filter((key) => (BANNED.category_keywords[key] ?? []).some((keyword) => text.includes(keyword.toLowerCase())));
}

/** Scan every string that would be printed for banned words (Advertising Law absolutes + category claims). */
export function scanBanned(texts, category) {
  const words = new Set(BANNED.banned);
  const keys = categoryKeys(category);
  for (const key of keys) for (const word of BANNED.categories[key]) words.add(word);
  const hits = [];
  for (const text of texts) {
    const value = String(text ?? '');
    const lower = value.toLowerCase();
    for (const word of words) if (lower.includes(word.toLowerCase())) hits.push({ word, text: clipText(value, 40) });
  }
  return hits;
}

/**
 * Build the on-image text for a shot from facts only. Returns { text, truncated, missing }.
 * Inferred fields never reach this function: callers pass `profile.facts`, not the profile.
 */
export function buildText(shotDef, facts) {
  if (shotDef.text.mode !== 'model') return { text: '', truncated: false, missing: [] };
  const missing = [];
  let parts = [];
  switch (shotDef.text.format) {
    case 'selling_points_top3_short': {
      const points = cleanList(facts.selling_points);
      if (!points.length) missing.push('selling_points');
      parts = points.slice(0, 3).map((point) => firstLine(point) || point).map((point) => head([point], 1, 10)[0]);
      break;
    }
    case 'materials_short': {
      const materials = cleanList(facts.materials);
      if (!materials.length) missing.push('materials');
      parts = head(materials, 3, 10);
      break;
    }
    case 'specs_short': {
      const specs = cleanList(facts.specs);
      if (!specs.length) missing.push('specs');
      parts = head(specs, 4, 14);
      break;
    }
    case 'specs_full': {
      const specs = head(facts.specs, 3, 12);
      if (!specs.length) missing.push('specs');
      const packageList = cleanList(facts.package_list).slice(0, 3).join('、').slice(0, 20);
      if (!packageList) missing.push('package_list');
      const afterSales = head(facts.after_sales, 1, 10);
      parts = [...specs, packageList && `包装清单：${packageList}`, afterSales.length && `售后：${afterSales[0]}`].filter(Boolean);
      break;
    }
    case 'promo': {
      // Single sentence: left to the cap below, which cuts at a pause instead of pre-clipping.
      const promo = cleanList(facts.promo);
      if (!promo.length) missing.push('promo');
      parts = promo.slice(0, 1).map((entry) => entry.slice(0, 60));
      break;
    }
    case 'tagline': {
      parts = ['新品首发', ...head(facts.tagline, 1, 12)];
      break;
    }
    case 'certifications': {
      const certs = cleanList(facts.certifications);
      if (!certs.length) missing.push('certifications');
      parts = head(certs, 2, 15);
      break;
    }
    case 'pain_point': {
      const title = cleanList(facts.pain_point_title);
      if (!title.length) missing.push('pain_point_title');
      parts = title.slice(0, 1).map((entry) => entry.slice(0, 40));
      break;
    }
    case 'qa': {
      const qa = cleanList(facts.qa);
      if (!qa.length) missing.push('qa');
      parts = head(qa, 3, 28);
      break;
    }
    default:
      parts = [];
  }
  const max = shotDef.text.max_chars;
  let text = parts.join('，');
  let truncated = false;
  // Drop trailing parts rather than cutting a word in half…
  while (parts.length > 1 && text.length > max) {
    parts.pop();
    text = parts.join('，');
    truncated = true;
  }
  // …but a single over-long part is cut at its last pause inside the cap.
  if (text.length > max) {
    const window = text.slice(0, max);
    const pause = Math.max(window.lastIndexOf('，'), window.lastIndexOf('。'), window.lastIndexOf('；'), window.lastIndexOf(' '));
    text = pause >= Math.floor(max / 2) ? window.slice(0, pause) : window;
    truncated = true;
  }
  return { text, truncated, missing };
}

/** Can this shot be produced with these facts? Text shots need their facts; banned words block. */
function readiness(shotDef, facts) {
  const { text, truncated, missing } = buildText(shotDef, facts);
  const hits = scanBanned([text], facts.category);
  const reasons = [];
  if (hits.length) reasons.push(`图上文字含违禁词「${[...new Set(hits.map((hit) => hit.word))].join('、')}」，需改写后才能出图`);
  if (shotDef.text.mode === 'model' && !text.length) reasons.push(`缺少事实：${missing.join('、')}（此图需要文字，无法生成）`);
  return { text, truncated, missing, hits, ready: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Prompt composition
// ---------------------------------------------------------------------------

function fillTemplate(template, vars) {
  return template.replace(/\{([a-z_0-9]+)\}/g, (match, key) => (key in vars ? vars[key] : match));
}

/** Default scene/angle/background suggestions keyed by product category keywords. Templates read "置于{scene}中" and "{background}背景", so scenes are places and backgrounds carry no "背景". */
const DEFAULT_HINT = { scene: '干净明亮的生活化场景', background: '简约高级纯色', angle: '45 度' };
const CATEGORY_HINTS = [
  { test: /杯|壶|水具|保温|餐具|厨具/, scene: '整洁明亮的现代厨房或办公室', background: '浅灰或原木色简约', angle: '略俯视' },
  { test: /护肤|美妆|化妆|香水|洗护/, scene: '明亮的梳妆间，柔和窗光', background: '奶油色或淡粉色高级', angle: '平视' },
  { test: /服装|衣|裤|裙|鞋|帽|配饰|箱包/, scene: '城市街头或极简室内', background: '纯色或渐变', angle: '正面平视' },
  { test: /食品|零食|饮|茶|咖啡|保健/, scene: '温暖的餐桌或开放式厨房', background: '暖色或与产品包装呼应', angle: '45 度俯视' },
  { test: /电子|数码|手机|耳机|充电|智能|家电/, scene: '现代简约的客厅或书房', background: '深蓝或深灰科技感', angle: '45 度' },
  { test: /家居|家具|收纳|床|枕|毯|灯/, scene: '明亮温馨的居家空间', background: '与家居风格协调的浅色', angle: '平视' },
  { test: /母婴|玩具|童|婴儿/, scene: '明亮柔和的儿童房或客厅', background: '马卡龙色系', angle: '平视' },
  { test: /宠物/, scene: '有宠物活动的温馨家庭角落', background: '明亮活泼', angle: '平视' },
];

export function hintsFor(category, name) {
  for (const field of [category, name]) {
    const hit = CATEGORY_HINTS.find((hint) => hint.test.test(String(field ?? '')));
    if (hit) return hit;
  }
  return DEFAULT_HINT;
}

/**
 * Compose the final prompt for one shot. Everything printed is `text` (gated above);
 * `inferred` only supplies visual hints. `callMode` picks the imager tool the Agent
 * should use: photo → edit_image; generate → generate_image; edit_base → edit_image
 * on the set's base image (placeholder path).
 */
export function composeShot(shotDef, profile, platformId, overrides = {}, options = {}) {
  const platform = PLATFORMS.platforms[platformId];
  const facts = profile.facts ?? {};
  const inferred = profile.inferred ?? {};
  const photoPaths = cleanList(profile.photo_paths);
  const hints = hintsFor(facts.category, facts.name);
  const size = sizeFor(platformId, options.sizeMode ?? 'exact', overrides.size, shotDef);
  const callMode = options.callMode ?? (photoPaths.length ? 'photo' : 'generate');

  const { text, truncated, missing, hits, ready, reasons } = readiness(shotDef, facts);
  const needsPhoto = shotDef.needs.product_photo;
  const consistency = photoPaths.length || callMode === 'edit_base'
    ? '保持商品外观、比例、颜色、logo 位置与参考图完全一致，不重新设计商品。'
    : '商品外观需与套图中其他图片保持一致。';

  const vars = {
    product: facts.name ?? '商品',
    angle: overrides.angle ?? hints.angle,
    background: String(overrides.background ?? hints.background).replace(/背景\s*$/, ''),
    scene: overrides.scene ?? hints.scene,
    lighting: overrides.lighting ?? '柔和自然光',
    style: cleanList(overrides.style ?? inferred.style).slice(0, 3).join('、') || '简约现代',
    audience: cleanList(inferred.audience).slice(0, 2).join('、') || '目标用户',
    selling_points_3: '核心卖点',
    materials_short: '优质材质',
    specs_short: '规格参数',
    specs_full: '规格参数',
    promo: '',
    tagline: '',
    certifications: '',
    pain_point: cleanList(facts.pain_point)[0] ?? '',
    pain_point_title: '',
    qa: '',
    model_description: overrides.model_description ?? inferred.model_description ?? '一位气质亲和的年轻模特',
    festival: overrides.festival ?? '大促',
    detail_focus: overrides.detail_focus ?? '关键细节',
    consistency,
  };
  // The printed variable is exactly the gated text, so what the user reviewed is what the model is told to render.
  const printVar = PRINT_VAR[shotDef.text.format];
  if (printVar && text) vars[printVar] = text;
  let prompt = fillTemplate(shotDef.template, vars);
  // Only a legacy size fallback changes the framing; a shot with its own size (detail page) is portrait on purpose.
  if (!overrides.size && !shotDef.size && size !== platform.size) prompt += `画面中的重要内容（商品与文字）集中在中央区域，便于后期裁切为 ${platform.aspect}。`;
  const unresolved = [...prompt.matchAll(/\{([a-z_0-9]+)\}/g)].map((match) => match[1]);
  const promptHits = hits.length ? hits : scanBanned([prompt], facts.category);
  const blocked = promptHits.length > 0;
  const composable = ready && !blocked;

  const warnings = [];
  if (blocked) warnings.push(`「${shotDef.name}」含违禁词：${[...new Set(promptHits.map((hit) => hit.word))].join('、')}，已拦截，请修改事实表述`);
  else if (!ready) warnings.push(`「${shotDef.name}」${reasons.join('；')}，已跳过`);
  if (truncated) warnings.push(`「${shotDef.name}」文字超出单图上限，已删减为：${text}`);
  if (needsPhoto === 'required' && !photoPaths.length) warnings.push(`「${shotDef.name}」需要真实商品图作为参考，当前未提供，一致性无法保证`);
  if (unresolved.length) warnings.push(`「${shotDef.name}」模板变量未填充：${unresolved.join('、')}`);

  const editArguments = { prompt, image_paths: photoPaths.length ? photoPaths.slice(0, 4) : [BASE_IMAGE_PLACEHOLDER], size };
  const generateArguments = { prompt, size };
  return {
    id: shotDef.id,
    type: shotDef.type,
    type_name: TYPE_NAMES[shotDef.type] ?? shotDef.type,
    name: shotDef.name,
    order: shotDef.order,
    platform: platformId,
    size,
    prompt: composable ? prompt : '',
    on_image_text: text,
    ready,
    composable,
    blocked,
    skipped: composable ? null : blocked ? 'banned' : 'missing_facts',
    warnings,
    difficulty: shotDef.difficulty,
    needs_photo: needsPhoto,
    call: composable ? { tool: callMode === 'generate' ? 'generate_image' : 'edit_image', arguments: callMode === 'generate' ? generateArguments : editArguments } : null,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'list_recipes',
    description: 'Browse the e-commerce shot recipe library: 8 shot types (white-background, hero, model, scene, material, trust, ad, detail), preset bundles per platform, and platform rules (aspect, size, main-image requirements). Call with no arguments for an overview; pass type / bundle / platform for details. Free.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: Object.keys(TYPE_NAMES), description: 'List the shots of one type.' },
        bundle: { type: 'string', description: 'Show one bundle in detail (id from the overview).' },
        platform: { type: 'string', enum: [...PLATFORMS.platform_order], description: "Show one platform's rules and default bundle." },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'analyze_product',
    description: "Validate a product profile built from the user's product photos / copy (the Agent reads the material with Read and fills the profile; this tool checks it). Returns the cleaned profile, the empty fact fields worth asking about, and banned-word hits in the facts. Call this BEFORE suggest_shots. Free.",
    inputSchema: {
      type: 'object',
      properties: {
        facts: { type: 'object', description: 'Confirmed product facts. Only these may be printed on images.', properties: {
          name: { type: 'string' }, category: { type: 'string', description: 'Product category in Chinese, e.g. 家居 / 水具 / 美妆; used to pick scene hints and category-specific banned words.' },
          specs: { type: 'array', items: { type: 'string' } }, selling_points: { type: 'array', items: { type: 'string' } }, materials: { type: 'array', items: { type: 'string' } },
          certifications: { type: 'array', items: { type: 'string' }, description: 'Only certifications the user explicitly confirmed.' },
          promo: { type: 'array', items: { type: 'string' }, description: 'Promotion text the user confirmed, e.g. "限时立减 30 元". Never invent prices.' },
          tagline: { type: 'array', items: { type: 'string' } }, pain_point: { type: 'array', items: { type: 'string' } }, pain_point_title: { type: 'array', items: { type: 'string' } },
          package_list: { type: 'array', items: { type: 'string' } }, after_sales: { type: 'array', items: { type: 'string' } }, qa: { type: 'array', items: { type: 'string' } },
          confirmed_price: { type: 'string', nullable: true },
        } },
        inferred: { type: 'object', description: 'Guesses that only affect visuals, never printed text.', properties: {
          style: { type: 'array', items: { type: 'string' } }, audience: { type: 'array', items: { type: 'string' } }, model_description: { type: 'string' }, scene_ideas: { type: 'array', items: { type: 'string' } },
        } },
        photo_paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of product photos the user supplied.' },
        warnings: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'suggest_shots',
    description: "Recommend a shot plan for one or more platforms from a validated product profile. By default this is the platform's FULL set — main images plus the detail page (痛点 / 功能 / 规格售后 / QA) where the platform has one — which is what “一套电商套图” means; pass set=\"main\" when the user only wants main images. Returns, per platform, the shots grouped by section (by_type), each shot's size, the exact text that goes on it, whether a real product photo is needed, whether it is ready or blocked by missing facts / banned words, plus optional add-on shots the user may want. This is what the user confirms before anything is generated. Free.",
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'object', description: 'The profile returned by analyze_product.' },
        platforms: { type: 'array', items: { type: 'string', enum: [...PLATFORMS.platform_order] }, description: 'One or several target platforms; one set is planned per platform.' },
        set: { type: 'string', enum: ['full', 'main'], description: "full (default) = the platform's complete set — main images plus the detail page where the platform has one — which is what “一套套图” means; main = main images only. Ignored when `bundles` is given." },
        bundles: { type: 'array', items: { type: 'string' }, description: "Bundle ids to use instead of the platform's default (e.g. detail-full, festival-pack, trust-pack)." },
        extra_shots: { type: 'array', items: { type: 'string' }, description: 'Additional shot ids to append.' },
        exclude_shots: { type: 'array', items: { type: 'string' }, description: 'Shot ids to leave out.' },
        keep_incomplete: { type: 'boolean', description: 'Keep shots that cannot be produced yet (missing facts) in the plan. Default: drop them and list them under `skipped`.' },
        size_mode: { type: 'string', enum: ['exact', 'legacy'], description: "exact = the platform's native size (needs gpt-image-2 series); legacy = the closest of 1024x1024 / 1536x1024 / 1024x1536 (gpt-image-1 and older). Use what zcode-imager's check_connection reports." },
      },
      required: ['profile', 'platforms'],
      additionalProperties: false,
    },
  },
  {
    name: 'compose_prompts',
    description: 'Turn a confirmed shot plan into final image prompts. Every printed string is re-checked: facts only, banned words block the shot, text is capped per image. Returns per shot the prompt and the ready-to-call zcode-imager invocation, plus `calls` (the recommended execution order). The Agent shows the text list to the user, confirms the image count, then calls zcode-imager. Free.',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'object' },
        plan: { type: 'object', description: 'The plan object returned by suggest_shots.' },
        overrides: { type: 'object', description: "Visual overrides after the user's review.", properties: {
          by_shot: { type: 'object', description: 'shot id (or "shot_id@platform") → { scene, background, angle, lighting, style, model_description, festival, detail_focus, size, skip }' },
          global: { type: 'object', description: '{ scene, background, angle, lighting, style, model_description }' },
        } },
        edits: { type: 'object', description: 'Fact updates confirmed by the user during review, e.g. { selling_points: [...] }. Merged into profile.facts before composing.' },
        size_mode: { type: 'string', enum: ['exact', 'legacy'], description: 'Same meaning as in suggest_shots.' },
        no_photo_strategy: { type: 'string', enum: ['base_then_edit', 'batch'], description: 'Without product photos: base_then_edit (default) generates the first shot as the base image and edits it for every other shot so the product stays consistent; batch generates each shot independently (faster, less consistent).' },
      },
      required: ['profile', 'plan'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_set',
    description: 'After generation, verify a produced set against its plan: every planned shot present, file exists, pixel size matches the platform, which shots carry text and need the user to proofread. Returns a per-platform checklist to hand to the user, and the list of failures to re-run. Free.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'The plan that was produced.' },
        results: { type: 'array', items: { type: 'object', properties: { shot_id: { type: 'string' }, platform: { type: 'string', description: 'Required when the same shot was produced for several platforms.' }, path: { type: 'string' }, width: { type: 'integer' }, height: { type: 'integer' }, error: { type: 'string' } }, additionalProperties: true }, description: 'One entry per imager result (path or error).' },
      },
      required: ['plan', 'results'],
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

function listRecipes(args) {
  const a = args ?? {};
  if (a.platform) {
    const p = PLATFORMS.platforms[a.platform];
    const bundle = (id) => { const b = BUNDLE_BY_ID.get(id); return b && { id: b.id, name: b.name, kind: b.kind, shot_count: b.shots.length, shots: b.shots }; };
    return { platform: a.platform, ...p, full_set: bundle(p.default_bundle), main_set: bundle(p.main_bundle ?? p.default_bundle), size_note: p.legacy_size === p.size ? undefined : `旧版 gpt-image 模型不支持 ${p.size}，会改用 ${p.legacy_size} 出图后裁切为 ${p.aspect}` };
  }
  if (a.bundle) {
    const bundle = BUNDLE_BY_ID.get(String(a.bundle).trim());
    if (!bundle) throw new UserFacingError(`未知套图包：${String(a.bundle)}`);
    return { bundle, shots: bundle.shots.map((id) => { const s = SHOT_BY_ID.get(id); return s && { id: s.id, name: s.name, type: s.type, text_mode: s.text.mode, needs_photo: s.needs.product_photo, difficulty: s.difficulty, size: s.size }; }) };
  }
  if (a.type) {
    return { type: a.type, type_name: TYPE_NAMES[a.type], shots: SHOTS.filter((s) => s.type === a.type).map((s) => ({ ...s, type_name: TYPE_NAMES[s.type] })) };
  }
  return {
    shot_types: Object.entries(TYPE_NAMES).map(([type, name]) => ({ type, name, count: SHOTS.filter((s) => s.type === type).length, ids: SHOTS.filter((s) => s.type === type).map((s) => s.id) })),
    bundles: BUNDLES.map((b) => ({ id: b.id, kind: b.kind, name: b.name, platforms: b.platforms, shot_count: b.shots.length, requires_facts: b.requires_facts ?? [] })),
    platforms: PLATFORMS.platform_order.map((id) => ({ id, name: PLATFORMS.platforms[id].name, aspect: PLATFORMS.platforms[id].aspect, size: PLATFORMS.platforms[id].size, legacy_size: PLATFORMS.platforms[id].legacy_size, default_bundle: PLATFORMS.platforms[id].default_bundle, main_bundle: PLATFORMS.platforms[id].main_bundle ?? PLATFORMS.platforms[id].default_bundle })),
    hint: '传 type / bundle / platform 查看详情；商品档案就绪后用 suggest_shots 生成方案（默认全套，set="main" 只要主图）。',
  };
}

function analyzeProduct(args) {
  const facts = args.facts ?? {};
  const inferred = args.inferred ?? {};
  const photoPaths = cleanList(args.photo_paths);
  if (!String(facts.name ?? '').trim()) throw new UserFacingError('商品档案缺少 name（商品名称）。');

  const profile = {
    facts: {
      name: String(facts.name).trim(),
      category: String(facts.category ?? '').trim(),
      specs: cleanList(facts.specs),
      selling_points: cleanList(facts.selling_points),
      materials: cleanList(facts.materials),
      certifications: cleanList(facts.certifications),
      promo: cleanList(facts.promo),
      tagline: cleanList(facts.tagline),
      pain_point: cleanList(facts.pain_point),
      pain_point_title: cleanList(facts.pain_point_title),
      package_list: cleanList(facts.package_list),
      after_sales: cleanList(facts.after_sales),
      qa: cleanList(facts.qa),
      confirmed_price: facts.confirmed_price == null ? null : String(facts.confirmed_price).trim() || null,
    },
    inferred: {
      style: cleanList(inferred.style),
      audience: cleanList(inferred.audience),
      model_description: String(inferred.model_description ?? '').trim(),
      scene_ideas: cleanList(inferred.scene_ideas),
    },
    photo_paths: photoPaths,
    warnings: cleanList(args.warnings),
  };

  // Facts worth asking about: which optional shots would they unlock?
  const optional = [
    ['selling_points', '核心卖点（解锁卖点主图、对比图、功能演示）'],
    ['specs', '规格参数（解锁规格参数卡、详情页规格段）'],
    ['materials', '材质（解锁材质标注图）'],
    ['promo', '促销信息（解锁促销图、大促图）— 仅填用户确认的'],
    ['certifications', '认证资质（解锁认证图）— 仅填用户确认的'],
    ['pain_point_title', '用户痛点标题（解锁详情页首屏）'],
    ['package_list', '包装清单（解锁详情页规格段）'],
    ['after_sales', '售后说明（解锁详情页规格段）'],
    ['qa', '常见问题（解锁详情页 QA）'],
  ];
  const missing_facts = optional.filter(([key]) => !profile.facts[key].length).map(([, label]) => label);
  const printed = ['selling_points', 'materials', 'specs', 'promo', 'tagline', 'certifications', 'pain_point_title', 'package_list', 'after_sales', 'qa'].flatMap((key) => profile.facts[key]);
  const banned_hits = scanBanned(printed, profile.facts.category);

  return {
    ok: banned_hits.length === 0,
    profile,
    summary: {
      name: profile.facts.name,
      category: profile.facts.category || '(未填)',
      fact_counts: Object.fromEntries(['specs', 'selling_points', 'materials', 'certifications', 'promo', 'qa'].map((key) => [key, profile.facts[key].length])),
      has_product_photo: photoPaths.length > 0,
      photo_count: photoPaths.length,
      banned_categories: categoryKeys(profile.facts.category),
    },
    banned_hits,
    banned_warning: banned_hits.length ? '以下事实含广告法风险词，必须改写后才能上图：' + banned_hits.map((hit) => `${hit.word}（${hit.text}）`).join('；') : undefined,
    missing_facts,
    hints: hintsFor(profile.facts.category, profile.facts.name),
    next: '默认会出「主图 + 详情页」全套：向用户确认缺失的事实——核心卖点、规格参数，以及详情页要用的痛点标题、包装清单、售后说明、常见问题；用户没有现成文案时可基于素材代拟一版，经用户确认后再填入 facts。没有商品图时，模特图和材质微距的一致性无法保证，建议请用户提供。',
  };
}

function resolveShotsForPlatform(platformId, args) {
  const platform = PLATFORMS.platforms[platformId];
  const bundleIds = cleanList(args.bundles);
  const bundle = bundleIds.length
    ? bundleIds.map((id) => BUNDLE_BY_ID.get(String(id).trim()) ?? (() => { throw new UserFacingError(`未知套图包：${id}`); })())
    : [BUNDLE_BY_ID.get(args.set === 'main' ? platform.main_bundle ?? platform.default_bundle : platform.default_bundle)];
  const ids = [...new Set([...bundle.flatMap((b) => b.shots), ...cleanList(args.extra_shots).map(String)])].filter((id) => !cleanList(args.exclude_shots).includes(id));
  return { bundle_names: bundle.map((b) => b.name).join(' + '), shots: ids.map(shot) };
}

/** Shot types that are natural add-ons to a platform's set (offered to the user, never included silently). */
const ADDON_TYPES = ['model', 'material', 'trust', 'ad'];

function suggestShots(args) {
  const profile = args.profile;
  if (!profile || !profile.facts) throw new UserFacingError('需要 analyze_product 返回的 profile。');
  const ids = platformIds(args.platforms);
  if (!ids.length) throw new UserFacingError('请至少选择一个目标平台。');
  const sizeMode = args.size_mode === 'legacy' ? 'legacy' : 'exact';
  const set = args.set === 'main' ? 'main' : 'full';
  const hasPhoto = cleanList(profile.photo_paths).length > 0;
  const sets = [];
  const skipped = [];
  let total = 0;
  for (const platformId of ids) {
    const platform = PLATFORMS.platforms[platformId];
    const { bundle_names, shots } = resolveShotsForPlatform(platformId, args);
    const byType = {};
    const entries = shots.map((shotDef) => {
      const { text, missing, ready, reasons } = readiness(shotDef, profile.facts);
      const photoRequired = shotDef.needs.product_photo === 'required';
      const kept = ready || args.keep_incomplete === true;
      if (kept) { total += 1; byType[TYPE_NAMES[shotDef.type]] = (byType[TYPE_NAMES[shotDef.type]] ?? 0) + 1; } else skipped.push({ platform: platformId, id: shotDef.id, name: shotDef.name, reason: reasons.join('；') });
      return {
        id: shotDef.id, name: shotDef.name, type: shotDef.type, type_name: TYPE_NAMES[shotDef.type],
        size: sizeFor(platformId, sizeMode, undefined, shotDef),
        on_image_text: shotDef.text.mode === 'none' ? '（无文字）' : text || '（无法生成）',
        needs_photo: shotDef.needs.product_photo,
        difficulty: shotDef.difficulty,
        ready,
        in_plan: kept,
        ...(reasons.length ? { note: reasons.join('；') } : {}),
        ...(missing.length && ready ? { note: `缺少 ${missing.join('、')}，此图文字将不完整` } : {}),
        ...(photoRequired && !hasPhoto ? { note: '需要真实商品图，当前未提供' } : {}),
      };
    });
    // Shots the user may want on top of the set; only ones that can actually be produced with the current facts.
    const optional = SHOTS.filter((s) => ADDON_TYPES.includes(s.type) && !shots.some((planned) => planned.id === s.id) && readiness(s, profile.facts).ready && (s.needs.product_photo !== 'required' || hasPhoto))
      .map((s) => ({ id: s.id, name: s.name, type_name: TYPE_NAMES[s.type], needs_photo: s.needs.product_photo, on_image_text: s.text.mode === 'none' ? '（无文字）' : buildText(s, profile.facts).text }));
    // `size` = the platform's image size (main images); shots with their own size (detail segments) list it per shot.
    sets.push({ platform: platformId, platform_name: platform.name, aspect: platform.aspect, size: sizeFor(platformId, sizeMode), bundle: bundle_names, rules: platform.rules, by_type: byType, shots: entries, optional_shots: optional });
  }
  return {
    ok: true,
    product: profile.facts.name,
    platforms: ids,
    set,
    size_mode: sizeMode,
    total_images: total,
    sets,
    skipped,
    plan: { product: profile.facts.name, platforms: ids, set, size_mode: sizeMode, shots_by_platform: Object.fromEntries(sets.map((set) => [set.platform, set.shots.filter((entry) => entry.in_plan).map((entry) => entry.id)])) },
    note: '请把方案展示给用户确认（分段：主图 / 详情页；可按 optional_shots 加片；增删镜头、换风格、改平台），确认后调用 compose_prompts 生成最终提示词。每张图单独计费。',
  };
}

/** Group composable shots into the imager calls the Agent should make, in order. */
function buildCalls(entries, { hasPhoto, strategy }) {
  const ready = entries.filter((entry) => entry.call);
  if (hasPhoto) {
    return { strategy: 'edit_image', generate_image: [], generate_images: [], edit_image: ready.map((entry) => entry.call.arguments), note: '有商品图：每张都用 edit_image，以同一组参考图保证商品一致。' };
  }
  if (strategy === 'batch') {
    const generateImages = [];
    const groups = new Map();
    for (const entry of ready) {
      if (!groups.has(entry.size)) groups.set(entry.size, []);
      groups.get(entry.size).push(entry.prompt);
    }
    for (const [size, prompts] of groups) {
      for (let index = 0; index < prompts.length; index += IMAGER_BATCH_LIMIT) generateImages.push({ prompts: prompts.slice(index, index + IMAGER_BATCH_LIMIT), size });
    }
    return { strategy: 'batch', generate_image: [], generate_images: generateImages, edit_image: [], note: `无商品图（快速模式）：按尺寸分组用 generate_images 批量生成，每张独立出图，商品一致性较弱。` };
  }
  const [base, ...rest] = ready;
  return {
    strategy: 'base_then_edit',
    generate_image: base ? [base.call.arguments] : [],
    generate_images: [],
    edit_image: rest.map((entry) => entry.call.arguments),
    note: `无商品图（默认）：第 1 步用 generate_image 生成「${base?.name ?? ''}」作为底图；第 2 步把其余每条 edit_image 里的 ${BASE_IMAGE_PLACEHOLDER} 替换成第 1 步返回的文件路径后逐张生成，保证商品一致。`,
  };
}

function composePrompts(args) {
  const profile = args.profile;
  const plan = args.plan;
  if (!profile || !plan) throw new UserFacingError('需要 profile 与 suggest_shots 返回的 plan。');
  const edits = args.edits ?? {};
  const mergedProfile = { ...profile, facts: { ...profile.facts, ...Object.fromEntries(Object.entries(edits).map(([key, value]) => [key, Array.isArray(profile.facts[key]) || Array.isArray(value) ? cleanList(value) : value])) } };
  const overrides = args.overrides ?? {};
  const global = overrides.global ?? {};
  const byShot = overrides.by_shot ?? {};
  // The plan remembers the size mode chosen at suggestion time unless the caller overrides it.
  const sizeMode = args.size_mode === 'legacy' || (args.size_mode === undefined && plan.size_mode === 'legacy') ? 'legacy' : 'exact';
  const strategy = args.no_photo_strategy === 'batch' ? 'batch' : 'base_then_edit';
  const hasPhoto = cleanList(mergedProfile.photo_paths).length > 0;
  const out = [];
  for (const [platformId, ids] of Object.entries(plan.shots_by_platform ?? {})) {
    if (!PLATFORMS.platforms[platformId]) throw new UserFacingError(`plan 中含未知平台：${platformId}`);
    ids.forEach((id, index) => {
      const shotDef = shot(id);
      const per = { ...byShot[id], ...byShot[`${id}@${platformId}`] };
      if (per.skip === true) return;
      const callMode = hasPhoto ? 'photo' : strategy === 'batch' ? 'generate' : index === 0 ? 'generate' : 'edit_base';
      out.push(composeShot(shotDef, mergedProfile, platformId, { ...global, ...per }, { sizeMode, callMode }));
    });
  }
  const blocked = out.filter((entry) => entry.blocked);
  const skipped = out.filter((entry) => !entry.composable && !entry.blocked);
  return {
    ok: blocked.length === 0 && skipped.length === 0,
    total: out.length,
    composable: out.filter((entry) => entry.composable).length,
    blocked: blocked.length,
    skipped: skipped.map((entry) => ({ platform: entry.platform, id: entry.id, name: entry.name, warnings: entry.warnings })),
    shots: out,
    calls: buildCalls(out, { hasPhoto, strategy }),
    warnings: [...new Set(out.flatMap((entry) => entry.warnings))],
    note: blocked.length || skipped.length
      ? '部分镜头被拦截或跳过（call 为 null），请修改对应事实后重新 compose，或直接跳过。'
      : '请把每张图的文字（on_image_text）和总数展示给用户确认，然后按 calls 的顺序调用 zcode-imager。',
  };
}

/** Pixel size from a PNG / JPEG / WebP header, or null when unknown. */
function imageDimensions(bytes) {
  if (bytes.length < 24) return null;
  if (bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString('ascii', 12, 16) === 'IHDR') return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      const length = bytes.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
      offset += 2 + length;
    }
  }
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const kind = bytes.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    if (kind === 'VP8L') { const bits = bytes.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
    if (kind === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function checkSet(args) {
  const plan = args.plan;
  if (!plan) throw new UserFacingError('需要 suggest_shots 返回的 plan。');
  const results = (Array.isArray(args.results) ? args.results : []).filter((entry) => entry && typeof entry === 'object');
  const used = new Set();
  const take = (id, platformId) => {
    const matches = [];
    // Prefer an entry that names this platform; fall back to one without a platform; never reuse an entry.
    for (const strict of [true, false]) {
      results.forEach((entry, index) => {
        if (used.has(index) || entry.shot_id !== id) return;
        if (strict ? entry.platform === platformId : entry.platform === undefined) { used.add(index); matches.push(entry); }
      });
    }
    return matches;
  };
  const platforms = [];
  for (const [platformId, ids] of Object.entries(plan.shots_by_platform ?? {})) {
    const p = PLATFORMS.platforms[platformId];
    const rows = ids.map((id) => {
      const shotDef = SHOT_BY_ID.get(id);
      const got = take(id, platformId);
      const ok = got.find((entry) => entry.path);
      const failed = got.find((entry) => entry.error);
      let size = null;
      let exists = null;
      let dimensions = null;
      if (ok) {
        exists = existsSync(ok.path);
        dimensions = ok.width && ok.height ? { width: ok.width, height: ok.height } : exists ? imageDimensions(readFileSync(ok.path)) : null;
        size = dimensions ? `${dimensions.width}x${dimensions.height}` : null;
      }
      return {
        id, name: shotDef?.name ?? id, platform: platformId,
        status: ok ? exists ? 'ok' : 'file_missing' : failed ? 'failed' : 'missing',
        ...(ok ? { path: ok.path, size, size_matches_platform: size ? (shotDef?.size ? [shotDef.size] : [p.size, p.legacy_size]).includes(size) : null } : {}),
        ...(failed ? { error: failed.error } : {}),
        text_on_image: !!shotDef && shotDef.text.mode !== 'none',
        proofread: shotDef?.difficulty === 'high',
      };
    });
    platforms.push({ platform: platformId, platform_name: p.name, expected: ids.length, produced: rows.filter((row) => row.status === 'ok').length, rows });
  }
  const all = platforms.flatMap((p) => p.rows);
  return {
    ok: all.every((row) => row.status === 'ok'),
    produced: all.filter((row) => row.status === 'ok').length,
    expected: all.length,
    platforms,
    to_proofread: all.filter((row) => row.status === 'ok' && row.proofread && row.text_on_image).map((row) => row.name),
    size_mismatches: all.filter((row) => row.size_matches_platform === false).map((row) => `${row.name}@${row.platform}（${row.size}，要求 ${SHOT_BY_ID.get(row.id)?.size ?? PLATFORMS.platforms[row.platform].size}）`),
    failed_or_missing: all.filter((row) => row.status !== 'ok').map((row) => ({ id: row.id, platform: row.platform, name: row.name, status: row.status, error: row.error })),
    note: '把清单交给用户：带文字且难度高的图请逐张核对中文是否正确；尺寸不符的可重出；失败的只重跑失败项。',
  };
}

async function callTool(name, args) {
  const clean = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  switch (name) {
    case 'list_recipes': return listRecipes(clean);
    case 'analyze_product': return analyzeProduct(clean);
    case 'suggest_shots': return suggestShots(clean);
    case 'compose_prompts': return composePrompts(clean);
    case 'check_set': return checkSet(clean);
    default: throw new UserFacingError(`未知工具：${name}`);
  }
}

// ---------------------------------------------------------------------------
// MCP stdio loop (same contract as zcode-imager)
// ---------------------------------------------------------------------------

function errorText(error) {
  return error instanceof UserFacingError ? error.message : `内部错误：${error?.message ?? String(error)}`;
}

async function main() {
  const log = (message) => process.stderr.write(`[${SERVER_NAME}] ${message}\n`);
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const handle = async (message) => {
    const { id, method, params } = message;
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        reply(id, {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: "E-commerce product shot sets. Flow: the Agent reads the user's product material, calls analyze_product (facts only; guesses go to inferred), suggest_shots (one set per platform; show it to the user), compose_prompts (final prompts, gated; follow `calls`), then generates each shot with zcode-imager's edit_image / generate_image, and finally check_set. Never print a price, claim or certification the user did not confirm.",
        });
        return;
      }
      case 'ping': reply(id, {}); return;
      case 'tools/list': reply(id, { tools: TOOLS }); return;
      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string' || !TOOLS.some((tool) => tool.name === name)) { fail(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${String(name)}`); return; }
        try {
          const result = await callTool(name, params?.arguments);
          reply(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
        } catch (error) {
          log(`${name} failed: ${errorText(error)}`);
          reply(id, { content: [{ type: 'text', text: errorText(error) }], isError: true });
        }
        return;
      }
      default:
        if (id !== undefined) fail(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  };

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try { message = JSON.parse(text); } catch { send({ jsonrpc: '2.0', id: null, error: { code: JSONRPC_PARSE_ERROR, message: 'Parse error' } }); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) { send({ jsonrpc: '2.0', id: null, error: { code: JSONRPC_INVALID_REQUEST, message: 'Invalid Request' } }); return; }
    // Responses to server→client requests (we never send any) and notifications carry no reply.
    if (message.method === undefined || message.id === undefined) return;
    if (message.jsonrpc !== '2.0') { fail(message.id, JSONRPC_INVALID_REQUEST, 'Invalid Request'); return; }
    handle(message).catch((error) => fail(message.id, JSONRPC_INTERNAL_ERROR, `Internal error: ${error?.message ?? error}`));
  });
  lines.on('close', () => process.exit(0));
  process.stdout.on('error', (error) => { if (error.code === 'EPIPE') process.exit(0); });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit(0));
  log(`ready (${SHOTS.length} shots, ${BUNDLES.length} bundles, ${PLATFORMS.platform_order.length} platforms)`);
}

const invokedDirectly = import.meta.main === true
  || (import.meta.main === undefined && process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url);
if (invokedDirectly) {
  main().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exit(1); });
}

export { main, imageDimensions };
