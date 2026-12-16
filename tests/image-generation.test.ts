import assert from 'node:assert/strict';
import { test } from 'node:test';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InputFile } from 'grammy';
import { defaultImageSettings, parseImageSettings, imageConnection, requestImage, saveReference, readReference, defaultReferenceForName, deleteReference, buildImageRequest } from '../ai/imageGeneration';
import { parseImagePromptPlan } from '../utils/imagePromptPlan';
import { generatedImageInput } from '../utils/generatedImage';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAE0lEQVR4nGP8//8/AwMDCwMYAAAkFAMDuxa40wAAAABJRU5ErkJggg==', 'base64');
const oversizedPng = Buffer.from(png);
oversizedPng.writeUInt32BE(6500, 16);
oversizedPng.writeUInt32BE(6500, 20);
const env = { OPENAI_API_KEY: 'synthetic-key', OPENAI_BASE_URL: 'http://gateway.invalid/v1' };
const settings = defaultImageSettings({});

test('image settings are independent from text presets and connection inherits the gateway', () => {
  assert.equal(settings.model, 'gpt-image-2.5-sunburst');
  assert.deepEqual(imageConnection(env), { apiKey: env.OPENAI_API_KEY, baseURL: env.OPENAI_BASE_URL });
  assert.deepEqual(imageConnection({ ...env, OPENAI_IMAGE_API_KEY: 'synthetic-image-key', OPENAI_IMAGE_BASE_URL: 'https://images.invalid/v1/' }), { apiKey: 'synthetic-image-key', baseURL: 'https://images.invalid/v1' });
  const credentialUrl = new URL('https://gateway.invalid/v1');
  credentialUrl.username = 'synthetic-user'; credentialUrl.password = 'synthetic-password';
  assert.throws(() => imageConnection({ OPENAI_API_KEY: 'synthetic-key', OPENAI_BASE_URL: credentialUrl.href }));
  for (const value of [{ ...settings, model: 'local-text' }, { ...settings, quality: 'unbounded' }, { ...settings, enabled: 'true' }]) assert.throws(() => parseImageSettings(value));
});

test('one planning response carries both the scene and character presence; ambiguous output fails closed', () => {
  assert.deepEqual(parseImagePromptPlan('{"prompt":"A cat on a sofa", "includesCharacter":false}'), { prompt: 'A cat on a sofa', includesCharacter: false });
  assert.equal(parseImagePromptPlan('```json\n{"prompt":"The assistant with a cat", "includesCharacter":true}\n```').includesCharacter, true);
  assert.throws(() => parseImagePromptPlan('{"prompt":"A portrait"}'));
  assert.throws(() => parseImagePromptPlan('{"prompt":"", "includesCharacter":true}'));
  assert.deepEqual(parseImagePromptPlan('{"prompt":"Full-length photo in a library","includesCharacter":true,"referenceFraming":"full","photoReply":"  Листаю книгу.  "}'),
    { prompt: 'Full-length photo in a library', includesCharacter: true, referenceFraming: 'full', photoReply: 'Листаю книгу.' });
  for (const [referenceFraming, prompt] of [['side', 'Profile portrait'], ['back', 'Full-length view from behind']]) {
    assert.equal(parseImagePromptPlan(JSON.stringify({ prompt, includesCharacter: true, referenceFraming })).referenceFraming, referenceFraming);
  }
  assert.deepEqual(parseImagePromptPlan('{"prompt":"Portrait","includesCharacter":true,"referenceFraming":"unknown","photoReply":"A private English prompt"}'),
    { prompt: 'Portrait', includesCharacter: true });
});

test('generic image uses generations with base64 output and never sends a character reference', async () => {
  let calls = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(url, 'http://gateway.invalid/v1/images/generations');
    const body = JSON.parse(init.body as string);
    assert.equal(body.prompt, 'A cat on a sofa');
    assert.equal(body.model, settings.model);
    assert.equal(body.n, 1);
    assert.equal(body.output_format, 'jpeg');
    assert.equal(body.input_fidelity, undefined);
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  }) as typeof fetch;
  assert.deepEqual((await requestImage({ settings, prompt: 'A cat on a sofa', env, fetchImpl })).data, png);
  assert.equal(calls, 1);
});

