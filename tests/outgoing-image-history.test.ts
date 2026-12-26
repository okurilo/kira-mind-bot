import { currentAccountAiOperation, withAccountAiOperation } from '../ai/accountPolicy';
import { handleTelegramPhotoControl, runTelegramBrowserResponsive } from '../services/liveBrowserTelegram';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InputFile } from 'grammy';
import { config } from '../config';
import * as completion from '../ai/chatCompletion';
import * as decisions from '../ai/decisionRouting';
import * as generation from '../services/imageGenerationService';
import * as selfMemory from '../utils/kiraSelfMemory';
import * as agentMemory from '../utils/agentMemoryContext';
import * as episodes from '../services/MemoryEpisodeService';
import * as orchestrator from '../orchestrator';
import * as storage from '../services/SessionStorage';
import { imageGenerationAgent, cancelPersonalPhoto } from '../agents/imageGenerationAgent';
import { mapsAgent } from '../agents/googleMapsAgent';
import { GoogleMapsService } from '../services/googleMaps';
import * as outgoingDescription from '../services/outgoingImageDescription';
import * as retryBudget from '../services/photoRetryBudget';
import { generatedImageHistoryText, normalizeImageDescription } from '../utils/generatedImage';
import { sendResultToUser, resolveReplyTo, replyWithPhotoAndStore } from '../handlers/shared';
import { mergeProcessingResults } from '../orchestration/executor';
import { domainTools } from '../orchestration/runtime/domainTools';
import { mergeRuntimeResults, runKiraRuntime } from '../orchestration/runtime/kernel';
import { extractAndSaveFactsFromConversation } from '../utils/enhancedFactExtraction';
import { FactExtractionService, type DialoguePair } from '../services/FactExtractionService';
import * as communication from '../services/telegramCommunication';
import { executeRecurringTask } from '../services/recurringTaskScheduler';
import { RecurringTaskRepository } from '../services/RecurringTaskRepository';
import { AppDataSource } from '../data-source';
import { ChatGroupRepository } from '../services/ChatGroupRepository';
import * as life from '../services/kiraLifeScheduler';
import type { BotContext, MessageHistory, SentMessageContext, SessionData } from '../types';
import type { RecurringTask } from '../types/recurringTaskTypes';

const cat = 'Я нарисовала кота-астронавта в белом скафандре с золотой рыбкой в лапах на фоне синего космоса. Получилось ярко и мечтательно.';
const selfie = 'Я сижу у окна в кафе в зелёном свитере и держу чашку. Вокруг тёплый вечерний свет.';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP8y0AaYCFR/aiGUQ1DSAMAaAABO/WgKQIAAAAASUVORK5CYII=', 'base64');
const references = { side: null, back: null, waist: { data: png, mime: 'image/png' }, full: { data: png, mime: 'image/png' }, damaged: false };
const { describeOutgoingImage } = outgoingDescription;
const answer = (content: string): any => ({ choices: [{ message: { content } }] });
const session = (): SessionData => ({ reminders: [], messageHistory: [], dialogueSummary: '', lastSummarizedIndex: -1, domains: {} });
const characterImageClassification = (characterMoment: 'selfie' | 'photo') => ({
    intent: 'ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ', confidenceLevel: 'ВЫСОКИЙ',
    details: { characterMoment, knowledgeSource: 'assistant_self', memoryNeed: 'none' }, fastReply: { mode: 'route' },
} as const);

function context() {
    const deliveries: any[] = [];
    const ctx = {
        chat: { id: 730001, type: 'private' },
        from: { id: 730001 },
        session: session(),
        api: { sendChatAction: async () => true },
        reply: async (text: string, options?: any) => { deliveries.push({ text, options }); return { message_id: deliveries.length }; },
        replyWithPhoto: async (photo: any, options?: any) => { deliveries.push({ photo, options }); return { message_id: deliveries.length }; },
    } as unknown as BotContext;
    return { ctx, deliveries };
}

function enablePersonalPhotos(t: TestContext, available: Awaited<ReturnType<typeof generation.loadPhotoReferences>> = references) {
    t.mock.method(generation, 'getImageSettings', async () => ({ enabled: true } as any));
    return t.mock.method(generation, 'loadPhotoReferences', async () => available);
}

test('vision reads outgoing bytes; readable Russian description and request fallback never expose the generation prompt', async t => {
    t.mock.method(completion, 'createChatCompletionForTask', async (...[task, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
        assert.equal(task, 'browserVision');
        const content = params.messages[1].content as any[];
        assert.equal(content[1].image_url.url, `data:image/png;base64,${png.toString('base64')}`);
        assert.match(String(params.messages[0].content), /одета|одет/);
        return answer(selfie);
    });
    assert.equal(await describeOutgoingImage(png, 'image/png', true), selfie);
    assert.equal(generatedImageHistoryText({ generatedImageDescription: cat }), cat);
    assert.equal(normalizeImageDescription('A long English scene prompt'), undefined);
    assert.equal(normalizeImageDescription('```json {"prompt":"кот"} ```'), undefined);
    assert.equal(normalizeImageDescription('{"description":"кот на фоне заката"}'), undefined);
    assert.equal(normalizeImageDescription('кот '.repeat(500)), undefined);
    t.mock.method(completion, 'createChatCompletionForTask', async () => { throw new Error('private provider body'); });
    assert.equal(await describeOutgoingImage(png), undefined);
    assert.match(generatedImageHistoryText({ generatedImageRequest: 'Нарисуй кота с рыбкой' }), /Нарисуй кота с рыбкой/);
});

test('description timeout is optional and bounded', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(completion, 'createChatCompletionForTask', () => new Promise(() => {}));
    const description = describeOutgoingImage(png);
    t.mock.timers.tick(15_000);
    assert.equal(await description, undefined);
});

test('image generation keeps actual visual details in follow-up context and survives failed vision', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-image-history-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'scene.png');
    await fs.writeFile(filename, png);
    t.mock.method(generation, 'getImageSettings', async () => ({ enabled: true } as any));
    const prompts: string[] = [];
    t.mock.method(generation, 'generateOpenAiImage', async (prompt: string) => { prompts.push(prompt); return filename; });
    const planningInputs: string[] = [];
    let visionFails = false;
    t.mock.method(completion, 'createChatCompletionForTask', async (...[task, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
        if (task === 'browserVision') {
            if (visionFails) throw new Error('synthetic vision error');
            return answer(cat);
        }
        assert.equal(task, 'lightweightText');
        planningInputs.push(String(params.messages[1].content));
        return answer(JSON.stringify({ prompt: 'A deliberately different internal English prompt', includesCharacter: false }));
    });
    const first = await imageGenerationAgent('Нарисуй кота-астронавта с рыбкой в лапах');
    assert.equal(first.generatedImageDescription, cat);
    const history = [{ role: 'bot', content: generatedImageHistoryText(first), timestamp: new Date(), kind: 'image' as const }];
    await imageGenerationAgent('Сделай фон закатом', false, '', history);
    assert.ok(planningInputs[1].includes(cat));
    assert.match(planningInputs[1], /сохрани её сюжет и все детали/);
    assert.ok(!generatedImageHistoryText(first).includes(prompts[0]));
    visionFails = true;
    const fallback = await imageGenerationAgent('Нарисуй кота с рыбкой');
    assert.equal(fallback.imageGenerated, true);
    assert.equal(fallback.generatedImagePath, filename);
    assert.match(generatedImageHistoryText(fallback), /Нарисуй кота с рыбкой/);
});

