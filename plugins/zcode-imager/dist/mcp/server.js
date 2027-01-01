#!/usr/bin/env node
/**
 * zcode-imager — zero-dependency MCP stdio server for OpenAI-compatible
 * image generation (Images API: POST {base}/images/generations, /images/edits).
 *
 * ZCode plugin-host contract: this file is an ES module that exports
 * `main()`. The host imports it and calls main(); running it directly with
 * `node server.js` works too (for local testing). stdout carries JSON-RPC
 * only — diagnostics go to stderr.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const SERVER_NAME = 'zcode-imager';
const SERVER_VERSION = '0.3.0';
// Legacy MCP revisions only. The 2026-07-28 revision adds wire requirements
// (resultType, _meta envelope) this server does not implement, so it is never
// negotiated; a client asking for it gets our newest legacy version instead.
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;
const ERROR_TEXT_LIMIT = 2000;
const MAX_INPUT_IMAGES = 16;
const MAX_BATCH_PROMPTS = 10;
const MAX_BATCH_CONCURRENCY = 4;
const MAX_INPUT_IMAGE_BYTES = 50 * 1024 * 1024;
const IMAGE_MODEL_HINT = /(gpt-image|dall-e|image|imagen|flux|seedream|seededit|stable-diffusion|sdxl|kolors|cogview|wanx|qwen-image|grok-imagine|banana|hidream|hunyuan-image|midjourney)/i;
/** Settings the `configure` tool may persist; the API key and base URL stay on the settings page. */
const OVERRIDABLE_KEYS = ['model', 'edit_model', 'default_size', 'default_quality', 'timeout_sec', 'max_mb', 'output_dir'];
const SIZE_PRESETS = ['auto', '1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048'];
const QUALITY_PRESETS = ['auto', 'low', 'medium', 'high', 'hd', 'standard'];

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Per-plugin data directory the host injects (`${ZCODE_PLUGIN_DATA}`); falls back to a home folder when run outside ZCode. */
export function resolveDataDir(env = process.env) {
  const raw = String(env.IMAGE_GEN_DATA ?? '').trim();
  if (raw && !raw.includes('${')) return raw;
  return join(homedir(), '.zcode', 'zcode-imager');
}

/** Overrides saved by `configure`; re-read on every call so changes apply immediately. */
export function readOverrides(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(OVERRIDABLE_KEYS.filter((key) => key in parsed).map((key) => [key, parsed[key]]));
  } catch {
    return {};
  }
}

async function writeOverrides(dataDir, value) {
  await mkdir(dataDir, { recursive: true });
  const target = join(dataDir, 'settings.json');
  const staging = join(dataDir, `.settings.${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(staging, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    await rename(staging, target);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
  return target;
}

/**
 * Effective settings, layered per field: configure overrides > settings page
 * (`${user_config.*}` env) > built-in default. `sources` records which layer won.
 */
export function loadConfig(env = process.env) {
  const str = (key, fallback = '') => {
    const value = env[key];
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  };
  const dataDir = resolveDataDir(env);
  const overrides = readOverrides(dataDir);
  const layered = (key, fromSettings, fallback) => {
    if (key in overrides) return { value: overrides[key], source: 'override' };
    if (fromSettings !== undefined) return { value: fromSettings, source: 'settings' };
    return { value: fallback, source: 'default' };
  };
  const numeric = (key) => { const value = Number(str(key, '')); return Number.isFinite(value) && value > 0 ? value : undefined; };
  const layers = {
    model: layered('model', str('IMAGE_GEN_MODEL') || undefined, 'gpt-image-1'),
    edit_model: layered('edit_model', str('IMAGE_GEN_EDIT_MODEL') || undefined, ''),
    default_size: layered('default_size', str('IMAGE_GEN_DEFAULT_SIZE') || undefined, 'auto'),
    default_quality: layered('default_quality', str('IMAGE_GEN_DEFAULT_QUALITY') || undefined, ''),
    timeout_sec: layered('timeout_sec', numeric('IMAGE_GEN_TIMEOUT_SEC'), 180),
    max_mb: layered('max_mb', numeric('IMAGE_GEN_MAX_MB'), 50),
    output_dir: layered('output_dir', str('IMAGE_GEN_OUTPUT_DIR') || undefined, 'images'),
  };
  return {
    apiKey: str('IMAGE_GEN_API_KEY') || str('OPENAI_API_KEY'),
    baseUrl: str('IMAGE_GEN_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, ''),
    model: String(layers.model.value),
    editModel: String(layers.edit_model.value),
    defaultSize: String(layers.default_size.value),
    defaultQuality: String(layers.default_quality.value),
    timeoutMs: Number(layers.timeout_sec.value) * 1000,
    maxBytes: Number(layers.max_mb.value) * 1024 * 1024,
    outputDir: String(layers.output_dir.value),
    projectDir: str('ZCODE_PROJECT_DIR') || process.cwd(),
    dataDir,
    overridesPath: join(dataDir, 'settings.json'),
    sources: Object.fromEntries(Object.entries(layers).map(([key, layer]) => [key, layer.source])),
  };
}

/** The settings a user can change, as reported by check_connection / configure. */
function describeConfig(config) {
  return {
    effective: {
      model: config.model,
      edit_model: config.editModel || '(same as model)',
      default_size: config.defaultSize,
      default_quality: config.defaultQuality || '(not sent)',
      timeout_sec: Math.round(config.timeoutMs / 1000),
      max_mb: Math.round(config.maxBytes / 1024 / 1024),
      output_dir: config.outputDir,
    },
    sources: config.sources,
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class GenerationTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`生成超时（${Math.round(timeoutMs / 1000)} 秒内接口未返回）。请检查网络或中转站状态后重试；注意上游可能已扣费或仍在生成，请到服务商后台确认。`);
    this.name = 'GenerationTimeoutError';
  }
}

class UserFacingError extends Error {
  constructor(message, hint) {
    super(hint ? `${message}\n${hint}` : message);
    this.name = 'UserFacingError';
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const REDACTED = '[REDACTED]';
const KEY_SHAPED_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|apikey|token|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|apikey|token|secret)\s*["'][A-Za-z0-9._~+/=-]{8,}["']/gi,
];

/** Strip secrets (the live key and key-shaped strings) from text that reaches the conversation. */
export function redactSecrets(text, ...secrets) {
  let out = String(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 8) out = out.split(secret).join(REDACTED);
  }
  for (const pattern of KEY_SHAPED_PATTERNS) out = out.replace(pattern, REDACTED);
  return out.replace(/\/\/[^\s/?#@]+@/g, `//${REDACTED}@`);
}

function maskKey(key) {
  return key.length >= 10 ? `${key.slice(0, 3)}***${key.slice(-4)}` : '***';
}

/**
 * Plain-language configuration status. The ZCode settings page never echoes a saved
 * secret (the field stays blank and only shows a scope badge), so this is the only
 * reliable way for a user to learn whether an API key is actually stored.
 */
function describeSetup(config) {
  const key = config.apiKey;
  return {
    api_key: key
      ? { configured: true, value: maskKey(key), where: 'ZCode 设置页（用户级配置）' }
      : {
          configured: false,
          value: null,
          where: null,
          how_to_fix: '打开 ZCode「设置 → 插件 → ZCode Imager」，在「API Key」里粘贴密钥后点「保存」，然后新建任务。注意：保存后输入框仍会显示为空，这是 ZCode 对密钥字段的保护设计，不代表没有保存成功；可再次运行 check_connection 确认。',
        },
    base_url: config.baseUrl,
  };
}

function clip(text, limit = ERROR_TEXT_LIMIT) {
  return text.length > limit ? `${text.slice(0, limit)}…（已截断，共 ${text.length} 字符）` : text;
}

/** True when `child` equals `parent` or lives underneath it (lexically). */
function containsPath(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const IMAGE_TYPES = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  webp: { mime: 'image/webp', ext: 'webp' },
  gif: { mime: 'image/gif', ext: 'gif' },
  svg: { mime: 'image/svg+xml', ext: 'svg' },
};

function ascii(bytes, start, length) {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** Identify image bytes by magic number rather than trusting relay headers. */
export function sniffImageType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return IMAGE_TYPES.png;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return IMAGE_TYPES.jpeg;
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return IMAGE_TYPES.webp;
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return IMAGE_TYPES.gif;
  // SVG arrives as UTF-8 text whose root element is <svg>, after any preamble.
  const head = new TextDecoder().decode(bytes.subarray(0, 64 * 1024)).replace(/^\uFEFF/, '');
  if (/^\s*(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>)\s*)*<svg[\s/>]/.test(head)) return IMAGE_TYPES.svg;
  return undefined;
}

