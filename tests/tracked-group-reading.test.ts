import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'telegram';
import { Bot } from 'grammy';
import { config } from '../config';
import * as settings from '../services/groupSummarySettings';
import * as tracked from '../agents/trackingAnalysisAgent';
import * as features from '../services/backgroundFeatureService';
import * as telegram from '../services/telegram';
import * as completion from '../ai/chatCompletion';
import * as vectors from '../services/VectorServiceFactory';
import * as rich from '../utils/richMessage';
import { currentAccountAiOperation } from '../ai/accountPolicy';
import { ChatGroupRepository } from '../services/ChatGroupRepository';
import { notifyChatGroupTrackerChange, pollTrackedGroups } from '../services/chatGroupTracker';
import { registerChatGroupCommands } from '../handlers/chatGroupCommands';
import type { BotContext } from '../types';

test('tracked-group summaries use only owner-selected small groups, with bounded input and a fresh consent check', async t => {
    const owner = 511900;
    const original = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = original; });
    const dialog = (id: number, title: string, count?: number, extra = {}) => ({
        id, title, isGroup: true, entity: { participantsCount: count }, message: { id: 100 }, ...extra,
    });
    const dialogs = [
        dialog(-1, 'Поход', 999, { isChannel: true }), dialog(-2, 'Массовый', 1000),
        dialog(-3, 'Канал', 10, { isGroup: false, isChannel: true }), dialog(-4, 'Неизвестный'),
        dialog(-5, 'Дубль', 2), dialog(-6, 'Дубль', 3), dialog(-7, 'Походы', 4),
        dialog(-8, 'Форум', 5, { entity: { forum: true, participantsCount: 5 } }),
        dialog(201, 'Личка', 2, { isUser: true, isGroup: false }),
        dialog(-9, 'Друзья', undefined, { isChannel: true, inputEntity: new Api.InputPeerChannel({} as any) }),
    ];
    let enabled = false;
    t.mock.method(settings, 'getGroupSummarySettings', async () => ({ mode: 'selected', ids: [] }));
    const group = { id: 10, name: 'Планы', isTracking: true, ownerChatId: owner,
        chatNames: ['поход', 'Поход', 'Массовый', 'Канал', 'Неизвестный', 'Дубль', 'Форум', 'Личка', 'Друзья'] };
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (feature: string) => enabled && feature === 'chatGroupTracking');
    t.mock.method(ChatGroupRepository, 'findAll', async (id: number) => id === owner ? [group] as any : []);
    t.mock.method(vectors, 'getVectorService', () => undefined);
    const histories: number[] = [];
    const client = {
        getDialogs: async () => dialogs,
        invoke: async () => ({ fullChat: new Api.ChannelFull({ participantsCount: 5 } as any) }),
        getMessages: async (id: number, { limit, minId }: { limit: number; minId: number }) => {
            histories.push(id);
            if (limit !== 20 || minId < 100) throw Error('unbounded fetch');
            return Array.from({ length: 22 }, (_, i) => ({ id: minId + i + 1, date: 1800000000,
                sender: { firstName: 'Альфа', lastName: i === 4 ? 'Первая' : 'Вторая', bot: i === 3 },
                senderId: i === 4 ? 511900 : 511901, out: i === 4, fwdFrom: i === 5,
                replyTo: i === 4 ? new Api.MessageReplyHeader({ replyToMsgId: minId + 3 }) : undefined,
                message: 'Встречаемся у вокзала в семь. ' + 'а'.repeat(800) }));
        },
    };
    const init = t.mock.method(telegram, 'initTelegramClient', async () => client as any);
    const calls: any[] = [];
    let revoke = false;
    t.mock.method(completion, 'createChatCompletionForTask', async (_task: string, params: any) => {
        assert.match(params.messages[0].content, /кто явно взялся её выполнить/);
        assert.match(params.messages[0].content, /отказ и отмену.*поздние поправки/);
        calls.push({ input: JSON.parse(params.messages[1].content), operation: currentAccountAiOperation() });
        if (revoke) group.isTracking = false;
        return { choices: [{ message: { content: JSON.stringify({ isImportant: true,
            notificationText: 'Встреча в семь у вокзала.', reason: 'Проверь время выезда.' }) } }] } as any;
    });
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    const run = (minutes: number) => pollTrackedGroups({} as any, 1800000000000 + minutes * 60000);
    await run(0);
    assert.equal(init.mock.callCount(), 0);
    enabled = true;
    await run(5);
    assert.deepEqual(histories, []);
    dialogs.forEach(d => d.message.id = 122);
    await run(10);
    assert.deepEqual(histories, [-1]);
    assert.equal(calls[0].operation.background, true);
    assert.equal(calls[0].input.newMessages.length, 18);
    assert.equal(calls[0].input.newMessages[1].isOwn, true);
    assert.equal(calls[0].input.newMessages[0].senderName, 'Альфа Вторая');
    assert.equal(calls[0].input.newMessages[1].senderName, 'Альфа Первая');
    assert.notEqual(calls[0].input.newMessages[0].senderId, calls[0].input.newMessages[1].senderId);
    assert.equal(calls[0].input.newMessages[1].replyToMessageId, calls[0].input.newMessages[0].messageId);
    assert.equal(calls[0].input.newMessages[0].text.length, 700);
    assert.equal(sent.mock.calls[0].arguments[1], owner);
    assert.match(JSON.stringify(sent.mock.calls[0].arguments[2]), /у вокзала/);
    const scans = init.mock.callCount();
    await run(15);
    assert.equal(init.mock.callCount(), scans, 'no connection or catalogue scan during the delivery cooldown');
    assert.equal(calls.length, 1);
    await run(25);
    assert.deepEqual(histories, [-1, -9]);
    await run(45);
    assert.equal(calls.length, 2);
    dialogs[0].message.id = 144;
    revoke = true;
    await run(50);
    assert.equal(calls.length, 3);
    assert.equal(sent.mock.callCount(), 2);
    await run(55);
});

