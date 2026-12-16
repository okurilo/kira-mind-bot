import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Api } from 'telegram';
import bigInt from 'big-integer';
import { AppDataSource } from '../data-source';
import * as features from '../services/backgroundFeatureService';
import * as telegram from '../services/telegram';
import * as settings from '../services/botSettingsService';
import * as completion from '../ai/chatCompletion';
import * as triage from '../ai/reflectionTriage';
import { config } from '../config';
import { getBufferStats, processBuffers, queueMessage } from '../services/reflectionModeService';
import { catchupPermissionEpoch, tickTelegramCatchup } from '../services/telegramCatchup';
import { syncPersonalSubscription } from '../services/reflectionModeScheduler';
import * as subscription from '../agents/readMessagesAgent';
import * as reflection from '../services/reflectionModeService';
import { telegramReminderProposals } from '../services/telegramReminderProposals';
import * as analyze from '../agents/analyzeConversationAgent';
import { MessageStore } from '../stores/MessageStore';

const now = Math.floor(Date.now() / 1000) * 1000;
const ago = (minutes: number) => now - minutes * 60_000;
function fixture(t: TestContext) {
    const original = config.allowedUserId;
    config.allowedUserId = 811111;
    t.after(() => { config.allowedUserId = original; });
    const data = { advice: false, enabled: true, epoch: ago(110), checkpoint: '', watermark: 0 };
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (feature: string) =>
        feature === 'reflection' || feature === 'telegramCatchup' && data.enabled || feature === 'personalAssistant' && data.advice);
    t.mock.method(AppDataSource, 'getRepository', () => ({
        findBy: async () => [{ key: 'background:telegramReading', updatedAt: new Date(data.epoch), value: 'true' }],
        findOneBy: async ({ key }: { key: string }) => ({ value: key.includes('telegram_catchup:') ? data.checkpoint : data.watermark }),
        upsert: async ({ value }: { value: string }) => { data.checkpoint = value; },
    }) as any);
    const dialog = (id: number, bot = false) => ({
        id: bigInt(id), entity: new Api.User({ id: bigInt(id), firstName: 'Альфа', bot }),
        isUser: true, inputEntity: new Api.PeerUser({ userId: bigInt(id) }), message: { date: ago(4) / 1000 },
    });
    const dialogs = [dialog(777000), dialog(811111), dialog(801, true), { ...dialog(802), isUser: false }, dialog(803)];
    const history: number[] = [];
    const client = {
        getDialogs: async ({ limit }: { limit: number }) => { assert.equal(limit, 50); return dialogs; },
        getMessages: async (peerId: Api.PeerUser, options: { limit: number }) => {
            assert.equal(options.limit, 12);
            history.push(Number(peerId.userId));
            const msg = (id: number, minutes: number, message: string, extra = {}) => new Api.Message({
                id, date: ago(minutes) / 1000, peerId, message, ...extra,
            });
            return [msg(7, 4, 'Чужой чат', { peerId: new Api.PeerUser({ userId: bigInt(42) }) }),
                msg(6, 4, 'Пересылка', { fwdFrom: {} }), msg(5, 5, 'Да', { out: true }),
                msg(4, 6, 'Сможешь заехать на встречу?', { entities: [new Api.MessageEntityBlockquote({ offset: 0, length: 10 })] }),
                msg(3, 10, 'Более раннее сообщение', { fromId: new Api.PeerChannel({ channelId: bigInt(42) }) }),
                msg(2, 70, 'Слишком давно')];
        },
    };
    const init = t.mock.method(telegram, 'initTelegramClient', async () => client as any);
    return { data, dialogs, dialog, history, init };
}

test('recovery is opt-in, starts from a healthy baseline and reads only recent unprocessed private messages once', async t => {
    const { data, dialogs, dialog, history, init } = fixture(t);
    const queued: Parameters<typeof queueMessage>[] = [];
    const enqueue: typeof queueMessage = async (...args) => { queued.push(args); };
    data.enabled = false;
    await tickTelegramCatchup(enqueue, true, ago(100));
    assert.equal(data.checkpoint, '');
    data.enabled = true;
    await tickTelegramCatchup(enqueue, true, ago(95));
    await tickTelegramCatchup(enqueue, false, ago(90));
    assert.equal(init.mock.callCount(), 0);
    dialogs.push(dialog(804), dialog(805), dialog(806));
    await tickTelegramCatchup(enqueue, false, now);
    assert.deepEqual(history, [803, 804, 805]);
    assert.deepEqual(queued.map(q => q[5]), [3, 4, 5, 3, 4, 5, 3, 4, 5]);
    assert.deepEqual(queued.slice(0, 3).map(q => q[4]), [false, false, true]);
    assert.deepEqual(queued.slice(0, 3).map(q => [q[6]?.hasUnknownSender, q[6]?.hasNestedQuote]), [[true, false], [false, true], [false, false]]);
    await tickTelegramCatchup(enqueue, true, now + 1000);
    assert.equal(history.length, 3);
    data.checkpoint = String(ago(15));
    data.watermark = ago(5);
    await tickTelegramCatchup(enqueue, true, now);
    assert.equal(queued.length, 9);
});

