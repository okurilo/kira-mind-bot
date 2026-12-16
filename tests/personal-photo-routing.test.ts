import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as photoAgent from '../agents/imageGenerationAgent';
import type { MessageClassification } from '../orchestrator';
import { domainTools } from '../orchestration/runtime/domainTools';
import { runKiraRuntime } from '../orchestration/runtime/kernel';
import { objectSchema, ToolRegistry } from '../orchestration/runtime/registry';
import type { KiraRuntimeInput, RuntimeToolCall } from '../orchestration/runtime/types';
import type { BotContext } from '../types';

const portrait = 'Покажи своё лицо крупным планом';
const drawing = 'нарисуй трамвай';
const classification = (imageDescription?: string): MessageClassification => ({
    intent: 'ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ', confidenceLevel: 'ВЫСОКИЙ',
    details: { characterMoment: 'selfie', imageDescription },
});

function input(message: string, value: MessageClassification): KiraRuntimeInput {
    const ctx = { chat: { id: 740001, type: 'private' }, from: { id: 740001 }, session: {} } as unknown as BotContext;
    return { ctx, message, classification: value, isForwarded: false, forwardFrom: '', messageHistory: [] };
}

function mockPhoto(t: TestContext) {
    return t.mock.method(photoAgent, 'imageGenerationAgent', async (..._args: Parameters<typeof photoAgent.imageGenerationAgent>) => ({
        responseText: 'Кадр готов.', imageGenerated: true, generatedImagePath: '/synthetic/photo.png',
    }));
}

const persist = async () => {};
const summary = async () => ({ responseText: 'Итог.' });
const imageCall = (id: string, prompt: string, personalPhoto?: boolean): RuntimeToolCall => ({
    id, tool: 'images.generate', args: { prompt, ...(personalPhoto === undefined ? {} : { personalPhoto }) },
});

test('a single personal photo passes the whole turn through the fast tool even if classification extracts a shorter phrase', async t => {
    const photo = mockPhoto(t);
    const message = `${portrait}, только без очков`;
    const turn = input(message, classification(portrait));
    const result = await runKiraRuntime(turn, { persist, decide: async () => assert.fail('Unexpected runtime planning call') });
    assert.equal(result.operationStatus, 'ok');
    assert.equal(photo.mock.callCount(), 1);
    assert.equal(photo.mock.calls[0].arguments[0], message);
    assert.equal(photo.mock.calls[0].arguments[6], 'selfie');
    assert.equal(photo.mock.calls[0].arguments[9], undefined);
    assert.equal(turn.classification.details.imageDescription, portrait);
});

test('shared requirements reach both images, including when a categorical classifier does not return a quotation', async t => {
    for (const excerpt of [portrait, undefined, 'Фотография лица крупным планом']) {
        await t.test(excerpt ?? 'no quotation', async t => {
            const photo = mockPhoto(t);
            const message = `${portrait} и ${drawing}. Оба изображения чёрно-белые, без надписей.`;
            const turn = input(message, classification(excerpt));
            let round = 0;
            const result = await runKiraRuntime(turn, { persist, respond: summary, decide: async () => {
                switch (round++) {
                    case 0:
                        return { calls: [imageCall('tram', drawing), imageCall('personal', portrait, true)] };
                    case 1:
                        return { calls: [imageCall('duplicate', ` ${portrait} `)] };
                    default:
                        return { finish: true };
                }
            } });
            assert.equal(result.operationStatus, 'ok');
            assert.equal(result.artifacts?.length, 2);
            assert.deepEqual(photo.mock.calls.map(({ arguments: args }) => [args[0], args[6], args[9]]), [
                [drawing, undefined, message], [portrait, 'selfie', message],
            ]);
            assert.equal(turn.ctx.session.agentRuntime?.classification?.details.imageDescription, portrait);
            assert.equal(turn.ctx.session.agentRuntime?.receipts.length, 2);
        });
    }
});

test('unbound or overlapping image prompts cannot bypass the personal photo route', async t => {
    const photo = mockPhoto(t);
    const message = `${portrait} и ${drawing}`;
    for (const [excerpt, calls] of [
        [undefined, [imageCall('unmarked', portrait), imageCall('tram', drawing)]],
        [undefined, [imageCall('markedWholeTurn', message, true)]],
        [undefined, [imageCall('first', portrait, true), imageCall('second', drawing, true)]],
        [undefined, [{ ...imageCall('malformed', portrait), args: { prompt: portrait, personalPhoto: true, extra: true } }, imageCall('tram', drawing)]],
        [portrait, [imageCall('overlap', 'лицо крупным планом'), imageCall('wrongAnchor', drawing, true)]],
    ] as const) {
        let round = 0;
        const turn = input(message, classification(excerpt));
        const result = await runKiraRuntime(turn, { persist, respond: summary,
            decide: async () => round++ ? { finish: true } : { calls: [...calls] } });
        assert.equal(result.operationStatus, 'failed');
        assert.deepEqual(turn.ctx.session.agentRuntime?.receipts, []);
    }
    assert.equal(photo.mock.callCount(), 0);
});

test('a history synthesis keeps the photo reaction and the separate system notice in a compound response', async t => {
    const notice = 'В настройках ассистента нет образца внешности. Добавь его в разделе «Личность → Внешность».';
    const reaction = 'Я сейчас у стола с карандашами, только кадром поделиться не получится.';
    t.mock.method(photoAgent, 'imageGenerationAgent', async () => ({ responseText: reaction, operationStatus: 'failed', photoReferenceNotice: notice }));
    const tool = domainTools().find(item => item.name === 'images.generate')!;
    const registry = new ToolRegistry([tool, {
        name: 'telegram.getHistory', skill: 'telegram-reading', description: 'Synthetic Telegram history', effect: 'read', ownerOnly: true,
        inputSchema: objectSchema({}), async execute() { return { status: 'ok', summary: 'Страница прочитана.' }; },
    }], () => true);
    const turn = input(`${portrait} и сделай выжимку личных переписок`, {
        ...classification(portrait), subIntents: [{ intent: 'ПРОВЕРКА_СООБЩЕНИЙ', details: { messagesCheckType: 'ANALYZE_CONVERSATION' } }],
    });
    let round = 0;
    const result = await runKiraRuntime(turn, { registry, persist, respond: summary,
        decide: async () => round++ ? { finish: true } : { calls: [
            imageCall('portrait', portrait), { id: 'history', tool: 'telegram.getHistory', args: {} },
        ] } });
    assert.equal(result.responseText, `Итог.\n\n${reaction}`);
    assert.equal(result.photoReferenceNotice, notice);
});
