import assert from 'node:assert/strict';
import test from 'node:test';
import * as policy from '../services/telegramCommunication';
import { deleteMessageDraft, getMessageDraft, saveMessageDraft, sendMessageFromDraftDetailed } from "../agents/sendMessagesAgent";
import * as notifications from "../services/uiNotifications";
import * as analytics from "../services/productAnalytics";
import { config } from "../config";
import type { TelegramDelivery } from '../services/telegramAuditStore';
import * as telegram from '../services/telegram';
import { ContactsStore } from '../stores/ContactsStore';
import { MessageTracker } from '../MessageTracker';
import { cancelReminder, getActiveReminderIds, Reminder, ReminderStatus, scheduleReminder } from '../reminder';
import { ReminderRegistry } from '../stores/ReminderRegistry';
import { ReminderRepository } from '../services/ReminderRepository';
import * as memorySync from '../services/ReminderMemorySync';

test('strict mode prevents personal, group, voice, tracked forward and scheduled deliveries', async t => {
    t.mock.method(policy, 'ownerOnlyEnabled', async () => true);
    const audit = t.mock.method(policy, 'recordTelegramDelivery', () => {});
    const send = t.mock.fn(async () => ({ id: 8, message_id: 8 }));
    const client = { sendMessage: send, sendFile: send, forwardMessages: send } as any;
    telegram.setBotApi(client);
    t.after(() => telegram.setBotApi(null as any));
    assert.equal((await telegram.sendMessage(client, 21, 'text')).success, false);
    assert.equal((await telegram.sendMessageToChat(client, -22, 'text')).success, false);
    assert.equal((await telegram.sendVoiceMessage(client, 21, 'fake.ogg')).success, false);
    assert.equal((await telegram.sendVoiceMessageToChat(client, -22, 'fake.ogg')).success, false);
    assert.equal(await telegram.deliverUserMessage(client, -22, {kind: 'forward', sourceId: 2, fromPeer: 21}), null);
    assert.equal((await telegram.sendMessage(client, config.allowedUserId, "saved")).success, false);
    const scheduled = ContactsStore.getInstance().scheduleMessage(21, 'later', new Date());
    assert.equal(await telegram.sendScheduledMessage(scheduled.id), false);
    assert.equal(scheduled.status, 'failed');
    assert.equal(send.mock.callCount(), 0);
    assert.equal(audit.mock.callCount(), 0);
});

test('personal account audit uses actual sent text, speech, forward and leaves reply tracking intact', async t => {
    t.mock.method(policy, 'ownerOnlyEnabled', async () => false);
    const events: TelegramDelivery[] = [];
    t.mock.method(policy, 'recordTelegramDelivery', (entry: TelegramDelivery) => events.push(entry));
    ContactsStore.getInstance().saveContact({ id: 21, firstName: 'Test', username: 'test_user' });
    const client = {
        sendMessage: async (_id: number, options: { message: string }) => ({ id: 41, message: options.message }),
        sendFile: async () => ({ id: 42 }),
        forwardMessages: async () => [{ id: 43, message: 'reply' }],
    } as any;
    assert.equal((await telegram.sendMessage(client, 21, 'hello', true, 11)).success, true);
    assert.equal(MessageTracker.getInstance().getTrackedMessageInfo(41)?.originalChatId, 11);
    assert.equal((await telegram.sendVoiceMessage(client, 21, 'private-path.ogg', false, null, 'spoken')).success, true);
    await telegram.deliverUserMessage(client, 11, {kind: 'forward', sourceId: 2, fromPeer: 21});
    assert.equal(events[0].recipientName, 'Test @test_user');
    assert.match(events[0].body!, /^hello\n\n.*\n✉️/u);
    assert.deepEqual(events.map(e => [e.sender, e.recipientId, e.messageId, e.kind]), [
        ['user', 21, 41, 'text'], ['user', 21, 42, 'voice'], ['user', 11, 43, 'forward'],
    ]);
    assert.equal(events[1].body, 'spoken');
    assert.equal(events[2].body, 'reply');
    assert.doesNotMatch(JSON.stringify(events), /private-path/);
});