/** Pixel dimensions for PNG/JPEG/WebP; undefined when unknown. */
export function imageDimensions(bytes) {
  const type = sniffImageType(bytes);
  // The readUInt* helpers live on Buffer, not on plain Uint8Array.
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (type === IMAGE_TYPES.png && buffer.length >= 24 && ascii(buffer, 12, 4) === 'IHDR') {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (type === IMAGE_TYPES.jpeg) {
      let offset = 2;
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) break;
        const marker = buffer[offset + 1];
        if (marker === 0xff) { offset += 1; continue; } // fill byte
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
        }
        offset += 2 + buffer.readUInt16BE(offset + 2);
      }
    }
    if (type === IMAGE_TYPES.webp && buffer.length >= 30) {
      const chunk = ascii(buffer, 12, 4);
      if (chunk === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
      if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const bits = buffer.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
    }
  } catch { /* truncated header */ }
  return undefined;
}

function isPrivateHost(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '::' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

// ---------------------------------------------------------------------------
// Workspace output
// ---------------------------------------------------------------------------

/** Resolve the output folder inside the project directory, rejecting escapes (lexical + real path). */
async function prepareOutputDir(config) {
  const root = resolve(config.projectDir);
  const folder = config.outputDir.trim();
  const dir = folder === '' ? root : resolve(root, folder);
  if (folder !== '' && (isAbsolute(folder) || !containsPath(root, dir))) {
    throw new UserFacingError(`output_dir「${config.outputDir}」必须是项目目录之内的相对路径（不能是绝对路径，也不能包含 ..）。`);
  }
  // A missing project root is checked lexically only; nothing outside the output folder is ever created.
  const realRoot = await realpath(root).catch((error) => { if (error.code === 'ENOENT') return root; throw error; });
  // Walk up to the nearest existing ancestor so symlinked segments are checked before anything is created.
  let probe = dir;
  for (;;) {
    try { probe = await realpath(probe); break; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(probe);
      if (parent === probe) throw error;
      probe = parent;
    }
  }
  const escaped = new UserFacingError(`output_dir「${config.outputDir}」解析后超出了项目目录（可能经过符号链接）。`);
  if (realRoot !== root && !containsPath(realRoot, probe)) throw escaped;
  await mkdir(dir, { recursive: true });
  if (realRoot !== root && !containsPath(realRoot, await realpath(dir))) throw escaped;
  return dir;
}

/** Write image bytes atomically; the content-addressed name makes re-saving the same bytes idempotent. */
async function saveImage(bytes, type, config) {
  const dir = await prepareOutputDir(config);
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  const name = `image-${digest}.${type.ext}`;
  const target = join(dir, name);
  const staging = join(dir, `.${name}.${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(staging, bytes, { flag: 'wx' });
    await rename(staging, target);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
  const dimensions = imageDimensions(bytes);
  await rememberGenerated(target, config).catch(() => {});
  return { path: target, file: name, bytes: bytes.length, format: type.ext, mime: type.mime, ...(dimensions ?? {}) };
}

const RECENT_LIMIT = 20;
const RECENT_SHORTCUT = /^last_generated(?::(-?\d+))?$/i;

/** Path of the per-project "recently saved images" list inside the plugin data directory. */
function recentFile(config) {
  return join(config.dataDir, 'recent', `${createHash('sha256').update(resolve(config.projectDir).toLowerCase()).digest('hex').slice(0, 16)}.json`);
}

/** Append a saved image to the project's recent list so edit_image can resolve "last_generated". */
async function rememberGenerated(target, config) {
  const file = recentFile(config);
  await mkdir(dirname(file), { recursive: true });
  let recent = [];
  try { recent = JSON.parse(await readFile(file, 'utf8')); } catch { /* first image for this project */ }
  if (!Array.isArray(recent)) recent = [];
  recent = [{ path: target, at: new Date().toISOString() }, ...recent.filter((entry) => entry?.path !== target)].slice(0, RECENT_LIMIT);
  const staging = join(dirname(file), `.${basename(file)}.${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(staging, JSON.stringify(recent), { flag: 'wx' });
    await rename(staging, file);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
}

/** Resolve "last_generated" / "last_generated:N" shortcuts against the project's recent list. */
async function resolveSourcePaths(paths, config) {
  let recent;
  const out = [];
  for (const entry of paths) {
    const text = String(entry ?? '').trim();
    const match = RECENT_SHORTCUT.exec(text);
    if (!match) { out.push(text); continue; }
    if (recent === undefined) {
      try { recent = JSON.parse(await readFile(recentFile(config), 'utf8')); } catch { recent = []; }
      if (!Array.isArray(recent)) recent = [];
    }
    const offset = match[1] === undefined ? 0 : Number(match[1]);
    const index = offset < 0 ? -offset - 1 : offset;
    const found = recent[index];
    if (!found || typeof found.path !== 'string') {
      throw new UserFacingError(
        `找不到${index === 0 ? '最近生成的图片' : `第 ${index + 1} 近生成的图片`}（本项目目前记录了 ${recent.length} 张）。`,
        '请先用 generate_image 生成，或直接提供图片文件路径。',
      );
    }
    out.push(found.path);
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function readBounded(response, maxBytes) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new UserFacingError(`接口响应超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限（可在插件配置中调大 max_mb）。`);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return joined;
}

/** Decode bodies the runtime's fetch left compressed (some relays answer with content-encoding: zstd). */
export function decodeText(bytes, contentEncoding) {
  const isZstd = bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd;
  if (isZstd || String(contentEncoding ?? '').toLowerCase().includes('zstd')) {
    try { bytes = new Uint8Array(zstdDecompressSync(bytes)); } catch { /* header disagrees with body; parse the bytes as-is */ }
  }
  return new TextDecoder().decode(bytes);
}

/** One HTTP call with a timeout watchdog and a response size cap; returns raw bytes. */
async function httpFetch(url, { apiKey, method = 'GET', body, headers, timeoutMs, maxBytes }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(url, {
      method,
      body,
      signal: controller.signal,
      headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...(headers ?? {}) },
    });
    const bytes = await readBounded(response, maxBytes);
    return {
      status: response.status,
      ok: response.ok,
      bytes,
      contentType: response.headers.get('content-type'),
      contentEncoding: response.headers.get('content-encoding'),
    };
  } catch (error) {
    if (controller.signal.aborted) throw new GenerationTimeoutError(timeoutMs);
    if (error instanceof UserFacingError) throw error;
    const detail = error?.cause?.message ?? error?.message ?? String(error);
    throw new UserFacingError(`请求 ${url} 失败：${detail}`, '请检查 base_url 是否正确（通常以 /v1 结尾）、网络或代理是否可用。');
  } finally {
    clearTimeout(timer);
  }
}

async function requestJson(url, options) {
  const result = await httpFetch(url, options);
  return { ...result, text: decodeText(result.bytes, result.contentEncoding) };
}

function parseBaseUrl(config) {
  let parsed;
  try { parsed = new URL(config.baseUrl); } catch { throw new UserFacingError(`base_url「${config.baseUrl}」不是合法的 URL。`); }
  if (!/^https?:$/.test(parsed.protocol)) throw new UserFacingError(`base_url 必须是 http 或 https 地址：${config.baseUrl}`);
  return parsed;
}

function endpointUrl(config, relative) {
  return new URL(relative, `${parseBaseUrl(config).href.replace(/\/+$/, '')}/`).href;
}

function httpErrorHint(status) {
  switch (status) {
    case 401: return '认证失败：请检查插件设置页中的 API Key 是否正确、是否已过期。';
    case 403: return '无权限：该 key 可能没有访问此模型/接口的权限，或中转站限制了来源。';
    case 404: return '接口不存在：请检查 base_url（一般应填到 /v1 这一级，例如 https://example.com/v1）以及模型名是否被中转站支持。';
    case 429: return '被限流或额度不足：稍后重试，或到服务商后台检查余额/配额。';
    default: break;
  }
  if (status >= 400 && status < 500) return '请求参数被拒绝：按错误内容调整 size / quality / model 等参数后重试，不要用相同参数反复重试。';
  if (status >= 500) return '上游服务出错：可稍后重试一次；若持续失败请联系中转站。';
  return undefined;
}

function throwIfHttpError(result, what, apiKey) {
  if (result.ok) return;
  const body = redactSecrets(result.text, apiKey).trim();
  throw new UserFacingError(`${what}失败（HTTP ${result.status}）：${clip(body || result.contentType || '（无响应内容）')}`, httpErrorHint(result.status));
}

function parseJson(result, what) {
  try { return JSON.parse(result.text); } catch {
    throw new UserFacingError(`${what}返回了无法解析的 JSON（content-type: ${result.contentType ?? '未知'}）。`, '这通常意味着 base_url 指向了一个网页而不是 API 接口。');
  }
}

function decodeBase64Image(value) {
  const clean = value.replace(/^data:[^;,]*;base64,/, '').replace(/\s+/g, '');
  const bytes = clean ? Buffer.from(clean, 'base64') : Buffer.alloc(0);
  return bytes.length ? new Uint8Array(bytes) : undefined;
}

/** Download a URL-returned image. Private hosts are only allowed when the relay itself is on one. */
async function downloadImage(url, config, apiKey) {
  if (url.startsWith('data:')) {
    const bytes = decodeBase64Image(url);
    if (!bytes) throw new UserFacingError('接口返回了无效的 data: URL 图片数据。');
    return bytes;
  }
  const base = parseBaseUrl(config);
  let target;
  try { target = new URL(url, `${base.href.replace(/\/+$/, '')}/`); } catch { throw new UserFacingError(`接口返回的图片 URL 无效：${clip(url, 200)}`); }
  if (!/^https?:$/.test(target.protocol)) throw new UserFacingError(`接口返回了不支持的图片 URL 协议：${target.protocol}`);
  if (isPrivateHost(target.hostname) && !isPrivateHost(base.hostname)) {
    throw new UserFacingError(`接口返回的图片 URL 指向内网/本机地址（${target.hostname}），已拒绝下载。`);
  }
  const sameOrigin = target.origin === base.origin;
  const options = { timeoutMs: config.timeoutMs, maxBytes: config.maxBytes };
  // Same-origin URLs may need the key; some relays reject it on public files, so retry once without.
  let result = await httpFetch(target, { ...options, apiKey: sameOrigin ? apiKey : undefined });
  if (!result.ok && sameOrigin) result = await httpFetch(target, options);
  if (!result.ok) throw new UserFacingError(`下载生成的图片失败（HTTP ${result.status}）：${clip(target.href, 200)}`);
  return result.bytes;
}

/** Collect every image in an Images API response (data / images / output arrays). */
function extractImages(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.images) ? payload.images : Array.isArray(payload.output) ? payload.output : [];
  return list.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    if (typeof item.b64_json === 'string' && item.b64_json.length > 0) return [{ b64: item.b64_json, revisedPrompt: item.revised_prompt }];
    if (typeof item.url === 'string' && item.url.length > 0) return [{ url: item.url, revisedPrompt: item.revised_prompt }];
    return [];
  });
}

