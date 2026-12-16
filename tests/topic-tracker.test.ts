import assert from 'node:assert/strict';
import { test, TestContext } from 'node:test';
import { Api } from 'telegram';
import { Bot } from 'grammy';
import bigInt from 'big-integer';
import type { BotContext } from '../types';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import * as telegram from '../services/telegram';
import * as features from '../services/backgroundFeatureService';
import * as analysis from '../agents/trackingAnalysisAgent';
import * as rich from '../utils/richMessage';
import { currentAccountAiOperation } from '../ai/accountPolicy';
import { listTopics, parseTopicLink, pollTopics, removeTopic, subscribeTopic } from '../services/topicTracker';
import { registerTopicCommands } from '../handlers/topicCommands';

const owner = 541001, now = 1800000000000;
const link = 'https://t.me/test_forum/17';
test('topic links reject unrelated URLs, general, invalid IDs and ambiguous paths', () => {
    for (const bad of ['https://t.me/a/1', 'https://t.me/forum/1', 'https://t.me/forum/2147483648',
        'https://t.me/c/32', 'https://t.me.evil.org/forum/17', 'https://t.me/forum/17?other=42', 'https://t.me/forum/17/42/80'])
        assert.equal(parseTopicLink(bad), undefined);
    assert.equal(parseTopicLink('https://t.me/c/123/17/42')?.id, 17);
    assert.equal(parseTopicLink('https://t.me/forum/42?thread=17')?.id, 17);
});

function fixture(t: TestContext) {
    const previous = config.allowedUserId;
    config.allowedUserId = owner;
    t.after(() => { config.allowedUserId = previous; });
    const rows = new Map<string, any>();
    const settings = { findOneBy: ({ key }: any) => rows.get(key), upsert: (row: any) => rows.set(row.key, row),
        findBy: () => [...rows.values()].filter(r => r.key.startsWith('background:')) };
    t.mock.method(AppDataSource, 'getRepository', () => settings as any);
    t.mock.method(AppDataSource, 'transaction', async (work: any) => work({ query: async () => {}, getRepository: () => settings }));
    let enabled = false;
    t.mock.method(features, 'isBackgroundFeatureEnabled', async (feature: string) => feature === 'telegramTopics' && enabled);
    t.mock.method(features, 'getBackgroundFeaturePreference', async () => enabled);
    t.mock.method(features, 'setBackgroundFeatureEnabled', async (_key: string, value: boolean) => { enabled = value; });
    const peer = new Api.Channel({ id: bigInt(123), forum: true, megagroup: true, title: '<Форум>', accessHash: bigInt(87654321) } as any);
    const user = new Api.User({ id: bigInt(555), firstName: 'Участник', lastName: 'Тестовый' } as any);
    const message = (id: number, topic: number, extra = {}) => new Api.Message({ id, message: 'Запланировали встречу ' + id,
        peerId: new Api.PeerChannel({ channelId: peer.id }), date: now / 1000 - 5, fromId: new Api.PeerUser({ userId: user.id }),
        replyTo: new Api.MessageReplyHeader({ forumTopic: true, replyToTopId: topic, replyToMsgId: 17 }), ...extra } as any);
    const requests: Api.messages.GetReplies[] = [];
    const client = {
        getEntity: async (target: unknown) => {
            if (target instanceof Api.PeerChannel) throw Error('cold session');
            return peer;
        },
        getDialogs: async () => [{ entity: peer }],
        invoke: async (req: any) => {
            if (req instanceof Api.channels.GetForumTopicsByID) return { topics: [new Api.ForumTopic({
                id: req.topics[0], title: 'Встречи', topMessage: 100 } as any)] };
            if (!(req instanceof Api.messages.GetReplies)) throw Error('unexpected RPC');
            requests.push(req);
            return { users: [user], messages: [message(107, 17, { date: now / 1000 + 1 }), message(106, 18), message(105, 17, {peerId: new Api.PeerChannel({channelId: bigInt(456)})}),
                message(104, 17, {date: now / 1000 - 120}), message(103, 17), message(100, 17)] };
        },
    };
    const init = t.mock.method(telegram, 'initTelegramClient', async () => client as any);
    const calls: any[] = [];
    let revoke = false;
    t.mock.method(analysis, 'analyzeTrackedMessages', async (_title: string, _group: string, messages: any[]) => {
        calls.push({ messages, background: currentAccountAiOperation()?.background });
        if (revoke) await removeTopic(owner, (await listTopics(owner))[0].token);
        return { isImportant: true, notificationText: 'Встреча на неделе', reason: 'Проверить время' };
    });
    const sent = t.mock.method(rich, 'sendStructured', async () => {});
    const bot = new Bot<BotContext>('1234567890:abcdefghijklmnopqrstuvwxyzABCDE', { botInfo: { id: 1234567890, is_bot: true, first_name: 'Synthetic', username: 'test_bot' } as any });
    bot.api.config.use(async () => ({ ok: true, result: true } as any));
    registerTopicCommands(bot);
    const command = async (id: number, arg: string) => bot.handleUpdate({ update_id: id, message: {
        message_id: id, date: 1, chat: { id, type: 'private', first_name: 'Test' }, from: { id, is_bot: false, first_name: 'Test' },
        text: '/topics ' + arg, entities: [{ type: 'bot_command', offset: 0, length: 7 }],
    } });
    return { bot, command, init, requests, calls, sent, rows, peer, enable() { enabled = true; }, revoke() { revoke = true; } };
}