test('group menu enables summaries only for the owner and describes the size and source limits', async t => {
    const owner = 511902;
    const original = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = original; });
    const bot = new Bot<BotContext>('1234567890:abcdefghijklmnopqrstuvwxyzABCDE', { botInfo: { id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'test_bot' } as any });
    bot.api.config.use(async () => ({ ok: true, result: true } as any));
    registerChatGroupCommands(bot);
    t.mock.method(ChatGroupRepository, 'findAll', async () => [{ id: 99, name: 'Поездки', isTracking: false, chatNames: ['Друзья'] }] as any);
    const toggle = t.mock.method(ChatGroupRepository, 'setTracking', async () => true);
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    t.mock.method(rich, 'editStructuredCtx', async () => {});
    for (const id of [owner + 1, owner]) {
        await bot.handleUpdate({ update_id: id, callback_query: { id: String(id), chat_instance: 'test',
            from: { id, is_bot: false, first_name: 'Synthetic' }, data: 'cg:track:99',
            message: { message_id: 100, date: 0, chat: { id, type: 'private', first_name: 'Synthetic' }, text: 'settings' } } });
    }
    assert.equal(toggle.mock.callCount(), 1);
    assert.deepEqual(toggle.mock.calls[0].arguments, [99, owner, true]);
    assert.match(JSON.stringify(sent.mock.calls[0].arguments[2]), /999/);
});

test('all small groups rotate past failures, off cancels in-flight summaries and resets the baseline', async t => {
    const owner = 511903, previous = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = previous; });
    const selection: { mode: 'off' | 'selected' | 'all'; ids: number[] } = { mode: 'off', ids: [] };
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => true);
    t.mock.method(settings, 'getGroupSummarySettings', async (id: number) => {
        assert.equal(id, owner);
        return selection;
    });
    const groups = t.mock.method(ChatGroupRepository, 'findAll', async () => []);
    const dialogs = [-11, -12, -13, -14, -15].map(id => ({
        id, title: 'Друзья', isGroup: true, entity: { participantsCount: id === -15 ? 1000 : 7 }, message: { id: 5 },
    }));
    const history: number[] = [];
    const init = t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => dialogs,
        getMessages: async (id: number) => {
            history.push(id);
            if (id !== -14) throw Error('temporary error');
            return [{ id: 6, message: 'Встречаемся в парке', date: 1800000000 }];
        },
    }) as any);
    const analysis = t.mock.method(tracked, 'analyzeTrackedMessages', async () => {
        selection.mode = 'off';
        return { isImportant: true, reason: 'Планы', notificationText: 'Встреча в парке' };
    });
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    const run = (minutes: number) => pollTrackedGroups({} as any, 1800000000000 + minutes * 60000);
    await run(0);
    assert.equal(init.mock.callCount(), 0);
    selection.mode = 'all';
    await run(15);
    dialogs.forEach(d => d.message.id++);
    await run(30);
    assert.deepEqual(history, [-11, -12, -13]);
    await run(45);
    assert.deepEqual(history, [-11, -12, -13, -14]);
    assert.equal(analysis.mock.callCount(), 1);
    assert.equal(sent.mock.callCount(), 0);
    await run(60);
    assert.equal(init.mock.callCount(), 3);
    selection.mode = 'all';
    dialogs.forEach(d => d.message.id++);
    await run(75);
    assert.equal(history.length, 4);
    assert.equal(groups.mock.callCount(), 0);
});