test('character images upload the actual reference bytes to edits and keep face, age and proportions', async () => {
  const reference = { data: png, mime: 'image/png' };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://gateway.invalid/v1/images/edits');
    const body = init.body as FormData;
    assert.match(body.get('prompt') as string, /facial identity.*adult age.*body build.*proportions/);
    assert.equal(body.get('input_fidelity'), null);
    const file = body.get('image') as Blob;
    assert.equal(file.type, 'image/png');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  }) as typeof fetch;
  await requestImage({ settings, prompt: 'The assistant and another adult at a cafe', reference, env, fetchImpl });
  assert.equal(buildImageRequest({ ...settings, model: 'gpt-image-1.5' }, 'scene', reference).input_fidelity, 'high');
  assert.equal(buildImageRequest({ ...settings, model: 'gpt-image-2' }, 'scene', reference).input_fidelity, undefined);
});

test('the gateway keeps trusted quota errors available without exposing request data', async () => {
  const { ApiError } = await import('../api/contracts');
  const { accountPolicyError } = await import('../ai/accountPolicy');
  const denial = new ApiError(429, 'operation_limit_exceeded', 'synthetic private data');
  await assert.rejects(requestImage({ settings, prompt: 'scene', env, fetchImpl: async () => { throw denial; } }),
    (error: Error) => accountPolicyError(error) === denial && !error.message.includes('private'));
});

test('failed image requests do not retry, change provider, download URLs or expose response bodies', async () => {
  let calls = 0;
  const fetchImpl = (async () => { calls++; return new Response('synthetic-private-body', { status: 403 }); }) as typeof fetch;
  await assert.rejects(requestImage({ settings, prompt: 'scene', env, fetchImpl }), /^Error: OpenAI Image: HTTP 403$/);
  assert.equal(calls, 1);
  await assert.rejects(requestImage({ settings: { ...settings, enabled: false }, prompt: 'scene', env, fetchImpl }));
  assert.equal(calls, 1);
  await assert.rejects(requestImage({ settings, prompt: 'scene', env,
    fetchImpl: (async () => new Response(JSON.stringify({ data: [{ url: 'http://private.invalid/file' }] }))) as typeof fetch }), /base64/);
});

test('canonical reference is private, atomic and refreshes immediately; invalid replacement preserves it', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-image-reference-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.equal(await readReference(directory, null), null);
  await saveReference(directory, png);
  assert.deepEqual((await readReference(directory))?.data, png);
  const target = path.join(directory, 'image-generation', 'character-reference.image');
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
  await assert.rejects(saveReference(directory, Buffer.from('<svg>not an image</svg>')));
  await assert.rejects(saveReference(directory, oversizedPng), /40 мегапикселей/);
  assert.deepEqual((await readReference(directory))?.data, png);
  await deleteReference(directory);
  assert.equal(await readReference(directory, null), null);
});

test('explicit Kira profile has the product reference; private overrides win and reset restores it', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-default-reference-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.equal(await readReference(directory), null);
  const initial = await readReference(directory, defaultReferenceForName('Кира'));
  assert.ok(initial);
  assert.equal(initial.source, 'default');
  await saveReference(directory, png);
  const custom = await readReference(directory);
  assert.equal(custom?.source, 'custom');
  assert.deepEqual(custom?.data, png);
  await deleteReference(directory);
  const restored = await readReference(directory, defaultReferenceForName('Кира'));
  assert.equal(restored?.source, 'default');
  assert.equal(restored?.sha256, initial.sha256);
  assert.deepEqual(restored?.data, initial.data);
  assert.equal(await readReference(directory, path.join(directory, 'missing-default.png')), null);
});

test('a different assistant never inherits the shipped portrait', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-reference-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.equal(defaultReferenceForName('Салем'), null);
  assert.equal(await readReference(directory, defaultReferenceForName('Салем')), null);
  assert.equal((await readReference(directory, defaultReferenceForName('Кира')))?.source, 'default');
  await saveReference(directory, png);
  assert.equal((await readReference(directory, defaultReferenceForName('Салем')))?.source, 'custom');
});

