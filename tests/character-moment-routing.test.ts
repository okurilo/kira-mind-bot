import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as conversation from '../agents/conversationAgent';
import { config } from '../config';
import { runKiraRuntime, type RuntimeDependencies } from '../orchestration/runtime/kernel';
import type { KiraRuntimeInput } from '../orchestration/runtime/types';
import type { MessageClassification } from '../orchestrator';
import type { BotContext, ConversationReplyContext } from '../types';
import { isPersonalTalk } from '../utils/assistantSelfPhoto';

const OWNER = 740051;
const TWO_QUESTIONS = 'Расскажи, чем ты сегодня занималась, и расскажи, как это повлияло на твоё настроение.';

function ownerContext(t: TestContext): BotContext {
    const previous = config.allowedUserId;
    config.allowedUserId = OWNER;
    t.after(() => { config.allowedUserId = previous; });
    return { from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, session: { messageHistory: [] } } as unknown as BotContext;
}

function talkInput(ctx: BotContext, message = TWO_QUESTIONS): KiraRuntimeInput {
    return { ctx, message, isForwarded: false, forwardFrom: '', messageHistory: [], classification: {
        intent: 'РАЗГОВОР', confidenceLevel: 'ВЫСОКИЙ',
        details: { characterMoment: 'talk', knowledgeSource: 'assistant_self', memoryNeed: 'none' },
    } };
}

test('one personal subject skips tool planning even with action words and two clauses, and retains reply provenance', async t => {
    const ctx = ownerContext(t);
    const response = t.mock.method(conversation, 'conversationAgent', async () => ({ responseText: 'Реставрирую бумажный фонарь.' }));
    let planningCalls = 0;
    const decide: RuntimeDependencies['decide'] = async () => {
        planningCalls++;
        return { finish: true };
    };
    const replyContext: ConversationReplyContext = {
        messageId: 7, sender: 'Синтетический персонаж', kind: 'plain', text: 'Утром я собиралась заняться бумажным фонарём.',
    };
    for (const [message, reply] of [[TWO_QUESTIONS, undefined], ['Что тебе сегодня больше всего запомнилось?', replyContext],
        ['Расскажи, что тебе сегодня запомнилось, и расскажи, как это повлияло на твоё настроение', undefined]] as const) {
        const result = await runKiraRuntime({ ...talkInput(ctx, message), replyContext: reply }, { decide, persist: async () => {} });
        assert.equal(result.responseText, 'Реставрирую бумажный фонарь.');
    }
    assert.equal(planningCalls, 0);
    assert.equal(response.mock.callCount(), 3);
    assert.equal(response.mock.calls[0].arguments[6]?.synthesisMode, undefined);
    assert.deepEqual(response.mock.calls[1].arguments[6]?.replyContext, replyContext);
    assert.equal(ctx.session.agentRuntime, undefined);
});

test('typed actions and sources prevent admission to the personal route', () => {
    const base: MessageClassification = {
        intent: 'РАЗГОВОР', confidenceLevel: 'ВЫСОКИЙ', details: { characterMoment: 'talk' },
    };
    assert.equal(isPersonalTalk(base), true);
    const emptyDetails = JSON.parse('{"knowledgeSource":null,"telegramProfile":false,"telegramProfileSelection":null,"mcpAccess":"none","mcpServers":[],"mcpAllowWeb":false,"workoutAccess":"none","relationshipRole":null,"contactQuery":null}');
    assert.equal(isPersonalTalk({ ...base, details: { ...base.details, ...emptyDetails } }), true);
    assert.equal(isPersonalTalk({ ...base, confidenceLevel: 'СРЕДНИЙ' }), false);
    assert.equal(isPersonalTalk({ ...base, subIntents: [{ intent: 'НАПОМИНАНИЕ' }] }), false);
    const independentDetails: Partial<MessageClassification['details']>[] = [
        { telegramProfile: true }, { telegramProfileSelection: { action: 'select', candidateId: 1 } },
        { messagesCheckType: 'ANALYZE_CONVERSATION' }, { mcpAccess: 'read' }, { mcpServers: ['synthetic'] },
        { workoutAccess: 'read' }, { externalVerification: 'availability' }, { knowledgeSource: 'external_current' },
        { browserWorkspace: { id: 'synthetic', relation: 'continue' } }, { reminderAction: 'create' },
    ];
    for (const details of independentDetails) {
        assert.equal(isPersonalTalk({ ...base, details: { ...base.details, ...details } }), false, JSON.stringify(details));
    }
});

test('other channels, restricted runs and actual actions keep the existing planning boundary', async t => {
    const ctx = ownerContext(t);
    const details = talkInput(ctx).classification.details;
    let planningCalls = 0;
    const dependencies: RuntimeDependencies = {
        decide: async () => { planningCalls++; return { finish: true }; },
        respond: async (_input, _memory, synthesisMode) => {
            assert.equal(synthesisMode, 'tools');
            return { responseText: 'Синтетический итог.' };
        },
        persist: async () => {},
    };
    const cases: Array<Partial<KiraRuntimeInput>> = [
        { isForwarded: true }, { recurringTaskRun: true }, { readOnly: true },
        { ctx: Object.assign(Object.create(ctx), { arRoom: { context: 'Синтетическая комната.', frame: false } }) },
        { ctx: Object.assign(Object.create(ctx), { from: { ...ctx.from!, id: OWNER + 1 } }) },
        { ctx: Object.assign(Object.create(ctx), { chat: { id: OWNER, type: 'group', title: 'Синтетическая группа' } }) },
        { message: 'Переезжай в Псков и расскажи, как тебе там.' },
        { message: 'Чем ты сегодня занималась, и отправь сообщение тестовому контакту' },
        { message: 'Чем ты сегодня занималась, и найди свежую афишу городских выставок на выходные' },
        { message: 'Чем ты сегодня занималась и расскажи актуальное расписание городских выставок на выходные' },
        { message: 'Запомни, что я собираю бумажные фонари.' },
        { classification: { ...talkInput(ctx).classification, details: { ...details, telegramProfile: true } } },
        { classification: { ...talkInput(ctx).classification, subIntents: [{ intent: 'НАПОМИНАНИЕ' }] } },
    ];
    for (const overrides of cases) {
        const caseContext: BotContext = Object.assign(Object.create(overrides.ctx ?? ctx), { session: { ...ctx.session } });
        const input = { ...talkInput(ctx), ...overrides, ctx: caseContext };
        const result = await runKiraRuntime(input, dependencies);
        assert.equal(result.responseText, 'Синтетический итог.');
    }
    assert.equal(planningCalls, cases.length);
});

test('cancellation prevents starting or delivering a personal answer', async t => {
    const ctx = ownerContext(t);
    for (const preAborted of [true, false]) {
        const controller = new AbortController();
        if (preAborted) controller.abort();
        let responses = 0;
        const result = await runKiraRuntime(talkInput(ctx), {
            signal: controller.signal,
            respond: async () => {
                responses++;
                controller.abort();
                return { responseText: 'Ответ после отмены.' };
            },
        });
        assert.equal(result.operationStatus, 'failed');
        assert.equal(result.responseText, 'Разговор прерван.');
        assert.equal(responses, preAborted ? 0 : 1);
    }
});
