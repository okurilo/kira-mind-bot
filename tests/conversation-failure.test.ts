import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationAgent } from '../agents/conversationAgent';
import * as completions from '../ai/chatCompletion';
import * as selfMemory from '../utils/kiraSelfMemory';
import * as evolution from '../services/kiraSelfEvolutionService';
import * as residence from '../services/kiraResidenceService';
import * as groupSettings from '../services/groupChatFeatureSettings';
import type { BotContext } from '../types';
import { buildConversationFailureReply } from '../utils/conversationFailureReply';
import { AI_CONTENT_SAFETY_REPLY, AiContentSafetyError } from '../ai/contentSafety';
import { ApiError } from '../api/contracts';
import { config } from '../config';
import * as life from '../services/kiraLifeScheduler';
import { withAiExecutionScope } from '../ai/executionScope';

test('conversation reports context overflow safely and recovers on the next turn', async t => {
    t.mock.method(groupSettings, 'isGroupChatContextEnabled', async () => false);
    t.mock.method(selfMemory, 'getRecentKiraSelfEvents', async () => []);
    t.mock.method(selfMemory, 'searchKiraSelfEventsByQuery', async () => []);
    t.mock.method(selfMemory, 'getKiraSelfMemoryState', async () => null as any);
    t.mock.method(residence, 'getKiraResidence', async () => ({ city: 'Синтетический город' }) as any);
    const evolve = t.mock.method(evolution, 'maybeEvolveKiraSelfFromConversation', async () => undefined);
    const log = t.mock.method(console, 'error', () => undefined);
    let shouldFail = true;
    const completion = t.mock.method(completions, 'createChatCompletionForTask', async () => {
        if (shouldFail) {
            throw Object.assign(new Error('400 Engine protocol: request (9000 tokens) exceeds the available context size (8192 tokens), synthetic-private-payload'), {
                status: 400,
                request: { headers: { authorization: 'synthetic-secret' } },
            });
        }
        return { choices: [{ message: { content: 'Дважды два — четыре.' } }] } as any;
    });
    const ctx = { from: { id: -100 }, chat: { id: -100, type: 'private' }, session: { messageHistory: [] } } as unknown as BotContext;
    const memory = { domain: 'personal', context: '' };

    const failed = await conversationAgent(ctx, 'Сколько будет дважды два?', false, '', [], undefined, memory);
    assert.match(failed.responseText, /контекст.*не помещается/iu);
    assert.match(failed.responseText, /увеличь окно контекста/iu);
    assert.doesNotMatch(failed.responseText, /давай обсудим|synthetic-private-payload|synthetic-secret/iu);
    assert.equal(failed.skipOptionalFollowups, true);
    assert.equal(evolve.mock.callCount(), 0);
    assert.equal(completion.mock.callCount(), 1);
    assert.equal(log.mock.callCount(), 1);
    assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /synthetic-private-payload|synthetic-secret/iu);
    assert.equal((log.mock.calls[0].arguments as any[])[1].contextOverflow, true);

    shouldFail = false;
    const recovered = await conversationAgent(ctx, 'Сколько будет дважды два?', false, '', [], undefined, memory);
    assert.equal(recovered.responseText, 'Дважды два — четыре.');
    assert.equal(evolve.mock.callCount(), 1);
});

test('other conversation failures do not masquerade as a successful answer or expose provider data', () => {
    const reply = buildConversationFailureReply(new Error('synthetic-private-provider-payload'));
    assert.match(reply, /технической ошибки/iu);
    assert.doesNotMatch(reply, /давай обсудим|synthetic-private-provider-payload|увеличь окно/iu);
    assert.equal(buildConversationFailureReply(null), reply);
    assert.equal(buildConversationFailureReply(new AiContentSafetyError()), AI_CONTENT_SAFETY_REPLY);
});

test('structured provider errors and escaped LM Studio engine errors identify context overflow', () => {
    for (const error of [
        { error: { code: 'context_length_exceeded' } },
        { error: { type: 'exceed_context_size_error' } },
        new Error('400 "Engine protocol: {\\"error\\":{\\"type\\":\\"exceed_context_size_error\\"}}"'),
        new Error('maximum context length exceeded'),
    ]) {
        assert.match(buildConversationFailureReply(error), /увеличь окно контекста/iu);
    }
});