test('selfie details come from the photo rather than biography or the requested pose', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-selfie-history-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'selfie.png');
    await fs.writeFile(filename, png);
    enablePersonalPhotos(t);
    t.mock.method(generation, 'generateOpenAiImage', async (...args: Parameters<typeof generation.generateOpenAiImage>) => {
        assert.equal(args[1], true);
        assert.equal(args[4], references);
        return filename;
    });
    t.mock.method(completion, 'createChatCompletionForTask', async (task: string) => task === 'browserVision'
        ? { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ description: selfie, defect: null }) } }] }
        : answer('{"prompt":"An internal selfie scene", "includesCharacter":false}'));
    const lifeRead = t.mock.method(life, 'getCurrentCharacterScene', async () => 'Личная сцена');
    const result = await imageGenerationAgent('Скинь фото, где ты сейчас', false, '', [], '', undefined, 'selfie');
    assert.equal(lifeRead.mock.callCount(), 0);
    assert.equal(result.imageGenerated, true);
    assert.equal(result.responseText, 'Держи 🙂');
    assert.equal(result.generatedImageDescription, selfie);
});

test('a forward, uncertain request or unrelated intent cannot inherit a personal photo decision', async t => {
    const classify = t.mock.method(completion, 'createJsonChatCompletionForTask', async () => ({
        ...characterImageClassification('selfie'), subIntents: [{ intent: 'ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ' }],
    }) as any);
    const message = 'Сфотографируйся на фоне модели маяка';
    const own = await orchestrator.classifyMessage(message, false, '', []);
    assert.equal(own.details.characterMoment, 'selfie');
    const forwarded = await orchestrator.classifyMessage(message, true, 'Учебный чат', []);
    assert.notEqual(forwarded.intent, own.intent);
    assert.equal(forwarded.subIntents?.length, 0);
    assert.equal(forwarded.details.characterMoment, undefined);
    assert.equal(classify.mock.callCount(), 2);
    classify.mock.mockImplementation(async () => ({ ...characterImageClassification('photo'), confidenceLevel: 'СРЕДНИЙ' }) as any);
    const uncertain = await orchestrator.classifyMessage('А может, покажешь?', false, '', []);
    assert.notEqual(uncertain.intent, own.intent);
    assert.equal(uncertain.details.characterMoment, undefined);
    classify.mock.mockImplementation(async () => ({ ...characterImageClassification('selfie'), intent: 'РАЗГОВОР' }) as any);
    const translation = await orchestrator.classifyMessage('Переведи на английский: скинь селфи', false, '', []);
    assert.equal(translation.details.characterMoment, undefined);
    const generate = t.mock.method(generation, 'getImageSettings', async () => { throw new Error('unexpected access'); });
    await imageGenerationAgent(message, true, 'Учебный чат', [], '', context().ctx, 'selfie');
    assert.equal(generate.mock.callCount(), 0);
});

test('a follow-up photo can show the discussed chapter after the current scene has changed', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-16T13:00:00Z') });
    const owner = config.allowedUserId;
    config.allowedUserId = 730001;
    t.after(() => { config.allowedUserId = owner; });
    enablePersonalPhotos(t);
    const old = 'Я разбираю открытки в мастерской в жёлтом кардигане.';
    const fresh = 'Я пересаживаю базилик на балконе.';
    const unrelated = 'Я читала путеводитель в прихожей.';
    const sceneRead = t.mock.method(life, 'getCurrentCharacterScene', async (_date: Date, generate: boolean) => generate ? fresh : undefined);
    const chapters = t.mock.method(life, 'readCharacterEpisodes', async () => ({ city: 'Тверь', scene: undefined, episodes: [
        { date: '2026-03-16T12:56:00Z', characterScene: fresh },
        { date: '2026-03-16T12:48:00Z', characterScene: unrelated },
        { date: '2026-03-16T12:18:00Z', characterScene: old },
    ] }));
    const history: MessageHistory[] = [
        { role: 'user', content: 'Чем занимаешься?', timestamp: new Date('2026-03-16T12:47:59Z') },
        { role: 'bot', content: 'Хочешь, покажу открытки?', timestamp: new Date('2026-03-16T12:48:01Z'), characterMoment: true },
    ];
    const plans = [
        { prompt: 'A postcard close-up in the workshop', includesCharacter: false, photoReply: 'Вот открытки.' },
        { prompt: 'A close-up of basil on the balcony', includesCharacter: false, photoReply: 'Вот мой базилик.' },
        { prompt: 'Postcards on the workbench', includesCharacter: false, photoReply: 'Открытки на столе.' },
        { prompt: 'Workshop postcards after a background update', includesCharacter: false, photoReply: 'Видишь открытки?' },
        { prompt: 'Earlier workshop', includesCharacter: false, photoReply: 'Вот мастерская.' },
    ];
    const planning = t.mock.method(completion, 'createChatCompletionForTask', async (...[task, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
        assert.equal(task, 'lightweightText');
        const prompt = String(params.messages[1].content);
        assert.equal(prompt.includes(fresh), plans.length !== 5);
        assert.ok(prompt.includes(old));
        assert.ok(!prompt.includes(unrelated));
        assert.match(prompt, /личный эпизод/u);
        assert.match(prompt, /accepting an offer to show something/u);
        assert.match(prompt, /new view of what is happening now/u);
        return answer(JSON.stringify(plans.shift()));
    });
    const generate = t.mock.method(generation, 'generateOpenAiImage', async () => path.join(os.tmpdir(), 'nonexistent-test-photo.png'));
    const { ctx } = context();
    const callback = await imageGenerationAgent('Да, покажи', false, '', history, '', ctx, 'photo', undefined, undefined, undefined, true);
    assert.equal(sceneRead.mock.calls[0].arguments[1], false);
    const current = await imageGenerationAgent('А чем занимаешься сейчас? Покажи.', false, '', history, '', ctx, 'photo');
    const duringAnswer = await imageGenerationAgent('Да, покажи', false, '', [
        { ...history[0], timestamp: new Date('2026-03-16T12:17:59Z') },
        { ...history[1], timestamp: new Date('2026-03-16T12:18:01Z') },
    ], '', ctx, 'photo');
    const recorded = await imageGenerationAgent('Да, покажи', false, '', [
        { ...history[0], timestamp: new Date('2026-03-16T12:48:00Z') },
        { ...history[1], characterEpisodeDates: ['2026-03-16T12:18:00Z'] },
    ], '', ctx, 'photo');
    const recap = await imageGenerationAgent('Покажи', false, '', [
        { ...history[0], content: 'Чем занималась раньше?', timestamp: new Date('2026-03-16T12:57:00Z') },
        { ...history[1], content: 'Разбирала открытки в мастерской.', timestamp: new Date('2026-03-16T12:57:01Z'),
            characterEpisodeDates: ['2026-03-16T12:56:00Z', '2026-03-16T12:18:00Z'] },
    ], '', ctx, 'photo');
    assert.equal(recap.responseText, 'Вот мастерская.');
    assert.equal(sceneRead.mock.calls[1].arguments[1], true);
    assert.equal(callback.responseText, 'Вот открытки.');
    assert.equal(current.responseText, 'Вот мой базилик.');
    assert.equal(duringAnswer.responseText, 'Открытки на столе.');
    assert.equal(recorded.responseText, 'Видишь открытки?');
    assert.deepEqual(generate.mock.calls.map(call => call.arguments[0]), [
        'A postcard close-up in the workshop', 'A close-up of basil on the balcony', 'Postcards on the workbench',
        'Workshop postcards after a background update', 'Earlier workshop',
    ]);
    assert.equal(chapters.mock.callCount(), 5);
    assert.equal(sceneRead.mock.callCount(), 5);
    assert.equal(planning.mock.callCount(), 5);
});