test('private owner adds the exact topic and explicitly enables summaries, then disables them', async t => {
    const { bot, command, sent, init, requests, calls, rows } = fixture(t);
    await command(owner + 1, link);
    assert.equal(init.mock.callCount(), 0);
    await command(owner, link);
    assert.equal((await listTopics(owner)).length, 1);
    assert.doesNotMatch(JSON.stringify(sent.mock.calls[0].arguments[2]), /87654321/);
    await pollTopics(bot, now);
    assert.equal(requests.length, 0);
    await command(owner, 'on');
    rows.set('background:telegramReading', { key: 'background:telegramReading', value: 'true', updatedAt: new Date(now - 60_000) });
    await pollTopics(bot, now);
    assert.equal(requests[0].limit, 20);
    assert.equal(requests[0].msgId, 17);
    assert.equal(requests[0].minId, 100);
    assert.equal(calls[0].background, true);
    assert.deepEqual(calls[0].messages.map((m: any) => m.text), ['Запланировали встречу 103']);
    assert.equal(calls[0].messages[0].senderName, 'Участник Тестовый');
    assert.equal(calls[0].messages[0].senderId, '555');
    assert.equal(calls[0].messages[0].messageId, 103);
    assert.equal(calls[0].messages[0].replyToMessageId, 17);
    assert.equal(sent.mock.calls[2].arguments[1], owner);
    assert.match(JSON.stringify(sent.mock.calls[2].arguments[2]), /Встреча на неделе/);
    await pollTopics(bot, now + 60_000);
    assert.equal(requests.length, 1);
    await pollTopics(bot, now + 900_000);
    assert.equal(requests[1].minId, 104);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].messages[0].text, 'Запланировали встречу 107');
    await command(owner, 'off');
    await pollTopics(bot, now + 1800_000);
    assert.equal(requests.length, 2);
});

test('same canonical ID, limits and forum verification', async t => {
    const { peer } = fixture(t);
    peer.forum = false;
    assert.equal(await subscribeTopic(owner, link), 'invalid');
    peer.forum = true;
    assert.equal(await subscribeTopic(owner, link), 'added');
    assert.equal(await subscribeTopic(owner, 'https://t.me/c/123/17/42'), 'duplicate');
    for (let id = 18; id < 22; id++) assert.equal(await subscribeTopic(owner, 'https://t.me/forum/' + id), 'added');
    assert.equal(await subscribeTopic(owner, 'https://t.me/forum/22'), 'full');
    await assert.rejects(listTopics(owner + 1));
});

test('removing a topic mid-analysis suppresses late delivery', async t => {
    const { bot, enable, revoke, sent, calls } = fixture(t);
    await subscribeTopic(owner, link);
    enable();
    revoke();
    await pollTopics(bot, now);
    assert.equal(calls.length, 1);
    assert.equal(sent.mock.callCount(), 0);
    assert.deepEqual(await listTopics(owner), []);
});

test('durable pauses override a cached permission and a quick off/on excludes old messages', async t => {
    const { bot, enable, rows, requests, calls, sent } = fixture(t);
    await subscribeTopic(owner, link);
    enable();
    const key = 'background:telegramReading';
    rows.set(key, { key, value: 'false', updatedAt: new Date(now - 60000) });
    await pollTopics(bot, now);
    assert.equal(requests.length, 0);
    rows.set(key, { key, value: 'true', updatedAt: new Date(now) });
    await pollTopics(bot, now);
    assert.equal(requests.length, 1);
    assert.equal(calls.length, 0);
    assert.equal(sent.mock.callCount(), 0);
});

test('delivery timeout does not replay the same page after restart', async t => {
    const { bot, enable, calls, requests } = fixture(t);
    await subscribeTopic(owner, link);
    enable();
    t.mock.method(rich, 'sendStructured', async () => { throw Error('timeout'); });
    await pollTopics(bot, now + 2000);
    await pollTopics(bot, now + 902000);
    assert.equal(requests[1].minId, 107);
    assert.equal(calls.length, 1);
});

test('ambiguous delivery consumes the only notification slot even with two pending topics', async t => {
    const { bot, enable, requests } = fixture(t);
    await subscribeTopic(owner, link);
    await subscribeTopic(owner, link.replace('/17', '/18'));
    enable();
    const send = t.mock.method(rich, 'sendStructured', async () => { throw Error('timeout'); });
    await pollTopics(bot, now);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(requests.length, 1);
});