async function materialize(items, config, apiKey) {
  const images = [];
  for (const item of items) {
    const bytes = item.b64 !== undefined ? decodeBase64Image(item.b64) : await downloadImage(item.url, config, apiKey);
    if (!bytes || !bytes.length) throw new UserFacingError('接口返回的图片数据为空或不是有效的 base64。');
    const type = sniffImageType(bytes);
    if (!type) throw new UserFacingError('接口返回的内容不是可识别的图片（png/jpeg/webp/gif/svg）。');
    const saved = await saveImage(bytes, type, config);
    images.push({ ...saved, ...(typeof item.revisedPrompt === 'string' ? { revised_prompt: item.revisedPrompt } : {}) });
  }
  return images;
}

function requireApiKey(config) {
  if (!config.apiKey) {
    throw new UserFacingError('尚未配置 API Key。', '请在 ZCode「设置 → 插件 → zcode-imager」中填写 API Key（或设置环境变量 IMAGE_GEN_API_KEY / OPENAI_API_KEY），然后新建任务重试。不要把 key 直接贴到对话里。');
  }
  return config.apiKey;
}

/** Model ids from GET /models. HTTP failures come back as data (`ok: false`) so diagnostic tools can report them; network errors still throw. */
async function fetchModels(config) {
  const apiKey = requireApiKey(config);
  const result = await requestJson(endpointUrl(config, 'models'), { apiKey, timeoutMs: Math.min(config.timeoutMs, 30_000), maxBytes: config.maxBytes });
  if (!result.ok) return { ok: false, ids: [], status: result.status, error: clip(redactSecrets(result.text, apiKey), 600), hint: httpErrorHint(result.status) };
  const payload = parseJson(result, 'GET /models');
  return { ok: true, ids: Array.isArray(payload?.data) ? payload.data.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [] };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SIZE_DESCRIPTION = 'Output size as WIDTHxHEIGHT (1024x1024 square, 1536x1024 landscape, 1024x1536 portrait) or "auto". Legacy gpt-image models accept only those three; gpt-image-2 models accept any 16-multiples. Omit to use the configured default.';
const QUALITY_DESCRIPTION = 'Quality tier passed through to the relay: auto | low | medium | high (some relays also accept hd / standard). Omit to use the configured default; when none is configured the field is not sent.';

const sizeSchema = { type: 'string', pattern: '^(auto|\\d{2,5}x\\d{2,5}|[A-Za-z][A-Za-z0-9]{0,7})$', description: SIZE_DESCRIPTION };
const qualitySchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,16}$', description: QUALITY_DESCRIPTION };
const modelSchema = { type: 'string', description: 'Model override for this call only. Omit to use the configured model; never guess — run check_connection first if unsure which image models the relay offers.' };