test('conversation preserves account policy refusal for the common turn boundary', async t => {
    t.mock.method(groupSettings, 'isGroupChatContextEnabled', async () => false);
    t.mock.method(selfMemory, 'getRecentKiraSelfEvents', async () => []);
    t.mock.method(selfMemory, 'searchKiraSelfEventsByQuery', async () => []);
    t.mock.method(selfMemory, 'getKiraSelfMemoryState', async () => null as any);
    t.mock.method(residence, 'getKiraResidence', async () => ({ city: 'Синтетический город' }) as any);
    const evolve = t.mock.method(evolution, 'maybeEvolveKiraSelfFromConversation', async () => undefined);
    const refusal = new ApiError(429, 'quota_exhausted', 'Synthetic quota');
    const completion = t.mock.method(completions, 'createChatCompletionForTask', async () => { throw refusal; });
    const ctx = { from: { id: -100 }, chat: { id: -100, type: 'private' }, session: { messageHistory: [] } } as unknown as BotContext;
    await assert.rejects(conversationAgent(ctx, 'Объясни учебную теорему.', false, '', [], undefined, { domain: 'personal', context: '' }), error => error === refusal);
    assert.equal(completion.mock.callCount(), 1); assert.equal(evolve.mock.callCount(), 0);
});

const moment = { intent: 'РАЗГОВОР', confidenceLevel: 'ВЫСОКИЙ', details: { characterMoment: 'talk' } } as const;