test('a new task after a personal episode retains the normal Decisions route', async t => {
    const mode = process.env.KIRA_ORCHESTRATION_MODE;
    process.env.KIRA_ORCHESTRATION_MODE = 'skills';
    t.after(() => { if (mode === undefined) delete process.env.KIRA_ORCHESTRATION_MODE; else process.env.KIRA_ORCHESTRATION_MODE = mode; });
    const categorical = t.mock.method(decisions, 'classifyWithDecisions', async () => ({
        intent: 'ВЕБ_ПОИСК' as const, confidenceLevel: 'ВЫСОКИЙ' as const, details: {},
    }));
    const json = t.mock.method(completion, 'createJsonChatCompletionForTask', async () => assert.fail('Unexpected JSON classification'));
    const result = await orchestrator.classifyMessage('Найди афишу филармонии на выходные', false, '', [
        { role: 'bot', content: 'Подбираю рамку для акварели.', characterMoment: true, timestamp: new Date() },
    ]);
    assert.equal(result.intent, 'ВЕБ_ПОИСК');
    assert.equal(categorical.mock.callCount(), 1);
    assert.equal(json.mock.callCount(), 0);
});

test('a reply outside the last five turns selects the quoted episode without refreshing it', async t => {
    const owner = config.allowedUserId;
    config.allowedUserId = 730001;
    t.after(() => { config.allowedUserId = owner; });
    enablePersonalPhotos(t);
    const old = 'Собираю модель маяка у зелёной стены.';
    const date = '2026-03-16T08:00:00Z';
    const history: MessageHistory[] = [
        { role: 'bot', content: 'Показать маяк?', messageId: 7, timestamp: new Date(date), characterMoment: true, characterEpisodeDates: [date] },
        { role: 'bot', content: 'Показать маяк?', messageId: 8, timestamp: new Date(), characterMoment: true, characterEpisodeDates: ['2026-03-16T10:00:00Z'] },
        ...Array.from({ length: 6 }, (_, index) => ({ role: 'user', content: `Другая тема ${index}`, timestamp: new Date() })),
    ];
    const quote = { messageId: 7, text: history[0].content, kind: 'plain' as const };
    const mode = process.env.KIRA_ORCHESTRATION_MODE;
    process.env.KIRA_ORCHESTRATION_MODE = 'skills';
    t.after(() => { if (mode === undefined) delete process.env.KIRA_ORCHESTRATION_MODE; else process.env.KIRA_ORCHESTRATION_MODE = mode; });
    const json = t.mock.method(completion, 'createJsonChatCompletionForTask', async () => assert.fail('Unexpected JSON classification'));
    const categorical = t.mock.method(decisions, 'classifyWithDecisions', async () => ({
        ...characterImageClassification('photo'), details: { characterMoment: 'photo', photoFollowUp: true },
    }));
    const classified = await orchestrator.classifyMessage('Да, покажи маяк', false, '', history, undefined, undefined, undefined,
        { context: '', reply: JSON.stringify(quote) });
    assert.equal(categorical.mock.callCount(), 1);
    assert.equal(json.mock.callCount(), 0);
    assert.equal(classified.details.photoFollowUp, true);
    const read = t.mock.method(life, 'getCurrentCharacterScene', async () => undefined);
    t.mock.method(life, 'readCharacterEpisodes', async () => ({ city: 'Тверь', scene: undefined, episodes: [{ date, characterScene: old }] }));
    t.mock.method(completion, 'createChatCompletionForTask', async (...[, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
        assert.ok(String(params.messages[1].content).includes(old));
        return answer(JSON.stringify({ prompt: 'A lighthouse model against a green wall', includesCharacter: false, photoReply: 'Вот маяк.' }));
    });
    t.mock.method(generation, 'generateOpenAiImage', async () => path.join(os.tmpdir(), 'nonexistent-test-photo.png'));
    const photo = await imageGenerationAgent('Да, покажи маяк', false, '', history, '', context().ctx, 'photo', undefined, quote, undefined, classified.details.photoFollowUp);
    assert.equal(read.mock.calls[0].arguments[1], false);
    assert.equal(photo.responseText, 'Вот маяк.');
});

test('a grounded turn does not promote an unrelated stale chapter when the current scene is unavailable', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-16T13:00:00Z') });
    const owner = config.allowedUserId;
    config.allowedUserId = 730001;
    t.after(() => { config.allowedUserId = owner; });
    enablePersonalPhotos(t);
    t.mock.method(life, 'getCurrentCharacterScene', async () => undefined);
    const stale = 'Я клею бумажную модель спутника.';
    const newCityChapter = 'Я рассматриваю керамику в новой мастерской.';
    const chapters = t.mock.method(life, 'readCharacterEpisodes', async () => ({ city: 'Тверь', scene: undefined, episodes: [
        { date: '2026-03-16T10:00:00Z', characterScene: stale },
    ] }));
    const plan = t.mock.method(completion, 'createChatCompletionForTask', async (...[task, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
        assert.equal(task, 'lightweightText');
        assert.match(String(params.messages[1].content), /No saved scene/u);
        assert.ok(!String(params.messages[1].content).includes(stale));
        assert.ok(!String(params.messages[1].content).includes(newCityChapter));
        return answer('{}');
    });
    const generate = t.mock.method(generation, 'generateOpenAiImage', async () => assert.fail('Unexpected photo'));
    const result = await imageGenerationAgent('Покажи', false, '', [
        { role: 'bot', content: 'Могу показать, если хочешь.', timestamp: new Date('2026-03-16T12:19:00Z'), characterMoment: true },
    ], '', context().ctx, 'photo');
    assert.equal(result.imageGenerated, false);
    assert.equal(result.responseText, 'С фото сейчас не вышло.');
    chapters.mock.mockImplementation(async () => ({ city: 'Псков', scene: undefined, episodes: [
        { date: '2026-03-16T12:15:00Z', characterScene: newCityChapter },
    ] }));
    const afterMove = await imageGenerationAgent('Покажи', false, '', [
        { role: 'bot', content: 'Могу показать, если хочешь.', timestamp: new Date('2026-03-16T12:19:00Z'), characterMoment: true,
            characterEpisodeDates: ['2026-03-16T12:14:00Z'] },
    ], '', context().ctx, 'photo');
    assert.equal(afterMove.imageGenerated, false);
    assert.equal(afterMove.responseText, 'С фото сейчас не вышло.');
    assert.equal(plan.mock.callCount(), 2);
    assert.equal(generate.mock.callCount(), 0);
});

test('classified personal photos reach delivery with the current scene, requested perspective, and a single failure reply', async t => {
    const originalMode = process.env.KIRA_ORCHESTRATION_MODE;
    const originalFast = process.env.KIRA_FAST_DIALOGUE_ENABLED;
    process.env.KIRA_ORCHESTRATION_MODE = 'skills';
    process.env.KIRA_FAST_DIALOGUE_ENABLED = 'true';
    t.after(() => {
        if (originalMode === undefined) delete process.env.KIRA_ORCHESTRATION_MODE;
        else process.env.KIRA_ORCHESTRATION_MODE = originalMode;
        if (originalFast === undefined) delete process.env.KIRA_FAST_DIALOGUE_ENABLED;
        else process.env.KIRA_FAST_DIALOGUE_ENABLED = originalFast;
    });
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-selfie-turn-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'scene.png');
    await fs.writeFile(filename, png);
    t.mock.method(ChatGroupRepository, 'findAll', async () => []);
    t.mock.method(storage, 'persistAgentRuntime', async () => {});
    t.mock.method(agentMemory, 'fetchAgentMemoryContext', async () => ({ domain: 'personal', context: 'Память владельца для теста' }));
    t.mock.method(selfMemory, 'getRecentKiraSelfEvents', async () => { throw new Error('synthetic unavailable past events'); });
    const referenceReads = enablePersonalPhotos(t, { ...references, side: references.waist });
    let characterMoment: 'selfie' | 'photo' = 'selfie';
    const classify = t.mock.method(completion, 'createJsonChatCompletionForTask', async (task: string) => {
        assert.ok(task === 'fastDialogue' || task === 'intentClassification', task);
        const result = characterImageClassification(characterMoment);
        return { ...result, details: { ...result.details, photoFollowUp: characterMoment === 'photo' && !fails && prompts.length === 4 } };
    });
    const owner = config.allowedUserId;
    config.allowedUserId = 730001;
    t.after(() => { config.allowedUserId = owner; });
    const scene = 'Я сижу у окна в мастерской. На мне синий свитер.';
    const scenes = t.mock.method(life, 'getCurrentCharacterScene', async () => scene);
    let fails = false;
    const prompts: string[] = [];
    const visionInstructions: string[] = [];
    const generate = t.mock.method(generation, 'generateOpenAiImage', async () => {
        if (fails) throw new Error('synthetic provider body');
        return filename;
    });
    t.mock.method(completion, 'createChatCompletionForTask', async (...[task, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
        if (task === 'browserVision') {
            visionInstructions.push(String(params.messages[0].content));
            throw new Error('synthetic optional vision failure');
        }
        assert.equal(task, 'lightweightText');
        const prompt = String(params.messages[1].content);
        prompts.push(prompt);
        assert.match(String(params.messages[0].content), /"full" when the scene calls for head-to-toe framing/);
        assert.ok(prompt.includes(scene));
        assert.ok(!prompt.includes('Память владельца для теста'));
        if (prompt.includes('с полки сбоку')) return answer(JSON.stringify({ prompt: 'Portrait from the side', includesCharacter: true, referenceFraming: 'side' }));
        if (prompt.includes('твоими глазами')) return answer(JSON.stringify({ prompt: 'View of the window from the chair', includesCharacter: false }));
        return answer(JSON.stringify(prompt.includes('в полный рост')
            ? { prompt: 'Head-to-toe portrait in red', includesCharacter: true }
            : { prompt: 'Window-side selfie', includesCharacter: true, photoReply: 'Отвлеклась на минутку и сижу у окна.' }));
    });
    const first = context();
    first.ctx.dialogueTurnId = 'synthetic-selfie-turn';
    const result = await orchestrator.processMessage(first.ctx, 'скинь селфи что делаешь)', false, '', [], undefined, { fastDialogue: true });
    await sendResultToUser(first.ctx, result);
    assert.equal(first.deliveries.length, 2);
    assert.equal(first.deliveries[0].text, 'Отвлеклась на минутку и сижу у окна.');
    assert.ok(first.deliveries[1].photo instanceof InputFile);
    assert.equal(first.ctx.session.messageHistory[0].kind, 'image');
    const second = context();
    const full = await orchestrator.processMessage(second.ctx, 'Пришли селфи в полный рост в красной куртке', false, '', first.ctx.session.messageHistory);
    await sendResultToUser(second.ctx, full);
    assert.equal(second.deliveries[0].text, 'Держи 🙂');
    assert.ok(second.deliveries[1].photo instanceof InputFile);
    assert.match(prompts[1], /в красной куртке/);
    fails = true;
    const error = context();
    const failed = await orchestrator.processMessage(error.ctx, 'Пришли своё селфи');
    await sendResultToUser(error.ctx, failed);
    assert.equal(failed.operationStatus, 'failed');
    assert.deepEqual(error.deliveries.map(delivery => delivery.text), [`${scene} А с фото не вышло.`]);
    const current = context();
    const noPhoto = await orchestrator.processMessage(current.ctx, 'Скинь селфи, чем занимаешься?');
    await sendResultToUser(current.ctx, noPhoto);
    assert.deepEqual(current.deliveries.map(delivery => delivery.text),
        [`${scene} А с фото не вышло.`]);

    fails = false;
    characterMoment = 'photo';
    const angled = context();
    const side = await orchestrator.processMessage(angled.ctx, 'Пришли её', false, '', [
        { role: 'bot', content: 'Хочешь фотографию с полки сбоку?', timestamp: new Date(), characterMoment: true },
    ], undefined, { turn: { userText: 'Пришли её', replyContext: { messageId: 456, kind: 'plain', text: 'У окна лежит учебный макет.' } } });
    await sendResultToUser(angled.ctx, side);
    assert.equal(angled.deliveries[0].text, 'Держи 🙂');
    assert.ok(angled.deliveries[1].photo instanceof InputFile);
    assert.match(prompts[4], /с полки сбоку/u);
    assert.match(prompts[4], /waist, full, side/);
    assert.match(prompts[4], /учебный макет/u);

    const pointOfView = context();
    referenceReads.mock.mockImplementationOnce(async () => ({ waist: null, full: null, side: null, back: null, damaged: false }));
    const window = await orchestrator.processMessage(pointOfView.ctx, 'Хочу увидеть окно твоими глазами. Пришли кадр с твоего места, без тебя в кадре.');
    await sendResultToUser(pointOfView.ctx, window);
    assert.equal(pointOfView.deliveries[0].text, 'Держи 🙂');
    assert.ok(pointOfView.deliveries[1].photo instanceof InputFile);
    assert.match(prompts[5], /твоими глазами/u);

    assert.deepEqual(classify.mock.calls.map(call => call.arguments[0]), ['fastDialogue', ...Array(5).fill('intentClassification')]);
    assert.deepEqual(scenes.mock.calls.map(call => call.arguments[1]), [true, true, true, true, false, true]);
    assert.equal(prompts.length, 6);
    assert.equal(visionInstructions.length, 4);
    assert.match(visionInstructions[0], /опиши себя от первого лица/u);
    assert.doesNotMatch(visionInstructions.at(-1)!, /опиши себя от первого лица/u);
    assert.deepEqual(generate.mock.calls.map(call => call.arguments.slice(0, 3)).slice(0, 5), [
        ['Window-side selfie', true, 'waist'], ['Head-to-toe portrait in red', true, 'full'],
        ['Window-side selfie', true, 'waist'], ['Window-side selfie', true, 'waist'], ['Portrait from the side', true, 'side'],
    ]);
    assert.deepEqual(generate.mock.calls[5].arguments.slice(0, 2), ['View of the window from the chair', false]);
    assert.equal(referenceReads.mock.callCount(), 6);
});

test('a portrait without usable references delivers the contextual reply and a separate settings line', async t => {
    const missingReply = 'Я сейчас у стола с карандашами, только кадром поделиться не получится.';
    const cases = [
        { moment: 'selfie', request: 'Покажи своё лицо крупным планом', damaged: false, plan: { missingReferenceReply: missingReply } },
        { moment: 'photo', request: 'Покажи, как рисуешь', damaged: true, plan: {
            prompt: 'A figure drawing at a desk', includesCharacter: true, missingReferenceReply: missingReply,
        } },
    ] as const;
    for (const { moment, request, damaged, plan } of cases) {
        await t.test(moment, async t => {
            const { ctx, deliveries } = context();
            const owner = config.allowedUserId;
            config.allowedUserId = ctx.from!.id;
            t.after(() => { config.allowedUserId = owner; });
            const refs = enablePersonalPhotos(t, { waist: null, full: null, side: null, back: null, damaged });
            const scene = 'Рисую узор цветными карандашами у стола.';
            const lifeRead = t.mock.method(life, 'getCurrentCharacterScene', async () => scene);
            const planner = t.mock.method(completion, 'createChatCompletionForTask', async (...[task, params]: Parameters<typeof completion.createChatCompletionForTask>) => {
                assert.equal(task, 'lightweightText');
                assert.equal(refs.mock.callCount(), 1);
                assert.match(String(params.messages[0].content), /missingReferenceReply/u);
                assert.ok(String(params.messages[1].content).includes(request));
                assert.ok(String(params.messages[1].content).includes(scene));
                return answer(JSON.stringify(plan));
            });
            const generate = t.mock.method(generation, 'generateOpenAiImage', async () => assert.fail('No usable appearance reference'));
            const result = await imageGenerationAgent(request, false, '', [], '', ctx, moment);
            await sendResultToUser(ctx, result, true);
            assert.equal(result.imageGenerated, false);
            assert.equal(result.generatedImagePath, undefined);
            assert.equal(deliveries.length, 1);
            const lines = deliveries[0].text.split(/\n+/u);
            assert.equal(lines.length, 2);
            assert.equal(lines[0], missingReply);
            assert.match(lines[1], /Личность → Внешность/u);
            if (damaged) assert.match(lines[1], /замен/i);
            if (moment === 'selfie') {
                assert.equal(lifeRead.mock.calls[0].arguments[1], false);
                planner.mock.mockImplementationOnce(async () => answer('{'));
                const fallback = await imageGenerationAgent(request, false, '', [], '', ctx, moment);
                assert.equal(fallback.photoReferenceNotice, lines[1]);
            }
            assert.equal(generate.mock.callCount(), 0);
            assert.equal(lifeRead.mock.callCount(), moment === 'selfie' ? 2 : 1);
            assert.equal(planner.mock.callCount(), lifeRead.mock.callCount());
        });
    }
});

test('personal photo review discards rejected files and uses at most one corrected generation', async t => {
    const scene = 'Рассматриваю открытки у окна в красном свитере.';
    const prompt = 'A candid photo by a window with postcards';
    const correction = 'Keep exactly two anatomically plausible hands.';
    const defect = { description: 'На снимке я у окна с открытками и тремя руками.', correction };
    const cases = [
        { name: 'accepted replacement', permit: true, first: defect, second: { description: selfie }, generations: 2, accepted: 1 },
        { name: 'defective replacement', permit: true, first: defect, second: defect, generations: 2, accepted: -1 },
        { name: 'retry budget refused', permit: false, first: defect, second: undefined, generations: 1, accepted: -1 },
        { name: 'channel cannot cancel a paid retry', permit: true, first: defect, second: undefined, generations: 1, accepted: -1, noControl: true },
        { name: 'defect without valid description', permit: true, first: { rejected: true }, second: undefined, generations: 1, accepted: -1 },
        { name: 'vision unavailable', permit: true, first: undefined, second: undefined, generations: 1, accepted: 0 },
        { name: 'cancelled by the owner during vision', permit: true, first: defect, second: undefined, generations: 1, accepted: -1, ownerCancel: true },
        { name: 'cancelled during retry admission', permit: true, first: defect, second: undefined, generations: 1, accepted: -1, cancel: true },
    ] as const;
    for (const scenario of cases) {
        await t.test(scenario.name, async t => {
            const { ctx, deliveries } = context();
            const owner = config.allowedUserId;
            config.allowedUserId = ctx.from!.id;
            t.after(() => { config.allowedUserId = owner; });
            const available = { ...references, waist: null, damaged: true };
            const readRefs = enablePersonalPhotos(t, available);
            const controller = new AbortController();
            if (!('noControl' in scenario)) ctx.releaseBrowserUpdate = () => {};
            let operationSignal: AbortSignal | undefined;
            const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kira-photo-review-'));
            t.after(() => fs.rm(directory, { recursive: true, force: true }));
            const filenames = ['first.png', 'replacement.png'].map(file => path.join(directory, file));
            const plan = t.mock.method(completion, 'createChatCompletionForTask', async (task: string) => {
                assert.equal(task, 'lightweightText');
                assert.equal(readRefs.mock.callCount(), 1);
                return answer(JSON.stringify({ prompt, includesCharacter: true, referenceFraming: 'waist', photoReply: 'Нашла открытки у окна.' }));
            });
            const lifeRead = t.mock.method(life, 'getCurrentCharacterScene', async () => scene);
            let generated = 0;
            const generate = t.mock.method(generation, 'generateOpenAiImage', async (...args: Parameters<typeof generation.generateOpenAiImage>) => {
                const filename = filenames[generated++];
                assert.ok(filename);
                assert.equal(args[1], true);
                operationSignal ??= args[3];
                assert.equal(args[3], operationSignal);
                assert.equal(args[4], available);
                await fs.writeFile(filename, png);
                return filename;
            });
            let inspected = 0;
            const review = t.mock.method(outgoingDescription, 'describeOutgoingImage',
                async (...[data, mime, includesCharacter, options]: Parameters<typeof describeOutgoingImage>) => {
                    assert.deepEqual(data, png);
                    assert.equal(mime, 'image/png');
                    assert.equal(includesCharacter, true);
                    assert.equal(options.signal, operationSignal);
                    if ('ownerCancel' in scenario) {
                        assert.equal(cancelPersonalPhoto('api', config.allowedUserId), false);
                        assert.equal(cancelPersonalPhoto('telegram', config.allowedUserId), true);
                        assert.equal(cancelPersonalPhoto('telegram', config.allowedUserId), false);
                    }
                    assert.equal(options.expectedScene, prompt);
                    return inspected++ === 0 ? scenario.first : scenario.second;
                });
            const reserve = t.mock.method(retryBudget, 'reservePhotoRetry', async (signal?: AbortSignal) => {
                assert.equal(signal, operationSignal);
                await assert.rejects(fs.access(filenames[0]), { code: 'ENOENT' });
                if ('cancel' in scenario) controller.abort();
                return scenario.permit ? '2026-12-16' : undefined;
            });
            const result = await imageGenerationAgent('Покажи открытки рядом с собой', false, '', [], '', ctx, 'photo', controller.signal);
            await sendResultToUser(ctx, result);
            assert.equal(result.imageGenerated, scenario.accepted !== -1);
            assert.equal(result.generatedImagePath, filenames[scenario.accepted]);
            assert.equal(result.generatedImageDescription, scenario.accepted === 1 ? selfie : undefined);
            assert.equal(deliveries.filter(delivery => delivery.photo instanceof InputFile).length, scenario.accepted === -1 ? 0 : 1);
            const remaining = scenario.accepted === -1 ? [] : [path.basename(filenames[scenario.accepted])];
            assert.deepEqual(await fs.readdir(directory), remaining);
            assert.equal(generate.mock.callCount(), scenario.generations);
            assert.equal(review.mock.callCount(), scenario.generations);
            assert.equal(reserve.mock.callCount(), scenario.first && 'correction' in scenario.first && !('ownerCancel' in scenario) && !('noControl' in scenario) ? 1 : 0);
            assert.equal(lifeRead.mock.callCount(), 1);
            assert.equal(plan.mock.callCount(), 1);
            assert.equal(generate.mock.calls[0].arguments[0], prompt);
            if (scenario.generations === 2) {
                assert.ok(generate.mock.calls[1].arguments[0].includes(prompt));
                assert.ok(generate.mock.calls[1].arguments[0].includes(correction));
            }
        });
    }
});

test('a second independent drawing does not inherit the selfie or its identity', async t => {
    const { ctx } = context();
    const owner = config.allowedUserId;
    config.allowedUserId = ctx.from!.id;
    t.after(() => { config.allowedUserId = owner; });
    const scenes = t.mock.method(life, 'getCurrentCharacterScene', async () => 'Я у окна.');
    enablePersonalPhotos(t);
    t.mock.method(completion, 'createChatCompletionForTask', async () => answer('{"prompt":"picture","includesCharacter":false}'));
    const generate = t.mock.method(generation, 'generateOpenAiImage', async () => '/synthetic/photo.png');
    const tool = domainTools().find(item => item.name === 'images.generate')!;
    const classification = characterImageClassification('selfie');
    const input = { ctx, message: 'Пришли селфи и нарисуй трамвай', isForwarded: false,
        classification: { ...classification, details: { ...classification.details, imageDescription: 'Пришли селфи' } },
        messageHistory: [], signal: new AbortController().signal } as any;
    for (const prompt of ['A rewritten selfie', 'селфи', input.message]) {
        assert.equal((await tool.execute({ prompt }, input)).status, 'failed');
    }
    await tool.execute({ prompt: 'Пришли селфи' }, input);
    await tool.execute({ prompt: 'нарисуй трамвай' }, input);
    assert.deepEqual(generate.mock.calls.map(call => call.arguments[1]), [true, false]);
    assert.equal(scenes.mock.callCount(), 1);
    let round = 0;
    await runKiraRuntime(input, {
        persist: async () => {}, respond: async () => ({ responseText: 'Готово' }),
        forceLoop: true, decide: async () => round++ ? { finish: true } : {
            calls: ['Пришли селфи', ' Пришли селфи '].map((prompt, i) => ({
                id: 'photo' + i, tool: 'images.generate', args: { prompt },
            })),
        },
    });
    assert.equal(generate.mock.callCount(), 3, 'one additional generation across two equivalent runtime calls');
});

test('abort during receipt persistence keeps the receipt but suppresses photo delivery', async t => {
    const { ctx } = context();
    const controller = new AbortController();
    enablePersonalPhotos(t);
    t.mock.method(completion, 'createChatCompletionForTask', async () => answer('{"prompt":"portrait","includesCharacter":true}'));
    t.mock.method(generation, 'generateOpenAiImage', async () => '/synthetic/photo.png');
    const result = await runKiraRuntime({ ctx, message: 'Пришли селфи', classification: characterImageClassification('selfie'),
        isForwarded: false, forwardFrom: '', messageHistory: [] }, { signal: controller.signal, persist: async () => {
        if (ctx.session.agentRuntime?.receipts.some(r => r.tool === 'images.generate' && r.status === 'ok')) controller.abort();
    } });
    assert.ok(controller.signal.aborted);
    assert.equal(result.generatedImagePath, undefined);
    assert.ok(!result.imageGenerated);
    assert.doesNotMatch(result.responseText, /Держи/u);
    assert.match(result.responseText, /остановлена/u);
});

test('cancellation during a stalled scene read suppresses image generation and delivery', { timeout: 5000 }, async t => {
    const { ctx, deliveries } = context();
    const owner = config.allowedUserId;
    config.allowedUserId = ctx.from!.id;
    t.after(() => { config.allowedUserId = owner; });
    const controller = new AbortController();
    const scenes = t.mock.method(life, 'getCurrentCharacterScene', async () => {
        await Promise.resolve();
        controller.abort();
        return new Promise<string>(() => {});
    });
    enablePersonalPhotos(t);
    const plan = t.mock.method(completion, 'createChatCompletionForTask', async () => answer('{"prompt":"Window-side selfie","includesCharacter":true}'));
    const generate = t.mock.method(generation, 'generateOpenAiImage', async () => '/synthetic/scene.png');
    const result = await runKiraRuntime({ ctx, message: 'Можно взглянуть на тебя через камеру?',
        classification: characterImageClassification('selfie'), isForwarded: false, forwardFrom: '', messageHistory: [],
    }, { persist: async () => {}, signal: controller.signal });
    await sendResultToUser(ctx, result);
    assert.equal(scenes.mock.callCount(), 1);
    assert.equal(plan.mock.callCount(), 0);
    assert.equal(generate.mock.callCount(), 0);
    assert.equal(result.operationStatus, 'failed');
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].text, /Задача остановлена/u);
    assert.doesNotMatch(deliveries[0].text, /Держи|Операция завершена/u);
    assert.equal(deliveries[0].photo, undefined);
});

