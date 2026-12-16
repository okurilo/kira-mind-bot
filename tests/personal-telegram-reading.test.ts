import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'telegram';
import { lastPersonalEventAt, subscribeToNewMessages } from '../agents/readMessagesAgent';
import * as policy from '../ai/accountPolicy';
import * as completion from '../ai/chatCompletion';
import * as triage from '../ai/reflectionTriage';
import * as settings from '../services/botSettingsService';
import * as features from '../services/backgroundFeatureService';
import * as telegram from '../services/telegram';
import { telegramReminderProposals } from '../services/telegramReminderProposals';
import { getBufferStats, processBuffers, queueMessage } from '../services/reflectionModeService';
import { MessageStore } from '../stores/MessageStore';
import { AppDataSource } from '../data-source';
import { config } from '../config';
import { sendDaytimeReflection } from '../services/inboxGuardianScheduler';

test('private Telegram events reach reflection after read receipt with DM reports off, including outgoing promises', async t => {
    let reading = true, reflection = true, daytime = false;
    const store = MessageStore.getInstance();
    t.after(() => store.clear());
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (key: string) =>
        key === 'telegramReading' ? reading : key === 'daytimeReflection' ? daytime : key === 'reflection' && reading && reflection);
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    t.mock.method(settings, 'setSetting', async () => {});
    t.mock.method(triage, 'needsPriorityReflection', async () => false);
    t.mock.method(telegramReminderProposals, 'context', async () => []);
    t.mock.method(telegramReminderProposals, 'applyReview', async () => {});
    const reviews: any[] = [];
    const daytimePrompts: string[] = [];
    t.mock.method(completion, 'createChatCompletionForTask', async (task: string, params: any) => {
        if (task === 'complexReasoning') {
            daytimePrompts.push(params.messages[1].content);
            return { choices: [{ message: { content: '{"items":[]}' } }] } as any;
        }
        reviews.push(params.messages);
        return { choices: [{ message: { content: '{"useful":false}' } }] } as any;
    });
    const handlers: ((event: any) => unknown)[] = [];
    const client = () => ({ addEventHandler: (fn: typeof handlers[number]) => handlers.push(fn) });
    let active: any;
    t.mock.method(telegram, 'isCurrentTelegramClient', (client: unknown) => active === client);
    const init = t.mock.method(telegram, 'initTelegramClient', async () => active);
    t.mock.method(telegram, 'preloadContactsList', async () => {});
    await subscribeToNewMessages();
    active = client();
    await Promise.all([subscribeToNewMessages(), subscribeToNewMessages()]);
    assert.equal(handlers.length, 3);
    const before = init.mock.callCount();
    await subscribeToNewMessages();
    assert.equal(init.mock.callCount(), before);
    active = client();
    await subscribeToNewMessages();
    assert.equal(handlers.length, 6);
    const [incoming, outgoing, read] = handlers.slice(3);
    function event(chatId: number, id: number, message: string, flags = {}, replyTo?: Api.MessageReplyHeader) {
        const peer = new Api.User({ id: chatId as any, firstName: 'Альфа', ...flags });
        return { isPrivate: true, message: { id, chatId, peerId: { userId: chatId }, message, replyTo,
            date: Math.floor(Date.now()/1000) - 180, getSender: async () => peer, getChat: async () => peer } };
    }
    for (const handle of [incoming, outgoing]) {
        await handle({ ...event(101, 1, 'Группа'), isPrivate: false });
        await handle(event(102, 2, 'Бот', { bot: true }));
        await handle(event(777000, 20, 'Служебное сообщение'));
        await handle(event(103, 3, 'Избранное', { self: true }));
        await handle(event(104, 4, 'Удалён', { deleted: true }));
    }
    const reply = event(105, 6, 'Да', {}, new Api.MessageReplyHeader({ replyToMsgId: 5 }));
    await outgoing(reply);
    await outgoing(reply);
    incoming(event(105, 5, 'Завтра позвонишь?', {}, new Api.MessageReplyHeader({ replyToMsgId: 4 })));
    read({ peer: { userId: 105 }, maxId: 5 });
    await outgoing(event(106, 7, 'Завтра заеду за ключами', { username: 'synthetic_sabbotina' },
        new Api.MessageReplyHeader({ replyToMsgId: 5, replyToPeerId: new Api.PeerUser({ userId: 105 as any }) })));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(lastPersonalEventAt() instanceof Date);
    assert.equal(getBufferStats().totalMessages, 3);
    assert.ok(store.getMessages('105').every(m => m.isRead));
    await processBuffers({} as any);
    assert.equal(reviews.length, 2);
    assert.deepEqual(JSON.parse(reviews[0][1].content).newMessages.map((m: any) => [m.messageId, m.isOwn]), [[5, false], [6, true]]);
    assert.equal(JSON.parse(reviews[1][1].content).chatTitle, 'Альфа');
    assert.equal(JSON.parse(reviews[1][1].content).newMessages[0].text, 'Завтра заеду за ключами');
    assert.equal(store.getMessages('106')[0].replyToMessageId, undefined);
    const quietHours = config.kiraLifeProactiveQuietHoursEnabled;
    config.kiraLifeProactiveQuietHoursEnabled = false;
    t.after(() => { config.kiraLifeProactiveQuietHoursEnabled = quietHours; });
    t.mock.method(AppDataSource, 'getRepository', () => ({ findOneBy: async () => null }));
    daytime = true;
    assert.equal(await sendDaytimeReflection({} as any, { chatId: '105', currentMessageIds: [5] }), false);
    assert.equal(daytimePrompts.length, 1);
    const messages = daytimePrompts[0].split('\n').filter(line => line.startsWith('{"messageId"'))
        .map(line => JSON.parse(line));
    assert.deepEqual(messages.map(({ messageId, isOwn, replyToMessageId }) => [messageId, isOwn, replyToMessageId]),
        [[5, false, 4], [6, true, 5]]);
    reflection = false;
    await outgoing(event(107, 8, 'Без анализа'));
    reading = false;
    await outgoing(event(108, 9, 'Чтение выключено'));
    assert.equal(store.getMessages('108').length, 0);
    assert.equal(getBufferStats().totalMessages, 0);
});