test('a permission change excludes disabled time and revokes queued recovery without losing overlapping live messages', async t => {
    const { data } = fixture(t);
    data.checkpoint = String(ago(15));
    data.epoch = ago(8);
    const priority = t.mock.method(triage, 'needsPriorityReflection', async () => false);
    await tickTelegramCatchup(queueMessage, true, now);
    assert.equal(priority.mock.callCount(), 0);
    assert.equal(getBufferStats().totalMessages, 2);
    assert.equal(MessageStore.getInstance().getMessages('803').length, 0);
    await queueMessage('803', 'Альфа', 'Да', new Date(ago(5)), true, 5);
    assert.equal(getBufferStats().totalMessages, 2);
    data.epoch = ago(2);
    const calls: any[] = [];
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async () => {});
    t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        calls.push(JSON.parse(params.messages[1].content));
        return { choices: [{ message: { content: '{"useful":false}' } }] } as any;
    });
    await processBuffers({} as any);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].newMessages.map((m: any) => m.messageId), [5]);
    assert.equal(getBufferStats().totalMessages, 0);
});

test('unavailable storage does not grant permission to read history', async t => {
    const { data, init } = fixture(t);
    data.checkpoint = String(ago(20));
    t.mock.method(AppDataSource, 'getRepository', () => { throw Error('offline'); });
    await assert.rejects(tickTelegramCatchup(queueMessage, true, now), /offline/);
    assert.equal(init.mock.callCount(), 0);
});

test('recovered messages reach the normal prescreen with their authors and honor the analysis watermark on restart', async t => {
    const { data, dialogs, dialog } = fixture(t);
    dialogs.splice(0, dialogs.length, dialog(804));
    data.checkpoint = String(ago(15));
    data.epoch = ago(8);
    const calls: any[] = [];
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async (key: string, value: string) => {
        if (key === 'reflection_last_analyzed:804') data.watermark = Number(value);
    });
    t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        calls.push(JSON.parse(params.messages[1].content));
        return { choices: [{ message: { content: '{"useful":false}' } }] } as any;
    });
    await tickTelegramCatchup(queueMessage, true, now);
    await processBuffers({} as any);
    assert.deepEqual(calls[0].newMessages.map((m: any) => [m.messageId, m.isOwn]), [[4, false], [5, true]]);
    assert.equal(data.watermark, ago(5));
    data.checkpoint = String(ago(15));
    await tickTelegramCatchup(queueMessage, true, now);
    assert.equal(getBufferStats().totalMessages, 0);
    assert.equal(calls.length, 1);
});

test('revoking catchup during inference drops the mixed decision and requeues only live messages', async t => {
    const { data, dialogs, dialog } = fixture(t);
    dialogs.splice(0, dialogs.length, dialog(805));
    data.checkpoint = String(ago(15));
    data.epoch = ago(8);
    data.advice = true;
    const calls: number[][] = [];
    const cards = t.mock.method(telegramReminderProposals, 'applyReview', async () => false);
    const analysis = t.mock.method(analyze, 'runAnalyzeConversationAgent', async () => []);
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async (key: string, value: string) => {
        if (key === 'reflection_last_analyzed:805') data.watermark = Number(value);
    });
    t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        calls.push(JSON.parse(params.messages[1].content).newMessages.map((m: any) => m.messageId));
        data.enabled = false;
        if (calls.length === 1) await queueMessage('805', 'Альфа', 'Буду в семь', new Date(ago(3)), true, 9);
        return { choices: [{ message: { content: JSON.stringify({ useful: calls.length === 1 }) } }] } as any;
    });
    await tickTelegramCatchup(queueMessage, true, now);
    await queueMessage('805', 'Альфа', 'Позвоню перед выездом', new Date(ago(4)), true, 8);
    await processBuffers({} as any);
    assert.deepEqual(calls, [[4, 5, 8]]);
    assert.equal(cards.mock.callCount(), 0);
    assert.equal(analysis.mock.callCount(), 0);
    assert.equal(data.watermark, 0);
    assert.equal(getBufferStats().totalMessages, 2);
    await processBuffers({} as any);
    assert.deepEqual(calls, [[4, 5, 8], [8, 9]]);
    assert.equal(data.watermark, ago(3));
});