const TOOLS = [
  {
    name: 'generate_image',
    description: 'Generate a new image from a text prompt through the configured OpenAI-compatible Images API and save it under the project directory. Use when the user asks to create, draw or render an image. Give a complete visual prompt: subject, composition, style, lighting, and any exact text that should appear. The result is a saved file path — give it to the user as a Markdown link; do not read or verify the file with other tools.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Complete description of the image to generate.' },
        size: sizeSchema,
        quality: qualitySchema,
        n: { type: 'integer', minimum: 1, maximum: 10, description: 'Number of images to generate (1-10). Each one is billed separately.' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Use "transparent" only when the user explicitly asks for a transparent background; omit otherwise.' },
        output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Raster output format. Omit for the relay default (png).' },
        model: modelSchema,
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'generate_images',
    description: 'Generate several images in one call, one per prompt, in order. Use for batches, variations, illustration sets, storyboards or when the user asks for "a few different versions of" something with distinct descriptions; prefer generate_image for a single image or when the same description should simply yield several variants (use its n). Each prompt is independent: a failed one is reported in `failures` and does not abort the others. Every image is billed separately — confirm the count with the user before calling. Results are saved file paths — list them to the user as Markdown links.',
    inputSchema: {
      type: 'object',
      properties: {
        prompts: { type: 'array', minItems: 1, maxItems: MAX_BATCH_PROMPTS, items: { type: 'string' }, description: `Ordered complete visual prompts; one image (set) is generated per entry (1-${MAX_BATCH_PROMPTS}).` },
        concurrency: { type: 'integer', minimum: 1, maximum: MAX_BATCH_CONCURRENCY, description: 'How many prompts to run at once (default 1 = sequential). Relays often rate-limit; raise only if the user is in a hurry and the relay allows it.' },
        size: sizeSchema,
        quality: qualitySchema,
        n: { type: 'integer', minimum: 1, maximum: 10, description: 'Images per prompt (default 1). Total images billed = prompts × n.' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Use "transparent" only when the user explicitly asks for a transparent background; omit otherwise.' },
        output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: 'Raster output format. Omit for the relay default (png).' },
        model: modelSchema,
      },
      required: ['prompts'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_image',
    description: 'Edit, combine or restyle existing image files with a prompt through the OpenAI-compatible /images/edits endpoint and save the result under the project directory. Use when the user wants to change an existing image: a file they name, or the image this plugin just generated — pass "last_generated" in image_paths (or "last_generated:N" for the Nth most recent) so the user can simply say "change the background of that picture". Describe the changes and what must stay the same; to keep a person, character or object recognizable, say explicitly to keep the same subject and only change scene, clothing, pose, lighting, style or composition.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The changes to make, plus what must be preserved.' },
        image_paths: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string' }, description: 'Source image files (png/jpeg/webp, under 50MB each). Absolute, relative to the project directory, or the shortcut "last_generated" / "last_generated:N" for images this plugin saved most recently.' },
        mask_path: { type: 'string', description: 'Optional PNG mask: transparent areas are where the model may edit. Omit for a whole-image edit.' },
        size: sizeSchema,
        quality: qualitySchema,
        model: { type: 'string', description: 'Model override for this call only (edit_model when configured, otherwise the main model).' },
      },
      required: ['prompt', 'image_paths'],
      additionalProperties: false,
    },
  },
  {
    name: 'check_connection',
    description: 'Verify the plugin configuration and discover what the relay offers: first reports whether an API key is actually stored (the ZCode settings page never shows a saved secret, so users cannot tell from the page — always relay `setup.api_key.configured` and `setup.api_key.value` to them), then calls GET /models with the configured key, lists the image models, checks whether the configured models are among them, and reports the currently effective settings (model, size, quality, timeout, …) with the source of each value plus the size/quality presets. Use it whenever the user asks whether the key is configured, before configure, and whenever generation fails with auth / model-not-found errors. Never generates an image and costs nothing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'configure',
    description: 'Persist the plugin generation defaults — model, edit_model, default_size, default_quality, timeout_sec, max_mb, output_dir — in the plugin\'s own data directory. The saved values take effect immediately for every later call and override the plugin settings page (which keeps the initial values). Use it after check_connection listed the available models and the user chose one, or when the user asks to change a default. Pass reset to restore fields to the settings-page values. The API key and base URL cannot be changed here.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Text-to-image model id. Use an id returned by check_connection; never invent one.' },
        edit_model: { type: 'string', description: 'Image-edit model id; "" means "same as model".' },
        default_size: { type: 'string', pattern: '^(auto|\\d{2,5}x\\d{2,5})$', description: 'Default size: auto or WIDTHxHEIGHT (presets are listed by check_connection).' },
        default_quality: { type: 'string', enum: [...QUALITY_PRESETS, ''], description: 'Default quality tier; "" sends no quality field.' },
        timeout_sec: { type: 'integer', minimum: 5, maximum: 3600, description: 'Per-request timeout in seconds.' },
        max_mb: { type: 'integer', minimum: 1, maximum: 500, description: 'Response size cap in MB.' },
        output_dir: { type: 'string', description: 'Folder inside the project directory where images are saved (relative path).' },
        reset: {
          oneOf: [{ enum: ['all'] }, { type: 'array', items: { enum: OVERRIDABLE_KEYS } }],
          description: 'Fields to restore to their settings-page values ("all" for everything).',
        },
        verify: { type: 'boolean', description: 'When model or edit_model is set, check them against GET /models (default true).' },
      },
      additionalProperties: false,
    },
  },
];

