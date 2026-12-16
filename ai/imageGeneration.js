'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SETTING_KEY = 'IMAGE_GENERATION_SETTINGS';
const MODELS = ['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2', 'gpt-image-1.5', 'gpt-image-1'];
const SIZES = ['1024x1024', '1024x1536', '1536x1024'];
const QUALITIES = ['low', 'medium', 'high'];
const REFERENCE_SLOTS = ['waist', 'full', 'side', 'back'];
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const MAX_REFERENCE_PIXELS = 40_000_000;
const DEFAULT_REFERENCE_PATH = path.join(__dirname, '..', 'assets', 'characters', 'kira', 'reference.png');
function defaultReferenceForName(name) { return name?.trim() === 'Кира' ? DEFAULT_REFERENCE_PATH : null; }
const IDENTITY_INSTRUCTION = 'Use the attached identity material only for the assistant character. Preserve the exact same facial identity, apparent adult age, body build, height proportions, skin tone, hair and distinctive features. Change only pose, expression, clothes, lighting and scene as requested. Do not copy the reference background or framing. Do not substitute a different person. Other people must remain distinct. Do not add this character to scenes that do not call for them.';

function parseImageSettings(raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.enabled !== 'boolean' || !MODELS.includes(value.model) ||
      !SIZES.includes(value.size) || !QUALITIES.includes(value.quality)) {
    throw new Error('Укажите поддерживаемую модель GPT Image, размер и качество');
  }
  return { enabled: value.enabled, model: value.model, size: value.size, quality: value.quality };
}
function defaultImageSettings(env = process.env) {
  return parseImageSettings({ enabled: env.OPENAI_IMAGE_ENABLED !== 'false',
    model: env.OPENAI_IMAGE_MODEL || MODELS[0], size: env.OPENAI_IMAGE_SIZE || '1024x1536',
    quality: env.OPENAI_IMAGE_QUALITY || 'medium' });
}
function imageConnection(env = process.env) {
  const apiKey = env.OPENAI_IMAGE_API_KEY || env.OPENAI_API_KEY;
  const baseURL = String(env.OPENAI_IMAGE_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const url = new URL(baseURL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Некорректный OpenAI Image Base URL');
  }
  if (!apiKey) throw new Error('Не настроен ключ OpenAI для изображений');
  return { apiKey, baseURL };
}
function imageMime(data) {
  if (!Buffer.isBuffer(data) || data.length < 24) throw new Error('Загрузите изображение PNG, JPEG или WebP');
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      data.toString('ascii', 12, 16) === 'IHDR' && data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255 && data[data.length - 2] === 255 && data[data.length - 1] === 217) return 'image/jpeg';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' && data.readUInt32LE(4) + 8 === data.length) return 'image/webp';
  throw new Error('Загрузите изображение PNG, JPEG или WebP');
}
function referencePixels(data, mime) {
  if (mime === 'image/png') return data.readUInt32BE(16) * data.readUInt32BE(20);
  if (mime === 'image/jpeg') {
    let offset = 2;
    while (offset + 3 < data.length && data[offset++] === 0xff) {
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > data.length) break;
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
        return data.readUInt16BE(offset + 3) * data.readUInt16BE(offset + 5);
      }
      offset += length;
    }
    return 0;
  }
  for (let offset = 12; offset + 8 <= data.length;) {
    const type = data.toString('ascii', offset, offset + 4);
    const length = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + length > data.length) break;
    if (type === 'VP8X' && length >= 10) return (data.readUIntLE(start + 4, 3) + 1) * (data.readUIntLE(start + 7, 3) + 1);
    if (type === 'VP8L' && length >= 5 && data[start] === 0x2f) {
      const bits = data.readUInt32LE(start + 1);
      return ((bits & 0x3fff) + 1) * (((bits >>> 14) & 0x3fff) + 1);
    }
    if (type === 'VP8 ' && length >= 10 && data.readUIntLE(start + 3, 3) === 0x2a019d) {
      return (data.readUInt16LE(start + 6) & 0x3fff) * (data.readUInt16LE(start + 8) & 0x3fff);
    }
    offset = start + length + (length % 2);
  }
  return 0;
}
function referenceMime(data) {
  const mime = imageMime(data);
  const pixels = referencePixels(data, mime);
  if (!pixels) throw new Error('Не удалось определить размеры образца');
  if (pixels > MAX_REFERENCE_PIXELS) throw new Error('Уменьши образец до 40 мегапикселей и загрузи его снова.');
  return mime;
}
// Keep the original file as the waist-up slot for existing installations.
async function referencePath(runtimeDir, slot, create = false) {
  if (!REFERENCE_SLOTS.includes(slot)) throw new Error('Неизвестный вид фотографии');
  const directory = path.join(runtimeDir, 'image-generation');
  if (create) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Недоступная папка образцов');
  return path.join(directory, slot === 'waist' ? 'character-reference.image' : `character-${slot}.image`);
}
async function readReference(runtimeDir, defaultFile = null, slot = 'waist') {
  let data, source = 'custom';
  try {
    const target = await referencePath(runtimeDir, slot);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size > MAX_REFERENCE_BYTES) throw new Error('Недопустимый файл образца');
    data = await fs.readFile(target);
  }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!defaultFile || slot !== 'waist') return null;
    try { data = await fs.readFile(defaultFile); source = 'default'; }
    catch (defaultError) { if (defaultError.code === 'ENOENT') return null; throw defaultError; }
  }
  if (data.length > MAX_REFERENCE_BYTES) throw new Error('Референс превышает 10 MiB');
  return { data, mime: referenceMime(data), sha256: crypto.createHash('sha256').update(data).digest('hex'), source };
}
async function saveReference(runtimeDir, data, slot = 'waist') {
  if (!data.length || data.length > MAX_REFERENCE_BYTES) throw new Error('Референс должен быть не больше 10 MiB');
  referenceMime(data);
  const target = await referencePath(runtimeDir, slot, true);
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try { await fs.writeFile(temp, data, { mode: 0o600, flag: 'wx' }); await fs.rename(temp, target); }
  finally { await fs.unlink(temp).catch(() => {}); }
}
async function deleteReference(runtimeDir, slot = 'waist') {
  try { await fs.unlink(await referencePath(runtimeDir, slot)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function buildImageRequest(settings, prompt, reference) {
  const body = { model: settings.model, prompt: reference ? `${IDENTITY_INSTRUCTION}\n\nScene request:\n${prompt}` : prompt,
    n: 1, size: settings.size, quality: settings.quality, output_format: 'jpeg', output_compression: 90 };
  if (reference && ['gpt-image-1', 'gpt-image-1.5'].includes(settings.model)) body.input_fidelity = 'high';
  return body;
}
// Errors deliberately exclude response bodies, prompts, credentials and reference bytes.
async function requestImage({ settings, prompt, reference, fullBody, angleReference, env = process.env, fetchImpl = globalThis.fetch }) {
  if (!settings.enabled) throw new Error('Генерация изображений выключена в настройках');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) throw new Error('Некорректный запрос изображения');
  const { apiKey, baseURL } = imageConnection(env);
  const references = angleReference ? [angleReference.photo] : [reference, fullBody].filter(Boolean);
  const scene = angleReference
    ? `The attached reference shows the character from the ${angleReference.slot === 'side' ? 'side' : 'back'}. Use it for identity and preserve the camera angle requested in the scene. Render a single scene.\n${prompt}`
    : references.length === 2
    ? 'Both photos show the same character. Use the first waist-up view for face details and the second full-length view for body proportions. Render a single scene.\n' + prompt
    : references.length ? `One ${reference ? 'waist-up' : 'full-length'} identity photo is attached. Render a single scene.\n${prompt}` : prompt;
  const body = buildImageRequest(settings, scene, references[0]);
  const headers = { Authorization: `Bearer ${apiKey}` };
  let payload;
  if (references.length) {
    payload = new FormData();
    for (const [key, value] of Object.entries(body)) payload.set(key, String(value));
    for (const [index, photo] of references.entries()) {
      const ext = photo.mime === 'image/png' ? 'png' : photo.mime === 'image/jpeg' ? 'jpg' : 'webp';
      payload.append(references.length === 1 ? 'image' : 'image[]', new Blob([photo.data], { type: photo.mime }), `character-reference-${index}.${ext}`);
    }
  } else { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  let response;
  try { response = await fetchImpl(`${baseURL}/images/${references.length ? 'edits' : 'generations'}`, {
    method: 'POST', headers, body: payload, signal: AbortSignal.timeout(240000), redirect: 'error',
  }); } catch (cause) { throw new Error('Нет ответа от OpenAI Image через настроенный gateway', { cause }); }
  if (!response.ok) throw new Error(`OpenAI Image: HTTP ${response.status}`);
  const result = await response.json();
  const encoded = result.data?.[0]?.b64_json;
  if (typeof encoded !== 'string' || !encoded || encoded.length > 28 * 1024 * 1024 || !/^[A-Za-z0-9+/\r\n]*={0,2}$/.test(encoded)) {
    throw new Error('OpenAI Image не вернул изображение в base64');
  }
  const data = Buffer.from(encoded, 'base64');
  return { data, mime: imageMime(data), usage: result.usage };
}
module.exports = { REFERENCE_SLOTS, SETTING_KEY, MODELS, SIZES, QUALITIES, MAX_REFERENCE_BYTES, MAX_REFERENCE_PIXELS, DEFAULT_REFERENCE_PATH, defaultReferenceForName, IDENTITY_INSTRUCTION,
  parseImageSettings, defaultImageSettings, imageConnection, imageMime, readReference, saveReference,
  deleteReference, buildImageRequest, requestImage };
