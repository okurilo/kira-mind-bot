import assert from 'node:assert/strict';
import { test } from 'node:test';
import { config } from '../config';
import { ApiError } from '../api/contracts';
import { currentAccountAiOperation, type AccountAiOperation } from '../ai/accountPolicy';
import * as completion from '../ai/chatCompletion';
import * as features from '../services/backgroundFeatureService';
import * as settings from '../services/botSettingsService';
import { processBuffers, queueMessage } from '../services/reflectionModeService';
import { TelegramReminderProposals, telegramReminderProposals, type TelegramReminderProposalState } from '../services/telegramReminderProposals';

const source = [
    'Забери завтра к полудню учебный макет.',
    'Без подтверждения из мастерской заказ не запустят.',
    'Я сам позвоню в мастерскую и подтвержу заказ.',
];
const grounded = 'Меня здесь больше всего волнует запуск заказа, ведь он зависит от одного подтверждения.';
const unsupported = 'Я уже поставила напоминание на завтра. Уверена, что залог за заказ внесён.';
const cases = ['approved', 'rejected', 'quota', 'revoked', 'invalid', 'disabled', 'reflection-off'] as const;

for (const [index, scenario] of cases.entries()) test(`Telegram secretary prescreen: ${scenario}`, async t => {
    // Give each scenario a separate hourly reflection budget.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + (index + 1) * 61 * 60_000 });
    const previousOwner = config.allowedUserId;
    config.allowedUserId = 718204;
    t.after(() => { config.allowedUserId = previousOwner; });
    let assistant = scenario !== 'disabled';
    let reflection = true;
    const enabled = async (feature: string) => feature === 'personalAssistant' ? assistant
        : feature === 'reflection' ? reflection : feature !== 'daytimeReflection';
    t.mock.method(features, 'isBackgroundFeatureEnabled', enabled);
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    const saved = t.mock.method(settings, 'setSetting', async (_key: string, _value: string) => {});

    const state: TelegramReminderProposalState = { version: 1, proposals: [], sentAt: [] };
    const reserve = t.mock.fn(async () => true);
    const service = new TelegramReminderProposals({ read: async () => state, update: async work => work(state) },
        { reserveOpinion: reserve, enabled });
    t.mock.method(telegramReminderProposals, 'context', (chatId: string) => service.context(chatId));
    t.mock.method(telegramReminderProposals, 'applyReview', (...args: Parameters<TelegramReminderProposals['applyReview']>) => service.applyReview(...args));
    const sent: string[] = [];
    const send = async (_id: number, content: unknown) => { sent.push(JSON.stringify(content)); return { message_id: 501 }; };
    const bot = { api: { sendRichMessage: send, sendMessage: send } } as any;
    const view = scenario === 'rejected' ? unsupported : grounded;
    const evidence = [{ messageId: 2, quote: source[1] }, { messageId: 3, quote: source[2] }];
    const candidate = { anchorMessageId: 1, text: 'Забрать учебный макет', remindAt: new Date(Date.now() + 86400_000).toISOString(),
        timing: 'suggested', confidence: .96, ownerRelevance: 'direct_request', evidence: [{ messageId: 1, quote: source[0] }] };
    const response = (content: object) => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] }) as any;
    const receipts: AccountAiOperation[] = [];
    const chat = String(730 + index);
    const reviewInputs: unknown[] = [];
    t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        receipts.push(currentAccountAiOperation()!);
        const input = JSON.parse(params.messages[1].content);
        if (input.newMessages && scenario === 'reflection-off') reflection = false;
        if (input.newMessages) return response({ useful: false, reminderReview: {
            candidates: scenario === 'approved' ? [] : [candidate], invalidated: [], opinion: {
                anchorMessageId: 3, kind: 'commitment', nextStep: 'plan', confidence: .96, view, evidence,
                participation: { type: 'owner_commitment', ...(scenario === 'invalid' ? evidence[0] : evidence[1]) },
            },
        } });
        reviewInputs.push(input);
        if (scenario === 'quota') throw new ApiError(429, 'operation_limit_exceeded', 'synthetic provider payload');
        if (scenario === 'revoked') assistant = false;
        return response({ approved: scenario !== 'rejected' });
    });

    for (const [i, quote] of source.entries()) await queueMessage(chat, 'Контакт Альфа', quote,
        new Date(Date.now() - 180_000 + i * 1000), i === 2, i + 1, { hasUnknownSender: false });
    await processBuffers(bot);
    await processBuffers(bot);

    const reviewed = scenario !== 'invalid' && scenario !== 'disabled' && scenario !== 'reflection-off';
    assert.deepEqual(reviewInputs, reviewed ? [{ view, kind: 'commitment', nextStep: 'plan', evidence: [
        { quote: source[1], role: 'counterpart', anchor: false }, { quote: source[2], role: 'owner', anchor: true, participation: 'owner_commitment' },
    ] }] : []);
    assert.equal(receipts.length, reviewed ? 2 : 1, 'No prescreen retry or review when structural or permission checks fail');
    assert.ok(receipts[0].background);
    if (reviewed) assert.deepEqual(receipts[0], receipts[1]);
    assert.ok(saved.mock.calls.some(call => call.arguments[0] === `reflection_last_analyzed:${chat}`));
    if (scenario === 'reflection-off') {
        assert.equal(sent.length, 0);
        assert.equal(reserve.mock.callCount(), 0);
        return;
    }
    assert.equal(sent.length, 1);
    assert.equal(reserve.mock.callCount(), scenario === 'approved' ? 1 : 0);
    if (scenario === 'approved') {
        assert.ok(sent[0].includes(grounded));
        assert.equal(state.proposals.length, 0);
    } else {
        assert.ok(sent[0].includes(candidate.text));
        assert.ok(!sent[0].includes(view));
        assert.equal(state.proposals[0].status, 'pending');
    }
});