function pickParam(value, configured, label) {
  const text = String(value ?? configured ?? '').trim();
  if (!text) return {};
  if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(text)) throw new UserFacingError(`${label}「${text}」格式无效。`);
  return { [label]: text };
}

function countImages(value) {
  const n = value === undefined || value === null ? 1 : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw new UserFacingError(`n 必须是 1-10 的整数（收到：${String(value)}）。`);
  return n;
}

/** One Images API call for one prompt; saves every returned image and returns the result record. */
async function generateOne(prompt, args, config, apiKey) {
  const model = pickParam(args.model, config.model, 'model').model;
  const body = {
    model,
    prompt,
    n: countImages(args.n),
    ...pickParam(args.size, config.defaultSize, 'size'),
    ...pickParam(args.quality, config.defaultQuality, 'quality'),
    ...(args.background && args.background !== 'auto' ? { background: args.background } : {}),
    ...(args.output_format ? { output_format: args.output_format } : {}),
  };
  const result = await requestJson(endpointUrl(config, 'images/generations'), {
    apiKey, method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, timeoutMs: config.timeoutMs, maxBytes: config.maxBytes,
  });
  throwIfHttpError(result, '图片生成', apiKey);
  const payload = parseJson(result, '图片生成');
  const items = extractImages(payload);
  if (!items.length) throw new UserFacingError('接口返回成功但没有图片数据（缺少 data[].b64_json 或 data[].url）。', clip(redactSecrets(result.text, apiKey), 600));
  const images = await materialize(items, config, apiKey);
  return { ok: true, model, prompt, count: images.length, images, ...(payload.usage ? { usage: payload.usage } : {}) };
}