test('map history describes the actual marker without a provider URL or API key', async t => {
    const previousGender = config.eventDescriptionGender;
    config.eventDescriptionGender = 'мужской';
    t.after(() => { config.eventDescriptionGender = previousGender; });
    t.mock.method(completion, 'createChatCompletionForTask', async () => answer('{"queryType":"address_lookup","address":"Тестовая улица, 12"}'));
    t.mock.method(GoogleMapsService.prototype, 'geocodeAddress', async () => ({
        formatted_address: 'Тестовый город, Тестовая улица, 12', place_id: 'synthetic-place', geometry: { location: { lat: 1, lng: 2 } },
    }) as any);
    t.mock.method(GoogleMapsService.prototype, 'getStaticMapUrl', () => 'https://maps.invalid/static?key=synthetic-private-key');
    const result = await mapsAgent('Покажи на карте Тестовую улицу, 12');
    const text = generatedImageHistoryText(result);
    assert.equal(result.imageGenerated, true);
    assert.match(result.responseText ?? '', /Я также подготовил карту/u);
    assert.doesNotMatch(result.responseText ?? '', /подготовила/u);
    assert.match(text, /Тестовая улица, 12/);
    assert.match(text, /красным маркером/);
    assert.ok(!text.includes('https:') && !text.includes('synthetic-private-key'));
    assert.equal(result.generatedImageRequest, 'Покажи на карте Тестовую улицу, 12');
});

