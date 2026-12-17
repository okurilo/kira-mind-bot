import assert from 'node:assert/strict';
import { test } from 'node:test';
import bigInt from 'big-integer';
import { Api } from 'telegram';
import { NewMessageEvent } from 'telegram/events';
import { subscribeToNewMessages } from '../agents/readMessagesAgent';
import * as tracking from '../services/chatGroupTracker';
import * as features from '../services/backgroundFeatureService';
import * as telegram from '../services/telegram';
import * as analysis from '../agents/trackingAnalysisAgent';
import { MessageStore } from '../stores/MessageStore';

test('live group hints use the active incoming subscription, honor consent and never fetch entities or populate DMs', async t => {
    let enabled = false;
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (feature: string) =>
        feature === 'telegramReading' || (feature === 'chatGroupTracking' && enabled));
    const handlers: Array<(event: unknown) => unknown> = [];
    const client = () => ({ addEventHandler: (fn: typeof handlers[number]) => handlers.push(fn) });
    let active = client();
    t.mock.method(telegram, 'isCurrentTelegramClient', (candidate: unknown) => candidate === active);
    t.mock.method(telegram, 'initTelegramClient', async () => active as any);
    t.mock.method(telegram, 'preloadContactsList', async () => {});
    t.mock.method(tracking, 'isTrackedGroup', (id: number) => id === -1001234567890);
    const review = t.mock.method(tracking, 'requestUrgentGroupReview', () => {});
    const signal = t.mock.method(analysis, 'hasUrgentSignal');
    const rpc = t.mock.fn();
    const event = (overrides = {}) => ({
        isGroup: true, isChannel: true, isPrivate: false,
        message: { id: 8, chatId: -1001234567890, message: 'Срочно! Встречу отменили, ответьте прямо сейчас.',
            chat: { participantsCount: 30 }, getChat: rpc, getSender: rpc, ...overrides },
    });
    await Promise.all([subscribeToNewMessages(), subscribeToNewMessages()]);
    assert.equal(handlers.length, 3);
    await handlers[0](event());
    enabled = true;
    active = client();
    await subscribeToNewMessages();
    await handlers[0](event());
    const incoming = handlers[3];
    for (const flags of [
        { chatId: -456 }, { chatId: 456 }, { id: 0 }, { chat: { forum: true } },
        { chat: { broadcast: true } }, { chat: { participantsCount: 1000 } },
        { sender: { bot: true } }, { fwdFrom: {} }, { out: true }, { post: true },
    ]) await incoming(event(flags));
    assert.equal(signal.mock.callCount(), 0);
    await incoming(event({ message: 'Всем хорошего дня!' }));
    assert.equal(review.mock.callCount(), 0);
    await incoming(event());
    const message = new Api.Message({
        id: 9, date: 1_800_000_000, peerId: new Api.PeerChannel({ channelId: bigInt(1234567890) }),
        out: false, post: false, message: 'Срочно, через 10 минут закрывают вход!',
    });
    const realEvent = new NewMessageEvent(message, new Api.UpdateNewChannelMessage({ message, pts: 1, ptsCount: 1 }));
    await incoming(realEvent);
    assert.deepEqual(review.mock.calls.map(c => c.arguments), [[-1001234567890, 8], [-1001234567890, 9]]);
    assert.equal(rpc.mock.callCount(), 0);
    assert.deepEqual(MessageStore.getInstance().getMessages('-1001234567890'), []);
});