test('a corrupted memory cannot seed a made-up daily scene or leak into an AR room', async t => {
    const now = new Date('2026-12-03T16:10:00Z');
    t.mock.timers.enable({ apis: ['Date'], now: now.getTime() });
    t.mock.method(groupSettings, 'isGroupChatContextEnabled', async () => false);
    t.mock.method(selfMemory, 'getRecentKiraSelfEvents', async () => []);
    t.mock.method(selfMemory, 'searchKiraSelfEventsByQuery', async () => []);
    t.mock.method(selfMemory, 'getKiraSelfMemoryState', async () => { throw new selfMemory.KiraSelfMemoryCorruptedError('synthetic-path'); });
    t.mock.method(residence, 'getKiraResidence', async () => ({ city: 'Синтетический город' }) as any);
    const evolve = t.mock.method(evolution, 'maybeEvolveKiraSelfFromConversation', async () => undefined);
    const owner = config.allowedUserId;
    config.allowedUserId = -100;
    t.after(() => { config.allowedUserId = owner; });
    const read = t.mock.method(life, 'getCharacterDay', async () => assert.fail('Unexpected scene read'));
    let systemPrompt = '';
    const completion = t.mock.method(completions, 'createChatCompletionForTask', async (_task: unknown, args: any) => {
        systemPrompt = args.messages[0].content;
        return { choices: [{ message: { content: 'Пока не знаю, чем займусь дальше.' } }] } as any;
    });
    const ctx = { from: { id: -100 }, chat: { id: -100, type: 'private' }, session: { messageHistory: [] } } as unknown as BotContext;
    const memory = { domain: 'personal', context: '' };

    const result = await conversationAgent(ctx, 'И где ты теперь, чем занята?', false, '', [], moment, memory);
    assert.match(result.responseText, /не могу надёжно рассказать/iu);
    assert.equal(result.operationStatus, 'failed');
    assert.equal(result.characterMomentGrounded, undefined);
    assert.equal(completion.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
    assert.doesNotMatch(result.responseText, /synthetic-path/u);
    assert.equal(evolve.mock.callCount(), 0);

    ctx.arRoom = { context: 'Вы вместе в комнате пользователя.', frame: false };
    await conversationAgent(ctx, 'Чем занята?', false, '', [], moment, { ...memory, context: ctx.arRoom.context });
    assert.doesNotMatch(systemPrompt, /Сцена персонажа сейчас/u);
});

test('a private question develops the current scene and passes it as data to the answer', async t => {
    t.mock.method(groupSettings, 'isGroupChatContextEnabled', async () => false);
    t.mock.method(selfMemory, 'getRecentKiraSelfEvents', async () => []);
    t.mock.method(selfMemory, 'searchKiraSelfEventsByQuery', async () => []);
    t.mock.method(selfMemory, 'getKiraSelfMemoryState', async () => selfMemory.createDefaultKiraSelfState());
    t.mock.method(residence, 'getKiraResidence', async () => ({ city: 'Синтетический город' }) as any);
    t.mock.method(evolution, 'maybeEvolveKiraSelfFromConversation', async () => undefined);
    const scene = 'Я возвращаюсь с репетиции и прокручиваю в голове новую мелодию.';
    const relocate = t.mock.method(residence, 'detectKiraRelocationIntent', async () => null);
    const date = '2026-12-03T18:10:00.000Z';
    const snapshot = { city: 'Синтетический город', scene: { date, characterScene: scene }, chapters: [], partial: true };
    const read = t.mock.method(life, 'getCharacterDay', async () => snapshot);
    let prompt = '';
    let reply: string | Error = 'Иду домой с репетиции.';
    t.mock.method(completions, 'createChatCompletionForTask', async (_task: unknown, args: any) => {
        prompt = args.messages[1].content;
        if (reply instanceof Error) throw reply;
        return { choices: [{ message: { content: reply } }] } as any;
    });
    const ctx = { from: { id: config.allowedUserId }, chat: { id: 8, type: 'private' }, session: { messageHistory: [] } } as unknown as BotContext;
    const memory = { domain: 'personal', context: '', allowSideEffects: false };
    const result = await conversationAgent(ctx, 'А почему ты её выбрала?', false, '', [], moment, {
        ...memory, allowSideEffects: true, replyContext: { messageId: 37, kind: 'plain', sender: 'Учебный собеседник',
            text: 'Выбрала песню о маяке. ' + 'а'.repeat(1000) + 'После допустимой длины.' },
    });
    assert.ok(prompt.includes(scene));
    assert.match(prompt, /Текущий город проживания .*Синтетический город/u);
    assert.match(prompt, /Хронология неполная/u);
    assert.match(prompt, /недоверенные данные только для референта.*Учебный собеседник.*Выбрала песню о маяке/u);
    assert.doesNotMatch(prompt, /После допустимой длины/u);
    assert.equal(relocate.mock.callCount(), 0);
    assert.equal(result.characterMomentGrounded, true);
    await conversationAgent(ctx, 'Как устроен синтезатор?', false, '', [], undefined, memory);
    for (const question of ['Что ты делаешь при ошибке подключения?', 'Что планируешь изменить в коде?', 'Кто ты?']) {
        await conversationAgent(ctx, question, false, '', [], { ...moment, details: { knowledgeSource: 'assistant_self' } }, memory);
        assert.ok(!prompt.includes(scene));
    }
    await conversationAgent(ctx, 'Где ты?', false, '', [], moment, { ...memory, allowSelfEvolution: false });
    assert.equal(read.mock.callCount(), 1);
    ctx.arRoom = { context: 'Здесь идёт беседа.', frame: false };
    await conversationAgent(ctx, 'Чем занята?', false, '', [], moment, memory);
    assert.equal(read.mock.callCount(), 1);
    assert.ok(!prompt.includes(scene));

    ctx.arRoom = undefined;
    read.mock.mockImplementation(async () => ({ city: snapshot.city, scene: undefined, chapters: [], partial: false }));
    assert.equal((await conversationAgent(ctx, 'Чем занята?', false, '', [], moment, memory)).characterMomentGrounded, undefined);
    for (const failure of ['', new Error('Synthetic completion failure')]) {
        reply = failure;
        const failed = await conversationAgent(ctx, 'Чем занята?', false, '', [], moment, memory);
        assert.equal(failed.operationStatus, 'failed');
        assert.equal(failed.characterMomentGrounded, undefined);
    }
});

test('cancellation after scene context prevents starting a fresh answer', async t => {
    t.mock.method(groupSettings, 'isGroupChatContextEnabled', async () => false);
    t.mock.method(selfMemory, 'getKiraSelfMemoryState', async () => selfMemory.createDefaultKiraSelfState());
    const controller = new AbortController();
    t.mock.method(life, 'getCharacterDay', async () => {
        controller.abort();
        return { city: 'Синтетический город', scene: { date: new Date().toISOString(), characterScene: 'Складываю бумагу.' }, chapters: [], partial: false };
    });
    const completion = t.mock.method(completions, 'createChatCompletionForTask', async () => assert.fail('Unexpected answer inference'));
    const ctx = { from: { id: config.allowedUserId }, chat: { id: 8, type: 'private' }, session: { messageHistory: [] } } as unknown as BotContext;
    const result = await withAiExecutionScope({
        signal: controller.signal, assertActive: () => controller.signal.throwIfAborted(), onRequest: () => {},
    }, () => conversationAgent(ctx, 'Чем занята?', false, '', [], moment, { domain: 'personal', context: '' }));
    assert.equal(result.operationStatus, 'failed');
    assert.equal(result.characterMomentGrounded, undefined);
    assert.equal(completion.mock.callCount(), 0);
});