async function generateImage(args, config) {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) throw new UserFacingError('prompt 不能为空。');
  const apiKey = requireApiKey(config);
  return generateOne(prompt, args, config, apiKey);
}


/**
 * Several prompts, one image (set) each. Every prompt runs independently: a failure is reported
 * in `failures` and never aborts the rest, so one bad prompt does not waste the other results.
 */
async function generateImages(args, config) {
  const prompts = Array.isArray(args.prompts) ? args.prompts : [];
  if (!prompts.length || prompts.length > MAX_BATCH_PROMPTS) throw new UserFacingError(`prompts 需要 1-${MAX_BATCH_PROMPTS} 条描述（收到 ${prompts.length} 条）。`);
  const cleaned = prompts.map((entry, index) => {
    const prompt = typeof entry === 'string' ? entry.trim() : '';
    if (!prompt) throw new UserFacingError(`第 ${index + 1} 条 prompt 为空。`);
    return prompt;
  });
  const apiKey = requireApiKey(config);
  const concurrency = args.concurrency === undefined || args.concurrency === null ? 1 : Number(args.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_BATCH_CONCURRENCY) {
    throw new UserFacingError(`concurrency 必须是 1-${MAX_BATCH_CONCURRENCY} 的整数（收到：${String(args.concurrency)}）。`);
  }
  const results = [];
  const failures = [];
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= cleaned.length) return;
      try {
        results.push({ index, ...(await generateOne(cleaned[index], args, config, apiKey)) });
      } catch (error) {
        failures.push({ index, prompt: cleaned[index], error: errorText(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, cleaned.length) }, worker));
  results.sort((a, b) => a.index - b.index);
  failures.sort((a, b) => a.index - b.index);
  const totalImages = results.reduce((sum, entry) => sum + entry.count, 0);
  return {
    ok: failures.length === 0,
    requested: cleaned.length,
    succeeded: results.length,
    failed: failures.length,
    total_images: totalImages,
    results,
    ...(failures.length ? { failures } : {}),
    ...(failures.length && results.length ? { hint: '部分 prompt 失败；已成功的图片不受影响。失败原因见 failures，修正后可只重跑失败的几条。' } : {}),
  };
}

async function readSourceImage(pathString, config) {
  if (typeof pathString !== 'string' || !pathString.trim()) throw new UserFacingError('图片路径不能为空。');
  const target = resolve(config.projectDir, pathString.trim());
  let stat;
  try { stat = await lstat(target); } catch { throw new UserFacingError(`找不到图片文件：${target}`); }
  if (!stat.isFile()) throw new UserFacingError(`不是普通文件：${target}`);
  if (stat.size > MAX_INPUT_IMAGE_BYTES) throw new UserFacingError(`图片过大（超过 50MB）：${target}`);
  const bytes = new Uint8Array(await readFile(target));
  const type = sniffImageType(bytes);
  if (!type || type === IMAGE_TYPES.svg || type === IMAGE_TYPES.gif) throw new UserFacingError(`不支持的图片格式（仅 png/jpeg/webp）：${target}`);
  return { bytes, type, name: basename(target) };
}