test('photo and speech stay separate; history, Reply and restart preserve the scene as assistant image context', async t => {
    const { ctx, deliveries } = context();
    const result = { responseText: 'Вот картинка!', imageGenerated: true, generatedImagePath: '/synthetic/scene.png', generatedImageDescription: cat };
    const merged = mergeProcessingResults([{ responseText: 'Готово.' }, result]);
    assert.equal(merged.generatedImageDescription, cat);
    await sendResultToUser(ctx, merged);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[0].text, merged.responseText);
    assert.ok(deliveries[1].photo instanceof InputFile);
    assert.equal(deliveries[1].options?.caption, undefined);
    assert.equal(ctx.session.messageHistory[0].content, cat);
    assert.equal(ctx.session.messageHistory[0].role, 'bot');
    assert.equal(ctx.session.messageHistory[0].kind, 'image');

    let row: any;
    t.mock.method(AppDataSource, 'getRepository', () => ({
        findOne: async () => row,
        upsert: async (next: any) => { row = JSON.parse(JSON.stringify(next)); },
    }) as any);
    await new storage.TypeORMSessionStorage(true).write('synthetic-photo', ctx.session);
    ctx.session = (await new storage.TypeORMSessionStorage(true).read('synthetic-photo'))!;
    assert.equal(ctx.session.messageHistory[0].kind, 'image');
    (ctx as any).message = { reply_to_message: { message_id: 2, photo: [{}] } };
    assert.equal(resolveReplyTo(ctx).replyToContent, cat);
    assert.equal(resolveReplyTo(ctx).replyContext?.delivery, 'photo');
});

