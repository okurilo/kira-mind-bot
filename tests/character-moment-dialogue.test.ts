import { AppDataSource } from '../data-source';
import { TypeORMSessionStorage } from '../services/SessionStorage';
import { sendResultToUser } from '../handlers/shared';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as completion from '../ai/chatCompletion';
import { config } from '../config';
import { processMessage, type MessageClassification } from '../orchestrator';
import * as features from '../services/backgroundFeatureService';
import * as behavior from '../services/behaviorMemoryService';
import { ChatGroupRepository } from '../services/ChatGroupRepository';
import * as communication from '../services/communicationProfileService';
import { DialogueJobRepository } from '../services/DialogueJobRepository';
import * as groups from '../services/groupChatFeatureSettings';
import * as life from '../services/kiraLifeScheduler';
import * as residence from '../services/kiraResidenceService';
import * as evolution from '../services/kiraSelfEvolutionService';
import type { BotContext, MessageHistory } from '../types';
import * as memory from '../utils/agentMemoryContext';
import * as selfMemory from '../utils/kiraSelfMemory';

test('a private character episode stays grounded across follow-ups while a new topic can use a fast answer', async t => {
    const owner = 740011;
    const oldOwner = config.allowedUserId;
    const oldMode = process.env.KIRA_ORCHESTRATION_MODE;
    const oldFast = process.env.KIRA_FAST_DIALOGUE_ENABLED;
    config.allowedUserId = owner;
    process.env.KIRA_ORCHESTRATION_MODE = 'skills';
    process.env.KIRA_FAST_DIALOGUE_ENABLED = 'true';
    t.after(() => {
        config.allowedUserId = oldOwner;
        if (oldMode === undefined) delete process.env.KIRA_ORCHESTRATION_MODE;
        else process.env.KIRA_ORCHESTRATION_MODE = oldMode;
        if (oldFast === undefined) delete process.env.KIRA_FAST_DIALOGUE_ENABLED;
        else process.env.KIRA_FAST_DIALOGUE_ENABLED = oldFast;
    });

    const scene = 'После репетиции сижу в жёлтом кардигане у окна и чиню макет маяка. Утром подбирала прозрачную бумагу для фонаря.';
    const turns = [
        { question: 'В каком городе ты живёшь?', answer: 'В синтетическом городе.' },
        { question: 'Чем ты сейчас занимаешься?', answer: 'Чиню макет маяка у окна.' },
        { question: 'Подробнее?', answer: 'Доделываю фонарь для макета.' },
        { question: 'А помимо этого?', answer: 'До этого у меня была репетиция.' },
        { question: 'Какие у тебя сегодня были дела?', answer: 'Утром подбирала бумагу для фонаря, потом была на репетиции.' },
    ];
    const newQuestion = 'Почему соль растворяется в воде?';
    const newAnswer = 'Молекулы воды притягивают и отделяют ионы соли.';
    const furtherQuestion = 'Что значит «ион» в этом объяснении?';
    const furtherAnswer = 'Это частица с электрическим зарядом.';
    const personalMoment = (): MessageClassification => ({
        intent: 'РАЗГОВОР', confidenceLevel: 'ВЫСОКИЙ',
        details: { characterMoment: 'talk', memoryTask: 'lookup', memoryNeed: 'full', responseComplexity: 'routine' },
        fastReply: { mode: 'defer' },
    });
    const recalled = t.mock.method(memory, 'fetchAgentMemoryContext', async () => ({ domain: 'personal', context: '', recalledMemories: [] }));
    const morning = new Date(Date.now() - 60 * 60_000).toISOString();
    const sceneStart = new Date(Date.now() - 10_000).toISOString();
    const readScene = t.mock.method(life, 'getCharacterDay', async () => ({
        city: 'Синтетический город', scene: { date: sceneStart, characterScene: scene }, chapters: [{ date: morning, characterScene: 'Подбираю бумагу для фонаря.' }, { date: sceneStart, characterScene: scene }], partial: false,
    }));
    const selfSearch = t.mock.method(selfMemory, 'searchKiraSelfEventsByQuery', async () => []);
    t.mock.method(selfMemory, 'getRecentKiraSelfEvents', async () => []);
    t.mock.method(selfMemory, 'getKiraSelfMemoryState', async () => selfMemory.createDefaultKiraSelfState());
    t.mock.method(residence, 'getKiraResidence', async () => ({ city: 'Синтетический город', source: 'default' as const }));
    t.mock.method(evolution, 'maybeEvolveKiraSelfFromConversation', async () => false);
    t.mock.method(groups, 'isGroupChatContextEnabled', async () => false);
    t.mock.method(behavior, 'getBehaviorMemoryContext', async () => '');
    t.mock.method(communication, 'communicationProfileContext', async () => '');
    t.mock.method(ChatGroupRepository, 'findAll', async () => []);
    t.mock.method(features, 'getBackgroundFeaturePreference', async () => true);
    const stage = t.mock.method(DialogueJobRepository, 'stage', async () => { throw new Error('Unexpected deferred job'); });

    const routingPrompts: string[] = [];
    const answerPrompts: string[] = [];
    t.mock.method(completion, 'createJsonChatCompletionForTask', async <T>(
        task: Parameters<typeof completion.createJsonChatCompletionForTask>[0],
        request: Parameters<typeof completion.createJsonChatCompletionForTask>[1],
    ): Promise<T> => {
        assert.equal(task, 'fastDialogue');
        const instructions = String(request.messages[0].content);
        const schema = instructions.split('\n').find(line => line.startsWith('Формат: {"intent"'));
        assert.ok(schema);
        const format = JSON.parse(schema.slice(schema.indexOf('{'), schema.lastIndexOf('}') + 1));
        assert.equal(format.details.photoFollowUp, false);
        assert.deepEqual(format.details.characterMoment.split('|').sort(), ['none', 'photo', 'selfie', 'talk']);
        const current = turns[routingPrompts.length];
        if (current) assert.equal(String(request.messages[1].content).split(current.question).length, 2,
            'Current turn appears only once in the classification input');
        const index = routingPrompts.push(request.messages.map(message => message.content).join('\n')) - 1;
        const result: MessageClassification = index < turns.length ? personalMoment() : {
            intent: 'РАЗГОВОР', confidenceLevel: 'ВЫСОКИЙ',
            details: { characterMoment: 'none', memoryNeed: 'none', responseComplexity: 'routine' },
            fastReply: { mode: 'answer', answer: index === turns.length ? newAnswer : furtherAnswer },
        };
        return result as T;
    });
    t.mock.method(completion, 'createChatCompletionForTask', async (
        task: Parameters<typeof completion.createChatCompletionForTask>[0],
        request: Parameters<typeof completion.createChatCompletionForTask>[1],
    ) => {
        assert.equal(task, 'conversation');
        const turn = turns[answerPrompts.push(String(request.messages[1].content)) - 1];
        assert.ok(turn);
        return {
            id: 'synthetic-completion', created: 0, model: 'synthetic-model', object: 'chat.completion' as const,
            choices: [{ index: 0, finish_reason: 'stop' as const, message: { role: 'assistant' as const, content: turn.answer, refusal: null } }],
        };
    });

    const history: MessageHistory[] = [
        { role: 'user', content: 'Какие свежие новости городских выставок?', timestamp: new Date() },
        { role: 'bot', content: 'Вот сводка новостей городских выставок.', timestamp: new Date() },
    ];
    const ctx = {
        reply: async () => ({ message_id: 123 }),
        from: { id: owner }, chat: { id: owner, type: 'private' },
        session: { messageHistory: [], reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 },
    } as unknown as BotContext;
    const storage = new TypeORMSessionStorage(true);
    let row: unknown;
    t.mock.method(AppDataSource, 'getRepository', (() => ({
        findOne: async () => structuredClone(row),
        upsert: async (value: unknown) => { row = JSON.parse(JSON.stringify(value)); },
    })) as unknown as typeof AppDataSource.getRepository);
    ctx.session.memoryRecallFocus = { ownerId: String(owner), channel: String(owner), people: [], query: 'Знакомые',
        requestKind: 'people_list', expiresAt: Date.now() + 60_000, evidenceIds: ['synthetic'] };
    let turnId = 0;
    async function send(question: string) {
        ctx.dialogueTurnId = `synthetic-turn-${++turnId}`;
        history.push({ role: 'user', content: question, timestamp: new Date() });
        ctx.session.messageHistory = history.slice().reverse();
        const result = await processMessage(ctx, question, false, '', history, undefined, { fastDialogue: true, turn: { userText: question } });
        const entry: MessageHistory = { role: 'bot', content: result.responseText, timestamp: new Date() };
        ctx.session.messageHistory.unshift(entry);
        if (result.characterMomentGrounded) {
            assert.equal(entry.characterMoment, undefined);
            if (turnId === 1) {
                const failing = { ...ctx, reply: async () => { throw new Error('delivery unavailable'); } } as unknown as BotContext;
                await assert.rejects(sendResultToUser(failing, result));
                assert.ok(ctx.session.memoryRecallFocus);
                assert.equal(entry.characterEpisodeDates, undefined);
                assert.equal(entry.characterMoment, undefined);
            }
            await sendResultToUser(ctx, result);
            assert.equal(entry.characterMoment, true);
            assert.equal(entry.messageId, 123);
            assert.equal(ctx.session.memoryRecallFocus, undefined);
        }
        await storage.write(String(owner), ctx.session);
        ctx.session = (await storage.read(String(owner)))!;
        if (result.characterMomentGrounded) assert.deepEqual(ctx.session.messageHistory[0].characterEpisodeDates, [sceneStart, morning]);
        history.splice(0, history.length, ...ctx.session.messageHistory.slice().reverse());
        return result;
    }

    for (const [index, turn] of turns.entries()) {
        const result = await send(turn.question);
        assert.equal(result.responseText, turn.answer);
        assert.equal(result.fastResponse, undefined);
        assert.equal(result.dialogueJobId, undefined);
        assert.equal(recalled.mock.callCount(), 0);
        assert.ok(answerPrompts[index]?.includes('Синтетический город'));
        assert.ok(answerPrompts[index]?.includes(scene));
        assert.ok(answerPrompts[index]?.includes(turn.question));
        assert.ok(!routingPrompts[index]?.includes(scene));
        if (index > 0) {
            assert.match(routingPrompts[index], /Предыдущий ответ относится к личному эпизоду/u);
            assert.ok(routingPrompts[index].includes(turns[index - 1].answer));
        }
    }

    const newTopic = await send(newQuestion);
    assert.equal(newTopic.responseText, newAnswer);
    assert.equal(newTopic.fastResponse, true);
    const otherFollowUp = await send(furtherQuestion);
    assert.equal(otherFollowUp.responseText, furtherAnswer);
    assert.equal(otherFollowUp.fastResponse, true);
    assert.doesNotMatch(routingPrompts.at(-1) ?? '', /Предыдущий ответ относится к личному эпизоду/u);
    assert.equal(routingPrompts.length, turns.length + 2);
    assert.equal(answerPrompts.length, turns.length);
    assert.equal(readScene.mock.callCount(), turns.length);
    assert.equal(selfSearch.mock.callCount(), 0);
    assert.equal(stage.mock.callCount(), 0);
});