test('group Bot API success is not double logged, ordinary failure falls back once and restrictions stop fallback', async t => {
    let allowed = true;
    t.mock.method(policy, 'ownerOnlyEnabled', async () => !allowed);
    const events: TelegramDelivery[] = [];
    t.mock.method(policy, 'recordTelegramDelivery', (entry: TelegramDelivery) => events.push(entry));
    const sendMessage = t.mock.fn(async () => ({ id: 91 }));
    const client = { sendMessage } as any;
    const deliver = () => telegram.sendMessageToChat(client, -123, 'test', 'Group');
    t.after(() => telegram.setBotApi(null as any));
    telegram.setBotApi({ sendMessage: async () => ({ message_id: 90 }) } as any);
    assert.equal((await deliver()).messageId, 90);
    assert.equal(events.length, 0);
    telegram.setBotApi({ sendMessage: async () => { throw new Error('ordinary error'); } } as any);
    assert.equal((await deliver()).messageId, 91);
    assert.equal(events[0].recipientName, 'Group');
    telegram.setBotApi({ sendMessage: async () => { throw new policy.TelegramCommunicationBlocked(); } } as any);
    assert.equal((await deliver()).success, false);
    telegram.setBotApi({ sendMessage: async () => { allowed = false; throw new Error('changed'); } } as any);
    assert.equal((await deliver()).success, false);
    assert.equal(sendMessage.mock.callCount(), 1);
    assert.equal(events.length, 1);
});

test('audit failure cannot turn a delivery into a retry, transport failures are never audited', async t => {
    t.mock.method(policy, 'ownerOnlyEnabled', async () => false);
    const audit = t.mock.method(policy, 'recordTelegramDelivery', () => { throw new Error('audit'); });
    const client = { sendMessage: async () => ({ id: 92 }) } as any;
    assert.equal((await telegram.sendMessage(client, 21, 'test')).success, true);
    client.sendMessage = async () => { throw new Error('transport'); };
    assert.equal((await telegram.sendMessage(client, 21, 'test')).success, false);
    assert.equal(audit.mock.callCount(), 1);
});

test('blocked recurring group reminder skips this occurrence and preserves its schedule', async t => {
    t.mock.method(policy, 'canSendTelegram', async () => false);
    t.mock.method(ReminderRepository, 'update', async () => {});
    t.mock.method(ReminderRepository, 'delete', async () => {});
    t.mock.method(memorySync, 'createOrRefreshReminderMemoryForUserId', async () => {});
    let next: Reminder | undefined;
    t.mock.method(ReminderRepository, 'save', async (r: Reminder) => { next = r; });
    t.after(async () => {
        if (!next) return;
        await cancelReminder(next.id);
        ReminderRegistry.getInstance().remove(next.id);
    });
    const reminder: Reminder = { id: 'group', chatId: -21, text: 'repeat', dueDate: new Date(Date.now() - 1000),
        createdAt: new Date(), recurrence: { type: 'daily', interval: 1 } };
    const send = t.mock.fn();
    scheduleReminder({ api: { sendMessage: send, sendRichMessage: send } } as any, reminder);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(send.mock.callCount(), 0);
    assert.equal(reminder.status, ReminderStatus.Expired);
    assert.ok(next && next.chatId === reminder.chatId && next.dueDate.getTime() > Date.now());
    assert.equal(next.status, ReminderStatus.Pending);
    assert.ok(getActiveReminderIds().includes(next.id));
});

test('draft approval under strict mode cannot schedule a send or create a voice message', async t => {
    t.mock.method(policy, 'ownerOnlyEnabled', async () => true);
    const init = t.mock.method(telegram, 'initTelegramClient', async () => undefined);
    for (const mode of ['text', 'voice'] as const) {
        saveMessageDraft(11, 12, 'draft', new Date(Date.now() + 60_000), false, false, undefined, mode);
        const result = await sendMessageFromDraftDetailed(11);
        assert.equal(result.success, false);
        assert.match(result.errorMessage!, /Общаться только со мной/);
        assert.ok(getMessageDraft(11));
        deleteMessageDraft(11);
    }
    assert.equal(init.mock.callCount(), 0);
});

test('owner reminder stays private even with a previously approved group target', async t => {
    t.mock.method(policy, 'canSendTelegram', async (id: number) => id === 11);
    t.mock.method(policy, 'ownerOnlyEnabled', async () => true);
    const init = t.mock.method(telegram, 'initTelegramClient', async () => undefined);
    t.mock.method(ReminderRepository, 'update', async () => {});
    t.mock.method(ReminderRepository, 'delete', async () => {});
    t.mock.method(notifications, 'queueUiNotification', () => {});
    t.mock.method(analytics, 'recordBackgroundDelivery', async () => {});
    const reminder: Reminder = { id: 'private', chatId: 11, text: 'repeat', displayText: 'private note',
        dueDate: new Date(Date.now() - 1000), createdAt: new Date(),
        targetChat: { type: 'group', groupName: 'external' }, targetChatNotifyStatus: 'enabled' };
    t.after(async () => { await cancelReminder(reminder.id); });
    const send = t.mock.fn(async (_id: number, _body: unknown) => ({ message_id: 114 }));
    scheduleReminder({ api: { sendMessage: send, sendRichMessage: send } } as any, reminder);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(init.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(send.mock.calls[0].arguments[0], 11);
    assert.match(JSON.stringify(send.mock.calls[0].arguments[1]), /private note/);
    assert.equal(reminder.status, ReminderStatus.Sent);
});