test('skills runtime preserves each image scene through single and nested multi-result delivery', async () => {
    const first = { responseText: 'Первая картинка.', imageGenerated: true, generatedImageUrl: 'https://example.test/cat.png', generatedImageDescription: cat };
    assert.equal(mergeRuntimeResults([first]).generatedImageDescription, cat);
    const second = { responseText: 'Вторая картинка.', imageGenerated: true, generatedImageUrl: 'https://example.test/selfie.png', generatedImageDescription: selfie };
    const merged = mergeRuntimeResults([mergeRuntimeResults([first, second]), { responseText: 'Обе готовы.' }]);
    assert.deepEqual(merged.artifacts?.map(image => image.generatedImageDescription), [cat, selfie]);
    const { ctx, deliveries } = context();
    await sendResultToUser(ctx, merged);
    assert.equal(deliveries.length, 3);
    assert.ok(deliveries.slice(1).every(delivery => delivery.photo && !delivery.options?.caption));
    assert.deepEqual(ctx.session.messageHistory.map(item => item.content), [selfie, cat]);
    assert.ok(ctx.session.messageHistory.every(item => item.kind === 'image'));
    assert.equal(ctx.session.sentMessageContexts?.[2].text, cat);
    assert.equal(ctx.session.sentMessageContexts?.[3].text, selfie);
});