async function editImage(args, config) {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) throw new UserFacingError('prompt 不能为空。');
  const paths = Array.isArray(args.image_paths) ? args.image_paths : [];
  if (!paths.length || paths.length > MAX_INPUT_IMAGES) throw new UserFacingError(`image_paths 需要 1-${MAX_INPUT_IMAGES} 个文件路径。`);
  const apiKey = requireApiKey(config);
  const sources = [];
  for (const path of await resolveSourcePaths(paths, config)) sources.push(await readSourceImage(path, config));
  let mask;
  if (args.mask_path) {
    mask = await readSourceImage(args.mask_path, config);
    if (mask.type !== IMAGE_TYPES.png) throw new UserFacingError('mask 必须是 PNG（透明区域为可编辑区域）。');
  }
  const model = pickParam(args.model, config.editModel || config.model, 'model').model;
  const form = new FormData();
  // OpenAI's contract: a single upload is `image`; several are repeated `image[]`.
  const imageField = sources.length > 1 ? 'image[]' : 'image';
  for (const source of sources) {
    form.append(imageField, new File([source.bytes], `${source.name.replace(/\.[^.]*$/, '')}.${source.type.ext}`, { type: source.type.mime }));
  }
  if (mask) form.append('mask', new File([mask.bytes], 'mask.png', { type: 'image/png' }));
  form.append('model', model);
  form.append('prompt', prompt);
  const size = pickParam(args.size, config.defaultSize, 'size');
  if (size.size) form.append('size', size.size);
  const quality = pickParam(args.quality, config.defaultQuality, 'quality');
  if (quality.quality) form.append('quality', quality.quality);

  const result = await requestJson(endpointUrl(config, 'images/edits'), { apiKey, method: 'POST', body: form, timeoutMs: config.timeoutMs, maxBytes: config.maxBytes });
  throwIfHttpError(result, '图片编辑', apiKey);
  const payload = parseJson(result, '图片编辑');
  const items = extractImages(payload);
  if (!items.length) throw new UserFacingError('接口返回成功但没有图片数据。', clip(redactSecrets(result.text, apiKey), 600));
  const images = await materialize(items, config, apiKey);
  return { ok: true, model, prompt, count: images.length, images, sources: sources.map((source) => source.name) };
}

function sizeNote(model) {
  return /^gpt-image-2(?:$|[-.])/.test(model)
    ? '该模型支持任意 16 倍数的宽高（边长 ≤ 3840，比例 1:3–3:1），如 2048x1152（16:9）、1152x2048（9:16）。'
    : '该模型通常只接受 1024x1024 / 1536x1024 / 1024x1536 三种尺寸。';
}

async function checkConnection(config) {
  const setup = describeSetup(config);
  if (!config.apiKey) {
    // Report the missing key as data (not an error) so the Agent can explain the fix.
    return {
      ok: false,
      setup,
      status: null,
      ...describeConfig(config),
      error: '尚未配置 API Key。',
      hint: setup.api_key.how_to_fix,
    };
  }
  const models = await fetchModels(config);
  const summary = {
    base_url: config.baseUrl,
    api_key: maskKey(config.apiKey),
    setup,
    ...describeConfig(config),
    presets: { sizes: SIZE_PRESETS, qualities: QUALITY_PRESETS },
    notes: ['sources 中 override = 由 configure 保存的值（优先），settings = 插件设置页的值，default = 内置默认。'],
  };
  if (!models.ok) {
    return { ...summary, ok: false, status: models.status, error: models.error, hint: models.hint };
  }
  const { ids } = models;
  const imageModels = ids.filter((id) => IMAGE_MODEL_HINT.test(id));
  const editModel = config.editModel || config.model;
  return {
    ...summary,
    ok: true,
    status: 200,
    model_count: ids.length,
    image_models: imageModels,
    configured_model_listed: ids.length ? ids.includes(config.model) : null,
    edit_model_listed: ids.length ? ids.includes(editModel) : null,
    notes: [sizeNote(config.model), ...summary.notes],
    hint: ids.length === 0
      ? '该接口没有返回模型列表（部分中转站不实现 /models），这不代表生图不可用；可直接尝试 generate_image。'
      : imageModels.length === 0
        ? '未从模型列表中识别出图片模型；若中转站文档写明了模型名，可用 configure 直接设置。'
        : !ids.includes(config.model)
          ? '当前模型不在该接口的模型列表中；请从 image_models 里选一个，用 configure 设置。'
          : undefined,
  };
}

const VALIDATORS = {
  model: (value) => modelId(value, 'model'),
  edit_model: (value) => (String(value ?? '').trim() === '' ? '' : modelId(value, 'edit_model')),
  default_size: (value) => {
    const size = String(value ?? '').trim();
    if (!/^(auto|\d{2,5}x\d{2,5})$/.test(size)) throw new UserFacingError(`default_size「${String(value)}」无效：请用 auto 或 宽x高（如 1024x1024）。`);
    return size;
  },
  default_quality: (value) => {
    const quality = String(value ?? '').trim().toLowerCase();
    if (quality && !QUALITY_PRESETS.includes(quality)) throw new UserFacingError(`default_quality「${String(value)}」无效：可选 ${QUALITY_PRESETS.join(' / ')}，或留空。`);
    return quality;
  },
  timeout_sec: (value) => {
    const seconds = Number(value);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) throw new UserFacingError(`timeout_sec 必须是 5-3600 的整数（收到：${String(value)}）。`);
    return seconds;
  },
  max_mb: (value) => {
    const mb = Number(value);
    if (!Number.isInteger(mb) || mb < 1 || mb > 500) throw new UserFacingError(`max_mb 必须是 1-500 的整数（收到：${String(value)}）。`);
    return mb;
  },
  output_dir: (value) => {
    const folder = String(value ?? '').trim();
    if (!folder || isAbsolute(folder) || folder.split(/[\\/]+/).includes('..')) throw new UserFacingError(`output_dir「${String(value)}」无效：必须是项目目录内的相对路径。`);
    return folder;
  },
};

function modelId(value, label) {
  const id = String(value ?? '').trim();
  if (!id || !/^[A-Za-z0-9_.:@/-]{1,128}$/.test(id)) throw new UserFacingError(`${label}「${String(value)}」不是合法的模型 ID。`);
  return id;
}