test('runtime requires a reference for character scenes and transports generated bytes as an InputFile', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-image-service-'));
  const previous = process.env.KIRA_RUNTIME_DATA_DIR;
  const previousFetch = globalThis.fetch;
  process.env.KIRA_RUNTIME_DATA_DIR = directory;
  const service = require('../services/imageGenerationService');
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] })); }) as typeof fetch;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.KIRA_RUNTIME_DATA_DIR; else process.env.KIRA_RUNTIME_DATA_DIR = previous;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const imageModule = require('../ai/imageGeneration');
  const originalReader = imageModule.readReference;
  imageModule.readReference = async () => null;
  try { await assert.rejects(service.generateOpenAiImage('A character portrait', true), service.CharacterReferenceRequiredError); }
  finally { imageModule.readReference = originalReader; }
  assert.equal(calls, 0);
  await saveReference(directory, png);
  const filename = await service.generateOpenAiImage('The character outside', true);
  assert.equal(calls, 1);
  assert.deepEqual(await fs.readFile(filename), png);
  const input = generatedImageInput({ generatedImagePath: filename });
  assert.ok(input instanceof InputFile);
  const raw = await input.toRaw();
  const chunks: Buffer[] = [];
  if (raw instanceof Uint8Array) chunks.push(Buffer.from(raw));
  else for await (const chunk of raw) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), png);
  await deleteReference(directory);
  await assert.rejects(service.generateOpenAiImage('The same character without a personal reference', true), service.CharacterReferenceRequiredError);
  assert.equal(calls, 1);
  const fullBody = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP8y0AaYCFR/aiGUQ1DSAMAaAABO/WgKQIAAAAASUVORK5CYII=', 'base64');
  const requests: RequestInit[] = [];
  globalThis.fetch = (async (_url, init) => {
    requests.push(init!);
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  }) as typeof fetch;
  await saveReference(directory, fullBody, 'full');
  await service.generateOpenAiImage('The character in the park', true, 'waist');
  const single = requests[0].body as FormData;
  assert.match(String(single.get('prompt')), /One full-length identity photo/);
  assert.deepEqual(Buffer.from(await (single.get('image') as Blob).arrayBuffer()), fullBody);
  await saveReference(directory, png);
  await t.test('a stalled decoder does not hide the other usable reference', async t => {
    const preview = require('../services/photoPreview');
    const original = preview.validatePhotoReference;
    let bothUnavailable = false;
    t.mock.method(preview, 'validatePhotoReference', async (data: Buffer) => {
      if (bothUnavailable || data.equals(png)) throw new preview.PhotoDecoderUnavailableError();
      return original(data);
    });
    const result = await service.loadPhotoReferences();
    assert.equal(result.waist, null);
    assert.deepEqual(result.full?.data, fullBody);
    assert.equal(result.decoderUnavailable, true);
    bothUnavailable = true;
    await assert.rejects(service.generateOpenAiImage('The character walking', true), /не удалось проверить образец/);
    assert.equal(requests.length, 1);
  });
  await service.generateOpenAiImage('The character walking', true, 'both');
  const pair = requests[1].body as FormData;
  assert.match(String(pair.get('prompt')), /same character.*waist-up.*full-length/);
  assert.deepEqual(await Promise.all(pair.getAll('image[]').map(async photo => Buffer.from(await (photo as Blob).arrayBuffer()))), [png, fullBody]);
  await service.generateOpenAiImage('An ordinary selfie', true, 'waist');
  await service.generateOpenAiImage('A head-to-toe portrait', true, 'full');
  for (const [index, bytes] of [[2, png], [3, fullBody]] as const) {
    const body = requests[index].body as FormData;
    assert.deepEqual(Buffer.from(await (body.get('image') as Blob).arrayBuffer()), bytes);
    assert.equal(body.getAll('image[]').length, 0);
  }
  await saveReference(directory, png.subarray(0, 30), 'full');
  const partial = await service.loadPhotoReferences();
  assert.equal(partial.damaged, true);
  assert.equal(partial.full, null);
  assert.deepEqual(partial.waist.data, png);
  await saveReference(directory, png.subarray(0, 30));
  await assert.rejects(service.generateOpenAiImage('Broken', true), /Замени/);
  assert.equal(requests.length, 4);
  await assert.rejects(service.generateOpenAiImage('The character at the park, full length', true, 'full', undefined, partial), /Образцы внешности изменились/);
  await saveReference(directory, fullBody);
  await assert.rejects(service.generateOpenAiImage('The character at the park, full length', true, 'full', undefined, partial), /Образцы внешности изменились/);
  assert.equal(requests.length, 4);
  await saveReference(directory, png);
  await service.generateOpenAiImage('The character at the park, full length', true, 'full', undefined, partial);
  assert.match(String((requests[4].body as FormData).get('prompt')), /One waist-up identity photo/);
  await deleteReference(directory, 'full');
  assert.deepEqual(Buffer.from(await ((requests[4].body as FormData).get('image') as Blob).arrayBuffer()), png);
  await t.test('deleting a reference while the account send is waiting suppresses the outbound request', async t => {
    const policy = require('../ai/accountPolicy');
    let admit!: () => void;
    let waiting!: () => void;
    const gate = new Promise<void>(resolve => { admit = resolve; });
    const inPolicy = new Promise<void>(resolve => { waiting = resolve; });
    t.mock.method(policy, 'accountPolicyFetch', (_provider: string, send: typeof fetch, assertCurrent: () => Promise<void>) =>
      async (...args: Parameters<typeof fetch>) => {
        await assertCurrent();
        waiting();
        await gate;
        await assertCurrent();
        return send(...args);
      });
    const pending = service.generateOpenAiImage('The character in the park', true, 'waist', undefined, partial);
    await Promise.race([inPolicy, pending]);
    await deleteReference(directory);
    admit();
    await assert.rejects(pending, /Образцы внешности изменились/);
    assert.equal(requests.length, 5);
  });
  await service.generateOpenAiImage('Forest', false, 'full');
  assert.equal(JSON.parse(requests[5].body as string).prompt, 'Forest');
  assert.equal(requests.length, 6);
  assert.equal(generatedImageInput({ generatedImageUrl: 'https://maps.invalid/static' }), 'https://maps.invalid/static');

  await assert.rejects(service.generateOpenAiImage('Expired retry', false, 'both', undefined, undefined, settings, '2000-01-01'));
  assert.equal(requests.length, 6);
  await t.test('side and back scenes send the matching image and fall back to existing photos', async () => {
    const singlePhoto = async (prompt: string, slot: 'side' | 'back' | 'waist') => {
      await service.generateOpenAiImage(prompt, true, slot);
      const body = requests.pop()!.body as FormData;
      assert.equal(body.getAll('image[]').length, 0);
      return { bytes: Buffer.from(await (body.get('image') as Blob).arrayBuffer()), prompt: String(body.get('prompt')) };
    };
    await saveReference(directory, fullBody, 'side');
    const back = png;
    await saveReference(directory, png);
    await saveReference(directory, back, 'back');
    const sidePhoto = await singlePhoto('The character in profile', 'side');
    assert.deepEqual(sidePhoto.bytes, fullBody);
    assert.match(sidePhoto.prompt, /reference shows the character from the side/);
    const rearPhoto = await singlePhoto('The character seen from behind', 'back');
    assert.deepEqual(rearPhoto.bytes, back);
    assert.match(rearPhoto.prompt, /reference shows the character from the back/);
    assert.deepEqual((await singlePhoto('An ordinary selfie', 'waist')).bytes, png);
    await service.generateOpenAiImage('Forest', false, 'back');
    assert.deepEqual(JSON.parse(requests.pop()!.body as string).prompt, 'Forest');
    const snapshot = await service.loadPhotoReferences();
    await saveReference(directory, png.subarray(0, 30), 'back');
    await assert.rejects(service.generateOpenAiImage('Back view', true, 'back', undefined, snapshot), /Образцы внешности изменились/);
    assert.deepEqual((await singlePhoto('Back view', 'back')).bytes, png);
    await deleteReference(directory, 'back');
    assert.deepEqual((await singlePhoto('The character seen from behind', 'back')).bytes, png);
    await deleteReference(directory, 'waist');
    assert.deepEqual((await singlePhoto('Character portrait', 'waist')).bytes, fullBody);
    await deleteReference(directory, 'side');
  });

  const generated = path.dirname(filename);
  const originalFiles = (await fs.readdir(generated)).sort();
  const reply = () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  const reason = new Error('Image generation cancelled');
  await t.test('pre-aborted generation does not reach the image gateway', async () => {
    await assert.rejects(service.generateOpenAiImage('Forest', false, undefined, AbortSignal.abort(reason)), reason);
    assert.equal(requests.length, 6);
  });
  await t.test('the gateway request stops on cancellation and retains its own timeout', async t => {
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    let requestStarted: () => void;
    let started: Promise<void>;
    const gateway = t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      assert.ok(init.signal);
      const requestSignal = init.signal;
      requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
      requestStarted();
    }));
    const cancelled = new AbortController();
    started = new Promise(resolve => { requestStarted = resolve; });
    const pending = service.generateOpenAiImage('Forest', false, undefined, cancelled.signal);
    await Promise.race([started, pending]);
    cancelled.abort(reason);
    await assert.rejects(pending, reason);
    assert.equal(gateway.mock.callCount(), 1);
    assert.equal(deadline.signal.aborted, false);

    const active = new AbortController();
    started = new Promise(resolve => { requestStarted = resolve; });
    const timingOut = service.generateOpenAiImage('Forest', false, undefined, active.signal);
    await Promise.race([started, timingOut]);
    deadline.abort(new DOMException('Image gateway timeout', 'TimeoutError'));
    await assert.rejects(timingOut, /Нет ответа от OpenAI Image/);
    assert.equal(gateway.mock.callCount(), 2);
    assert.equal(timeout.mock.calls[1].arguments[0], 240_000);
    assert.equal(active.signal.aborted, false);
  });
  await t.test('a response arriving after cancellation is not saved', async t => {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async () => {
      controller.abort(reason);
      return reply();
    });
    await assert.rejects(service.generateOpenAiImage('Forest', false, undefined, controller.signal), reason);
    assert.deepEqual((await fs.readdir(generated)).sort(), originalFiles);
  });
  await t.test('cancellation while opening the output removes the generated file', async t => {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async () => reply());
    const open = fs.open;
    t.mock.method(fs, 'open', async (file: string, flags: string, mode: number) => {
      const handle = await open(file, flags, mode);
      controller.abort(reason);
      return handle;
    });
    await assert.rejects(service.generateOpenAiImage('Forest', false, undefined, controller.signal), reason);
    assert.deepEqual((await fs.readdir(generated)).sort(), originalFiles);
  });
});