test('an artifact-only image keeps its request fallback and failed delivery saves no visual context', async () => {
    const merged = mergeRuntimeResults([{ responseText: 'Готово.', artifacts: [{ kind: 'image', url: 'https://example.test/cat.png', generatedImageRequest: 'Нарисуй кота с рыбкой' }] }]);
    const { ctx } = context();
    ctx.replyWithPhoto = async () => { throw new Error('synthetic delivery failure'); };
    await assert.rejects(sendResultToUser(ctx, merged), /synthetic delivery failure/);
    assert.equal(ctx.session.messageHistory.length, 0);
    const successful = context();
    await sendResultToUser(successful.ctx, merged);
    assert.match(successful.ctx.session.messageHistory[0].content, /Нарисуй кота с рыбкой/);
});

test('visual descriptions are excluded from delayed fact extraction and episodic evidence', async t => {
    const { ctx } = context();
    ctx.session.messageHistory = [
        { role: 'bot', content: cat, timestamp: new Date(), kind: 'image' },
        { role: 'bot', content: 'Вот картинка!', timestamp: new Date() },
        { role: 'user', content: 'Нарисуй кота', timestamp: new Date() },
    ];
    t.mock.method(episodes, 'createMemoryEpisode', async (_ctx: BotContext, messages: MessageHistory[]) => {
        assert.ok(messages.every(m => m.kind !== 'image' && !m.content.includes('золотой рыбкой')));
        return null;
    });
    t.mock.method(episodes, 'updateWorkingMemoryFromMessages', async () => undefined);
    let called = false;
    t.mock.method(FactExtractionService.prototype, 'extractFactsFromDialogue', async (pairs: DialoguePair[]) => {
        called = true;
        assert.ok(pairs.every(p => !p.botResponse.includes('золотой рыбкой')));
        return [];
    });
    assert.equal(await extractAndSaveFactsFromConversation(ctx), 0);
    assert.equal(called, true);
});