test('selected mode combines stable peer IDs with tracked lists and rechecks IDs before delivery', async t => {
    const owner = 511904, previous = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = previous; });
    const ids = [-21, -22, -24];
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => true);
    t.mock.method(settings, 'getGroupSummarySettings', async () => ({ mode: 'selected', ids }));
    t.mock.method(ChatGroupRepository, 'findAll', async () => [
        { id: 88, isTracking: true, name: 'Планы', chatNames: ['Встречи', 'Поход'] },
    ] as any);
    const dialogs = ['Встречи', 'Друзья', 'Друзья', 'Лента', 'Поход'].map((title, i) => ({
        id: -21 - i, title, isGroup: true, entity: { participantsCount: 6, broadcast: title === 'Лента' }, message: { id: 5 },
    }));
    const history: number[] = [];
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => dialogs,
        getMessages: async (id: number) => {
            history.push(id);
            return [{ id: 6, message: 'Выезд на час раньше', date: 1800000000 }];
        },
    }) as any);
    t.mock.method(tracked, 'analyzeTrackedMessages', async (title: string) => {
        if (title === 'Друзья') ids.splice(ids.indexOf(-22), 1);
        return { isImportant: title !== 'Встречи', reason: 'Планы', notificationText: 'Выезд перенесли' };
    });
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    await pollTrackedGroups({} as any, 1800000000000);
    dialogs.forEach(d => d.message.id++);
    await pollTrackedGroups({} as any, 1800000900000);
    assert.deepEqual(history, [-21, -22, -25]);
    assert.equal(sent.mock.callCount(), 1);
    assert.match(JSON.stringify(sent.mock.calls[0].arguments[2]), /Поход/);
});

test('quick off/on invalidates in-flight delivery and does not replay intervening messages', async t => {
    const owner = 511905, previous = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = previous; });
    t.mock.method(features, 'isBackgroundFeatureEnabled', async () => true);
    t.mock.method(settings, 'getGroupSummarySettings', async () => ({ mode: 'all', ids: [] }));
    const dialog = { id: -51, title: 'Идеи', isGroup: true, entity: { participantsCount: 6 }, message: { id: 5 } };
    const seen: number[] = [];
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => [dialog],
        getMessages: async (_id: number, args: { minId: number }) => {
            seen.push(args.minId);
            return [{ id: dialog.message.id, message: 'Выезд на час раньше', date: 1800000000 }];
        },
    }) as any);
    t.mock.method(tracked, 'analyzeTrackedMessages', async () => {
        if (seen.length === 1) {
            notifyChatGroupTrackerChange();
            notifyChatGroupTrackerChange();
        }
        return { isImportant: true, reason: 'Планы', notificationText: 'Выезд перенесли' };
    });
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    const run = (minutes: number) => pollTrackedGroups({} as any, 1800000000000 + minutes * 60000);
    await run(0);
    dialog.message.id = 6;
    await run(15);
    assert.equal(sent.mock.callCount(), 0);
    dialog.message.id = 10;
    await run(45);
    assert.deepEqual(seen, [5]);
    dialog.message.id = 11;
    await run(60);
    assert.deepEqual(seen, [5, 10]);
    assert.equal(sent.mock.callCount(), 1);
});