test('settings refresh reads once per pending connection, times out and can recover', async t => {
  const { AppDataSource } = await import('../data-source');
  const { getImageSettings } = await import('../services/imageGenerationService');
  const initialized = AppDataSource.isInitialized;
  Object.assign(AppDataSource, { isInitialized: true });
  t.after(() => Object.assign(AppDataSource, { isInitialized: initialized }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  type Transaction = (tx: { query: (sql: string, args?: unknown[]) => Promise<unknown> }) => Promise<unknown>;
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  const query = t.mock.fn(async (_sql: string, args?: unknown[]) => args ? [{ value: settings }] : []);
  let canConnect = false;
  const transaction = t.mock.method(AppDataSource, 'transaction', async (work: Transaction) => {
    if (!canConnect) await stalled;
    return work({ query });
  });
  const first = getImageSettings(true);
  const concurrent = getImageSettings(true);
  const rejected = Promise.all([assert.rejects(first, /timeout/), assert.rejects(concurrent, /timeout/)]);
  t.mock.timers.tick(3000);
  await rejected;
  await assert.rejects(getImageSettings(true), /timeout/);
  assert.equal(transaction.mock.callCount(), 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(query.mock.callCount(), 0, 'an expired acquisition never starts a query');
  canConnect = true;
  assert.deepEqual(await getImageSettings(true), settings);
  assert.equal(transaction.mock.callCount(), 2);
  assert.deepEqual(query.mock.calls.map(call => call.arguments), [
    ["SET LOCAL statement_timeout = '1000ms'"],
    ['SELECT value FROM bot_settings WHERE key = $1', ['IMAGE_GENERATION_SETTINGS']],
  ]);
});

test('admin can manage private photos independently and never mixes them with the default face', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-photos-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = require('../admin-panel/node_modules/express')();
  require('../admin-panel/imageGeneration').registerImageGenerationRoutes(app, {
    requireAuth: (req: any, res: any, next: () => void) => req.headers.authorization === 'fixture' ? next() : res.sendStatus(401),
    getEnvironment: () => ({ KIRA_RUNTIME_DATA_DIR: directory }),
    characterName: () => 'Кира', readEnvFile: () => ({}), ensureBotSettingsTable: async () => {},
    createDbPool: () => ({ query: async () => ({ rows: [] }), end: async () => {} }),
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/image-generation`;
  const api = (suffix: string, method = 'GET', body?: Buffer) => fetch(base + suffix, {
    method, headers: { authorization: 'fixture', 'content-type': 'application/octet-stream' },
    body: body && new Uint8Array(body),
  });
  const full = '/reference?slot=full';
  const waist = '/reference';
  const other = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
  assert.equal((await fetch(base + full)).status, 401);
  assert.equal((await api('/reference?slot=../invalid', 'POST', png)).status, 400);
  for (const slot of ['side', 'back']) {
    const url = `/reference?slot=${slot}`;
    assert.equal((await fetch(base + url)).status, 401);
    assert.equal((await api(url)).status, 404);
    assert.equal((await api(url, 'POST', other)).status, 200);
    assert.equal((await api(waist)).status, 404);
    assert.equal((await api(url, 'POST', png)).status, 200);
    const preview = await api(url);
    assert.equal(preview.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
    const state = await (await api('')).json() as any;
    assert.equal(state[slot].source, 'custom');
    assert.equal((await api(url, 'DELETE')).status, 200);
    assert.equal((await api(url)).status, 404);
  }
  assert.equal((await api(full, 'POST', other)).status, 200);
  assert.equal((await api(waist)).status, 404);
  assert.equal((await api(waist, 'POST', png)).status, 200);
  assert.equal((await api(full, 'POST', Buffer.from('invalid'))).status, 400);
  const badSize = await api(full, 'POST', oversizedPng);
  assert.equal(badSize.status, 400);
  assert.ok((await badSize.json() as { error: string }).error);
  const state = await (await api('')).json() as any;
  assert.equal(state.fullBody.source, 'custom');
  assert.equal(state.reference.source, 'custom');
  assert.notEqual(state.reference.sha256, state.fullBody.sha256);
  const preview = await api(full);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), other);
  const corrupt = async (name: string) => fs.writeFile(path.join(directory, 'image-generation', name), 'broken');
  await corrupt('character-reference.image');
  const badWaist = await (await api('')).json() as any;
  assert.equal(badWaist.reference.unavailable, true);
  assert.equal(badWaist.fullBody.present, true);
  assert.equal((await api(waist)).status, 500);
  assert.deepEqual(Buffer.from(await (await api(full)).arrayBuffer()), other);
  assert.equal((await api(waist, 'POST', png)).status, 200);
  await corrupt('character-full.image');
  const badFull = await (await api('')).json() as any;
  assert.equal(badFull.fullBody.unavailable, true);
  assert.equal(badFull.reference.present, true);
  assert.equal((await api(full)).status, 500);
  assert.deepEqual(Buffer.from(await (await api(waist)).arrayBuffer()), png);
  assert.equal((await api(waist, 'DELETE')).status, 200);
  assert.equal((await api(waist)).status, 404, 'a broken custom body cannot enable the standard face');
  assert.equal((await api(full, 'DELETE')).status, 200);
  assert.equal(((await (await api('')).json()) as any).reference.source, 'default');
  assert.equal((await api(waist, 'POST', png)).status, 200);
  assert.equal((await api(full, 'POST', png)).status, 200);
  assert.deepEqual(Buffer.from(await (await api(full)).arrayBuffer()), png);
  assert.equal((await api(full, 'DELETE')).status, 200);
  assert.equal((await api(full)).status, 404);
  assert.deepEqual(Buffer.from(await (await api(waist)).arrayBuffer()), png);
  assert.equal((await api(waist, 'DELETE')).status, 200);
  assert.equal(((await (await api('')).json()) as any).reference.source, 'default');
});