test('image-only history cannot become an episode or working-memory facts', async t => {
    const { ctx } = context();
    const images = [{ role: 'bot', content: selfie, timestamp: new Date(), kind: 'image' as const }];
    t.mock.method(completion, 'createChatCompletionForTask', async () => { assert.fail('image descriptions must not reach memory LLMs'); });
    assert.equal(await episodes.createMemoryEpisode(ctx, images), null);
    assert.equal(await episodes.updateWorkingMemoryFromMessages(ctx, images), undefined);
});

test('recurring runs persist both generated photos and browser photos without replacing live history', async t => {
    t.mock.method(communication, 'canSendTelegram', async () => true);
    const persisted: any[] = [];
    const contexts: any[] = [];
    t.mock.method(storage.TypeORMSessionStorage.prototype, 'read', async () => session());
    t.mock.method(storage, 'appendPersistedHistory', async (...args: Parameters<typeof storage.appendPersistedHistory>) => { persisted.push(args); });
    t.mock.method(storage, 'appendPersistedSentMessageContext', async (_id: number, context: SentMessageContext) => { contexts.push(context); });
    t.mock.method(storage, 'mergePersistedBackgroundContinuation', async () => {});
    t.mock.method(RecurringTaskRepository, 'completeRun', async () => undefined as any);
    t.mock.method(RecurringTaskRepository, 'failRun', async () => { assert.fail('task must succeed'); });
    t.mock.method(orchestrator, 'processMessage', async (ctx: BotContext) => {
        await replyWithPhotoAndStore(ctx, new InputFile(png), 'На скриншоте я показала страницу с котом.');
        return mergeRuntimeResults([
            { responseText: 'Готово!', imageGenerated: true, generatedImageUrl: 'https://maps.invalid/static', generatedImageDescription: cat },
            { responseText: 'И селфи.', imageGenerated: true, generatedImageUrl: 'https://example.test/selfie.png', generatedImageDescription: selfie },
        ]);
    });
    let photoId = 0;
    const bot: any = { api: {
        sendPhoto: async () => ({ message_id: ++photoId }),
        sendMessage: async () => ({ message_id: 10 }),
        raw: { sendRichMessage: async () => ({ message_id: 10 }) },
    } };
    const task: RecurringTask = {
        id: 'synthetic-image-task', profile: 'test', title: 'Картинка', prompt: 'Нарисуй кота',
        chatId: 730001, userId: 730001, chatType: 'private', status: 'active',
        schedule: { type: 'interval', intervalMinutes: 60, anchorDate: '2026-10-27' },
        timezone: 'Europe/Moscow', nextRunAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
        consecutiveFailures: 0, runCount: 0,
    };
    await executeRecurringTask(bot, task);
    assert.equal(photoId, 3);
    assert.equal(persisted.filter(entry => entry[3]?.kind === 'image').length, 3);
    assert.equal(contexts.filter(entry => entry.delivery === 'photo').length, 3);
    assert.ok(persisted.some(entry => entry[2] === cat));
    assert.ok(persisted.some(entry => entry[2] === selfie));
});

test('Telegram stop remains available while newer turns wait for session persistence', async t => {
    const { ctx } = context();
    const owner = config.allowedUserId;
    config.allowedUserId = ctx.from!.id;
    t.after(() => { config.allowedUserId = owner; });
    t.mock.method(generation, 'getImageSettings', () => new Promise(() => {}));
    let drain!: () => void;
    const flush = new Promise<void>(resolve => { drain = resolve; });
    let writes = 0;
    async function update(text: string) {
        const { ctx: updateContext, deliveries } = context();
        Object.assign(updateContext, { message: { text }, update: {} });
        if (!await handleTelegramPhotoControl(updateContext)) writes++;
        return deliveries;
    }
    let foreground: string | undefined;
    const work = withAccountAiOperation({ id: 'photo-turn', background: false }, () => runTelegramBrowserResponsive(ctx, async () => {
        await imageGenerationAgent('Покажи своё лицо', false, '', [], '', ctx, 'selfie');
        await flush;
        foreground = currentAccountAiOperation()?.id;
    }));
    try {
        await work;
        assert.match((await update('Создай напоминание'))[0].text, /завершается/u);
        const previouslyQueued = context();
        Object.assign(previouslyQueued.ctx, { update: {} });
        await runTelegramBrowserResponsive(previouslyQueued.ctx, async () => { writes++; });
        assert.match(previouslyQueued.deliveries[0].text, /завершается/u);
        let widgetAck = '';
        assert.equal(await handleTelegramPhotoControl({
            update: { widget_query: { id: 'widget', from: ctx.from, chat: ctx.chat } },
            api: { raw: { answerWidgetQuery: async (params: { data: string }) => { widgetAck = params.data; } } },
        } as never), true);
        assert.match(widgetAck, /Дождись/u);
        assert.match((await update('/cancel_photo'))[0].text, /Останавливаю/u);
        assert.equal(writes, 0);
        assert.match((await update('Новый запрос'))[0].text, /завершается/u);
    } finally { drain(); }
    await new Promise(resolve => setImmediate(resolve));
    await update('Новый запрос');
    assert.equal(writes, 1);
    assert.equal(foreground, 'photo-turn');
});
