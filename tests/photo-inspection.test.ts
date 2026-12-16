import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import * as completion from '../ai/chatCompletion';
import { aiRequestOptions } from '../ai/executionScope';
import type { ChatCompletion } from '../ai/providers/types';
import * as persona from '../persona';
import { describeOutgoingImage } from '../services/outgoingImageDescription';
import * as preview from '../services/photoPreview';

const original = Buffer.from('synthetic source image');
const thumbnail = Buffer.from('synthetic reduced JPEG');
const scene = { expectedScene: 'An evening visit to a greenhouse, looking at a watering can next to flowering plants.' };
const description = 'Смотрю на лейку рядом с цветущими растениями. В теплице уже темнеет.';
const answer = (content: string, finish_reason: 'stop' | 'length' | 'content_filter' = 'stop'): ChatCompletion =>
    ({ choices: [{ finish_reason, message: { content } }] }) as ChatCompletion;

test('one existing vision request describes the reduced JPEG and returns a bounded correction for a clear defect', async t => {
    const makePreview = t.mock.method(preview, 'photoPreview', async (..._args: Parameters<typeof preview.photoPreview>) => thumbnail);
    const loadPersona = t.mock.method(persona, 'getBotPersona', () => 'synthetic persona');
    let defect: string | null = null;
    const inspect = t.mock.method(completion, 'createChatCompletionForTask', async (..._args: Parameters<typeof completion.createChatCompletionForTask>) =>
        answer(JSON.stringify({ description, defect })));

    assert.equal((await describeOutgoingImage(original, 'image/png', false, scene))?.description, description);
    assert.equal(inspect.mock.callCount(), 1);
    assert.equal(makePreview.mock.callCount(), 1);
    assert.equal(makePreview.mock.calls[0].arguments[0], original);
    assert.equal(loadPersona.mock.callCount(), 0);
    const [task, params] = inspect.mock.calls[0].arguments;
    assert.equal(task, 'browserVision');
    assert.equal(params.response_format?.type, 'json_object');
    assert.match(String(params.messages[0].content), /скрытую часть тела/);
    assert.match(String(params.messages[0].content), /При сомнении оставь null/);
    assert.deepEqual(params.messages[1].content, [
        { type: 'text', text: JSON.stringify(scene) },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${thumbnail.toString('base64')}` } },
    ]);

    for (const [category, expected] of [
        ['anatomy', /extra.*body parts/],
        ['pose', /camera holder/],
        ['objects', /grip and support/],
        ['scene', /original scene/],
    ] as const) {
        defect = category;
        const result = await describeOutgoingImage(original, 'image/png', true, scene);
        assert.equal(result?.description, description);
        assert.match(result?.correction ?? '', expected);
    }
    defect = null;
    assert.equal((await describeOutgoingImage(original, 'image/png', true, scene))?.correction, undefined);
    assert.equal(inspect.mock.callCount(), 6);
});

test('malformed, incomplete or unconstrained vision decisions cannot authorize a correction', async t => {
    t.mock.method(preview, 'photoPreview', async () => thumbnail);
    let response: ChatCompletion;
    t.mock.method(completion, 'createChatCompletionForTask', async () => response);
    const valid = JSON.stringify({ description, defect: 'anatomy' });
    response = answer(JSON.stringify({ description: '', defect: 'anatomy' }));
    assert.deepEqual(await describeOutgoingImage(original, 'image/png', true, scene), { rejected: true });
    response = answer(JSON.stringify({ description, defect: 'anatomy', correction: 'Replace the subject and setting' }));
    assert.deepEqual(await describeOutgoingImage(original, 'image/png', true, scene), { rejected: true });
    for (const item of [
        answer(valid, 'length'),
        answer(valid, 'content_filter'),
        answer(description),
        answer('null'),
        answer(JSON.stringify([description, 'anatomy'])),
        answer(JSON.stringify({ description })),
        answer(JSON.stringify({ description, defect: 'constructor' })),
    ]) {
        response = item;
        assert.equal(await describeOutgoingImage(original, 'image/png', true, scene), undefined);
    }
});

test('FFmpeg reduces JPEG for vision and rejects a truncated JPEG with a valid end marker', async t => {
    const source = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1024x1536',
        '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg', '-f', 'mjpeg', 'pipe:1']);
    const truncated = Buffer.concat([source.subarray(0, Math.floor(source.length / 2)), source.subarray(-2)]);
    const provider = t.mock.method(completion, 'createChatCompletionForTask', async () => answer(description));
    const valid = await preview.photoPreview(source);
    assert.equal(valid.readUInt16BE(), 0xffd8);
    assert.equal(valid.readUInt16BE(valid.length - 2), 0xffd9);
    const decoded = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-frames:v', '1',
        '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], { input: valid });
    assert.deepEqual([decoded.readUInt32BE(16), decoded.readUInt32BE(20)], [512, 768]);
    await assert.rejects(preview.validatePhotoReference(truncated), preview.InvalidPhotoError);
    assert.deepEqual(await describeOutgoingImage(truncated, 'image/jpeg', true, scene), { rejected: true });
    assert.equal(provider.mock.callCount(), 0);

    await t.test('missing decoder is a technical failure, not a bad picture', async t => {
        t.mock.method(require('node:child_process'), 'execFile', (_name: string, _args: string[], _options: unknown,
            callback: (error: Error) => void) => {
            queueMicrotask(() => callback(Object.assign(new Error('synthetic spawn failure'), { code: 'ENOENT' })));
            return {};
        });
        await assert.rejects(preview.validatePhotoReference(source), preview.PhotoDecoderUnavailableError);
        assert.equal(await describeOutgoingImage(source, 'image/jpeg', true, scene), undefined);
        assert.equal(provider.mock.callCount(), 0);
    });
});

test('unavailable preview or provider fails softly and avoids a second provider send', async t => {
    let previewFails = true;
    t.mock.method(preview, 'photoPreview', async () => {
        if (previewFails) throw new Error('synthetic invalid image');
        return thumbnail;
    });
    let sends = 0;
    const inspect = t.mock.method(completion, 'createChatCompletionForTask', async () => {
        aiRequestOptions();
        sends += 1;
        // Simulate the shared gateway trying a provider fallback after a failure.
        aiRequestOptions();
        sends += 1;
        throw new Error('unexpected fallback call');
    });
    assert.equal(await describeOutgoingImage(original, 'image/png', true, scene), undefined);
    assert.equal(inspect.mock.callCount(), 0);

    previewFails = false;
    assert.equal(await describeOutgoingImage(original, 'image/png', true, scene), undefined);
    assert.equal(sends, 1);

    inspect.mock.mockImplementation(async () => { throw new Error('synthetic provider failure'); });
    assert.equal(await describeOutgoingImage(original, 'image/png', true, scene), undefined);
});

test('cancellation during preview prevents a late vision request', async t => {
    let finishPreview!: (data: Buffer) => void;
    const makePreview = t.mock.method(preview, 'photoPreview', (..._args: Parameters<typeof preview.photoPreview>) =>
        new Promise<Buffer>(resolve => { finishPreview = resolve; }));
    const inspect = t.mock.method(completion, 'createChatCompletionForTask', async () => answer(description));
    const controller = new AbortController();
    const currentScene = { ...scene, signal: controller.signal };
    const pending = describeOutgoingImage(original, 'image/png', true, currentScene);
    controller.abort();
    assert.equal(await pending, undefined);
    assert.equal(makePreview.mock.calls[0].arguments[1]?.aborted, true);
    finishPreview(thumbnail);
    await Promise.resolve();
    assert.equal(inspect.mock.callCount(), 0);
    assert.equal(await describeOutgoingImage(original, 'image/png', true, currentScene), undefined);
    assert.equal(makePreview.mock.callCount(), 1);
});

test('vision timeout and cancellation bound a provider that never settles', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(preview, 'photoPreview', async () => thumbnail);
    let providerSignal: AbortSignal | undefined;
    t.mock.method(completion, 'createChatCompletionForTask', () => {
        providerSignal = aiRequestOptions().signal;
        return new Promise<ChatCompletion>(() => {});
    });
    const deadline = describeOutgoingImage(original, 'image/png', true, scene);
    await Promise.resolve();
    assert.equal(providerSignal?.aborted, false);
    t.mock.timers.tick(15_000);
    assert.equal(await deadline, undefined);
    assert.equal(providerSignal?.aborted, true);

    const controller = new AbortController();
    const cancelled = describeOutgoingImage(original, 'image/png', true, { ...scene, signal: controller.signal });
    await Promise.resolve();
    assert.equal(providerSignal?.aborted, false);
    controller.abort();
    assert.equal(await cancelled, undefined);
    assert.equal(providerSignal?.aborted, true);
});