test('a failed short restart retries recovery on the next healthy subscription tick before moving the checkpoint', async t => {
    const { data, history, init } = fixture(t);
    data.checkpoint = String(ago(6));
    t.mock.method(subscription, 'hasActivePersonalSubscription', () => true);
    t.mock.method(subscription, 'subscribeToNewMessages', async () => {});
    const queued = t.mock.method(reflection, 'queueMessage', async () => {});
    init.mock.mockImplementationOnce(async () => ({ getDialogs: async () => { throw Error('offline'); } }) as any);
    await assert.rejects(syncPersonalSubscription(true, ago(5)), /offline/);
    assert.equal(data.checkpoint, String(ago(6)));
    await syncPersonalSubscription(false, now);
    assert.deepEqual(history, [803]);
    assert.deepEqual(queued.mock.calls.map(call => call.arguments[5]), [5]);
    assert.equal(data.checkpoint, String(now));
    await syncPersonalSubscription(false, now + 5 * 60_000);
    assert.equal(init.mock.callCount(), 2, 'normal ticks stop fetching history after recovery');
});

test('revocation during classification discards inferred relationship and skips extraction', async t => {
    const { data, dialogs, dialog } = fixture(t);
    dialogs.splice(0, dialogs.length, dialog(806));
    data.checkpoint = String(ago(15));
    const writes: string[] = [];
    const extraction = t.mock.method(analyze, 'runAnalyzeConversationAgent', async () => []);
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async (key: string) => { writes.push(key); });
    const inference = t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        const classify = params.messages[1].content.includes('Определи домен');
        if (classify) data.epoch = ago(1);
        const result = classify ? { domain: 'work', relationship: 'коллега' } : { useful: true };
        return { choices: [{ message: { content: JSON.stringify(result) } }] } as any;
    });
    await tickTelegramCatchup(queueMessage, true, now);
    await processBuffers({} as any);
    assert.equal(inference.mock.callCount(), 2);
    assert.equal(data.epoch, ago(1));
    assert.ok(!writes.includes('reflection_chat_domain:806'));
    assert.ok(!writes.includes('reflection_last_analyzed:806'));
    assert.equal(extraction.mock.callCount(), 0);
});

test('delivery can revoke a mixed review without requeueing live messages inside the send guard', async t => {
    const { data, dialogs, dialog } = fixture(t);
    dialogs.splice(0, dialogs.length, dialog(807));
    data.checkpoint = String(ago(15));
    data.advice = true;
    const checks: Array<[boolean, number]> = [];
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async () => {});
    t.mock.method(completion, 'createChatCompletionForTask', async () =>
        ({ choices: [{ message: { content: '{"useful":false}' } }] }) as any);
    t.mock.method(telegramReminderProposals, 'applyReview', async (...args: any[]) => {
        const allowed = args[5];
        checks.push([await allowed(), getBufferStats().totalMessages]);
        data.enabled = false;
        checks.push([await allowed(), getBufferStats().totalMessages]);
        return false;
    });
    await tickTelegramCatchup(queueMessage, true, now);
    await queueMessage('807', 'Альфа', 'Буду в семь', new Date(ago(3)), true, 9);
    await processBuffers({} as any);
    assert.deepEqual(checks, [[true, 0], [false, 0]]);
    assert.equal(getBufferStats().totalMessages, 1);
});

test('repeating the current selection cannot reset recovery through the legacy reflection mirror', async t => {
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => true);
    const legacy = {key: 'KiraMindBot:reflection_mode_enabled', updatedAt: new Date(ago(5)), value: 'true'};
    const rows = [legacy];
    t.mock.method(AppDataSource, 'getRepository', () => ({findBy: async () => rows}) as any);
    assert.equal(await catchupPermissionEpoch(), ago(5));
    rows.push({key: 'background:reflection', updatedAt: new Date(ago(3)), value: 'true'});
    legacy.updatedAt = new Date(now);
    assert.equal(await catchupPermissionEpoch(), ago(3));
    legacy.value = 'false';
    assert.equal(await catchupPermissionEpoch(), ago(3));
    rows.pop();
    assert.equal(await catchupPermissionEpoch(), null);
});