test('prescreen failure retries once under the original receipt before any effects, with the same hourly cap', async t => {
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => true);
    t.mock.method(settings, 'getSetting', async (_key: string, fallback: string) => fallback);
    const saved = t.mock.method(settings, 'setSetting', async () => {});
    t.mock.method(telegramReminderProposals, 'context', async () => []);
    const apply = t.mock.method(telegramReminderProposals, 'applyReview', async () => {});
    const receipts: string[] = [];
    t.mock.method(completion, 'createChatCompletionForTask', async () => {
        receipts.push(policy.currentAccountAiOperation()!.id);
        if (receipts.length === 2) return { choices: [{ message: { content: '{"useful":false,"reminderReview":{"candidates":[],"invalidated":[]}}' } }] } as any;
        throw Error('provider offline');
    });
    const start = getBufferStats().analysesThisHour;
    const run = () => processBuffers({} as any);
    await queueMessage('201', 'Альфа', 'Позвоню завтра', new Date(Date.now() - 180000), true, 10);
    await run();
    assert.equal(getBufferStats().totalMessages, 1);
    assert.equal(saved.mock.callCount(), 0);
    assert.equal(apply.mock.callCount(), 0);
    await run();
    await run();
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0], receipts[1]);
    assert.ok(saved.mock.callCount());
    await queueMessage('202', 'Бета', 'Заберу сегодня', new Date(Date.now() - 180000), true, 11);
    await run();
    await run();
    assert.equal(getBufferStats().totalMessages, 0);
    assert.equal(getBufferStats().analysesThisHour, start + 4);
});