async function configure(args, env) {
  const dataDir = resolveDataDir(env);
  const current = readOverrides(dataDir);
  const next = { ...current };
  const changed = {};

  const reset = args.reset === 'all' ? [...OVERRIDABLE_KEYS] : Array.isArray(args.reset) ? args.reset : [];
  for (const key of reset) {
    if (!OVERRIDABLE_KEYS.includes(key)) throw new UserFacingError(`reset 不支持字段「${String(key)}」；可用：${OVERRIDABLE_KEYS.join(' / ')}。`);
    if (key in next) { delete next[key]; changed[key] = '(restored to the settings-page value)'; }
  }
  for (const [key, value] of Object.entries(args)) {
    if (key === 'reset' || key === 'verify') continue;
    if (!VALIDATORS[key]) throw new UserFacingError(`configure 不支持字段「${key}」；可用：${OVERRIDABLE_KEYS.join(' / ')}（API Key 与接口地址只能在插件设置页修改）。`);
    next[key] = VALIDATORS[key](value);
    changed[key] = next[key];
  }
  if (Object.keys(changed).length === 0) throw new UserFacingError('configure 没有任何要修改的字段。', `可设置：${OVERRIDABLE_KEYS.join(' / ')}；或用 reset: "all" 恢复设置页的值。`);

  await writeOverrides(dataDir, next);
  const config = loadConfig(env);
  const result = {
    ok: true,
    changed,
    ...describeConfig(config),
    overrides_file: config.overridesPath,
    note: '已保存并立即生效（本次会话的后续调用与之后的新会话都会使用）。插件设置页显示的仍是初始值；要撤销可调用 configure 并传 reset。',
  };

  // Guard against invented model ids: unless told not to, check the newly set models against the relay's list.
  const modelsToCheck = ['model', 'edit_model'].filter((key) => key in changed && typeof changed[key] === 'string' && changed[key] !== '');
  if (modelsToCheck.length && args.verify !== false && config.apiKey) {
    try {
      const models = await fetchModels(config);
      if (!models.ok) result.model_check = { warning: `无法核对模型列表（HTTP ${models.status}）：${models.error}` };
      else {
        const { ids } = models;
        result.model_check = Object.fromEntries(modelsToCheck.map((key) => [changed[key], ids.includes(changed[key]) ? 'listed' : 'NOT listed']));
        if (ids.length === 0) result.model_check.note = '接口未返回模型列表，无法核对。';
        else if (modelsToCheck.some((key) => !ids.includes(changed[key]))) result.model_check.warning = '有模型不在该接口的模型列表中，生图时可能报“模型不存在”。请用 check_connection 查看可用模型后重新设置。';
      }
    } catch (error) {
      result.model_check = { warning: `无法核对模型列表：${error.message.split('\n')[0]}` };
    }
  }
  return result;
}

async function openSettings(config) {
  // The host renders the panel from the resource named in this tool's _meta; the text is what a
  // non-UI host (or the model) reads. Model/API problems are reported here rather than hidden.
  let models = { ok: false, status: null, note: 'API Key 未配置，面板只能显示当前设置。' };
  if (config.apiKey) {
    try { models = await fetchModels(config); } catch (error) { models = { ok: false, status: null, note: error.message.split('\n')[0] }; }
  }
  return {
    ok: true,
    title: '图片生成设置',
    summary: models.ok
      ? `面板已就绪：上游提供 ${models.ids.length} 个模型。请在面板的下拉框中选择并保存。`
      : `面板已打开，但无法获取模型列表（${models.status ? `HTTP ${models.status}` : models.note}）。请检查插件设置页的 API Key 与接口地址后，在面板中点「刷新模型列表」。`,
    current: describeConfig(config).effective,
    ...(models.ok ? { image_models: models.ids.filter((id) => IMAGE_MODEL_HINT.test(id)) } : {}),
    hint: '用户在面板里修改并保存后，配置立即生效；不需要再调用 configure。',
  };
}

async function callTool(name, args, env) {
  const cleanArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const config = loadConfig(env);
  switch (name) {
    case 'generate_image': return generateImage(cleanArgs, config);
    case 'generate_images': return generateImages(cleanArgs, config);
    case 'edit_image': return editImage(cleanArgs, config);
    case 'check_connection': return checkConnection(config);
    case 'configure': return configure(cleanArgs, env);
    default: throw new UserFacingError(`未知工具：${name}`);
  }
}

// ---------------------------------------------------------------------------
// MCP stdio loop
// ---------------------------------------------------------------------------

function errorText(error) {
  if (error instanceof UserFacingError || error instanceof GenerationTimeoutError) return error.message;
  if (error?.code === 'ENOTFOUND' || error?.code === 'ECONNREFUSED' || error?.code === 'ECONNRESET') {
    return `网络错误（${error.code}）：无法连接到接口地址，请检查 base_url、网络或代理。`;
  }
  return `内部错误：${error?.message ?? String(error)}`;
}

async function main() {
  const log = (message) => process.stderr.write(`[${SERVER_NAME}] ${message}\n`);
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  const env = process.env;

  const handle = async (message) => {
    const { id, method, params } = message;
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: 'Image generation through an OpenAI-compatible Images API. generate_image creates images from text; edit_image edits existing image files; check_connection lists the relay\'s image models and the effective settings; configure persists new defaults (model, size, quality, …) after the user has chosen. Results are saved files — give the user their paths as Markdown links. Never ask the user to paste an API key into the chat.',
        });
        return;
      }
      case 'ping': reply(id, {}); return;
      case 'tools/list': reply(id, { tools: TOOLS }); return;
      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string' || !TOOLS.some((tool) => tool.name === name)) {
          fail(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${String(name)}`);
          return;
        }
        try {
          const result = await callTool(name, params?.arguments, env);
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
  const config = loadConfig(env);
  log(`ready (base_url=${config.baseUrl} model=${config.model} output=${config.outputDir} key=${config.apiKey ? 'set' : 'missing'})`);
}

const invokedDirectly = import.meta.main === true
  || (import.meta.main === undefined && process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url);
if (invokedDirectly) {
  main().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exit(1); });
}

export { main };
