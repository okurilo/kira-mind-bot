import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api } from 'telegram';
import { RPCMessageToError } from 'telegram/errors';
import bigInt from 'big-integer';
import * as completion from '../ai/chatCompletion';
import { ApiError } from '../api/contracts';
import { openaiProviderAdapter } from '../ai/providers/openai';
import { runWithChannelPreset } from '../services/aiRuntimeConfigService';
import * as telegram from '../services/telegram';
import { conversationRange, estimateTelegramConversation, listTelegramConversations, readTelegramConversation,
    readTelegramPrivateOverview, rereadTelegramPrivateOverview, telegramPrivateOverviewSource } from '../services/telegramConversationHistory';
import { createKiraToolRegistry, runKiraRuntime } from '../orchestration/runtime/kernel';
import type { ToolContext } from '../orchestration/runtime/types';
import { config } from '../config';
import { telegramHistoryCoverage, telegramHistoryStatistics } from '../orchestration/runtime/telegramTools';
import { telegramTools } from '../orchestration/runtime/telegramTools';
import { ToolRegistry } from '../orchestration/runtime/registry';

const range = { since: '2026-11-13T00:00:00Z', until: '2026-11-14T00:00:00Z' };
const second = Date.parse(range.since) / 1000;
const dialog = (id: number, extra = {}) => ({ id, title: `Учебный чат ${id}`, isUser: true, entity: {}, message: { id: 50, date: second + 60 }, ...extra });
const message = (id: number, extra = {}) => ({ id, date: second + 60, message: `Учебное сообщение ${id}`, ...extra });
function context(): ToolContext {
    return { ctx: { from: { id: 101 }, chat: { id: 101, type: 'private' }, session: { messageHistory: [], reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 } } as any,
        message: 'Составь выжимку сегодняшних переписок', isForwarded: false, forwardFrom: '', messageHistory: [], classification: {
            intent: 'ПРОВЕРКА_СООБЩЕНИЙ', confidenceLevel: 'ВЫСОКИЙ', details: { messagesCheckType: 'ANALYZE_CONVERSATION', memoryNeed: 'none' } },
        runId: 'synthetic', signal: new AbortController().signal, memoryContext: '', observations: [] };
}

test('calendar defaults use account timezone across midnight and DST, explicit periods require offsets', () => {
    assert.deepEqual(conversationRange({}, new Date('2026-11-13T23:30:00Z'), 'Europe/Moscow'), { since: '2026-11-13T21:00:00.000Z', until: '2026-11-13T23:30:00.000Z' });
    assert.equal(conversationRange({}, new Date('2026-10-25T10:00:00Z'), 'Europe/Amsterdam').since, '2026-10-24T22:00:00.000Z');
    assert.equal(conversationRange({}, new Date('2026-03-29T10:00:00Z'), 'Europe/Amsterdam').since, '2026-03-28T23:00:00.000Z');
    for (const args of [{ since: range.since }, { since: '2026-11-13', until: range.until }, { since: range.until, until: range.since }, { since: 'bad', until: range.until }])
        assert.throws(() => conversationRange(args));
});

test('dialog discovery pages past bots/channels and older pinned chats without dropping the cursor', async t => {
    let calls = 0;
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getInputEntity: async (id: string) => ({ syntheticPeer: id }), getDialogs: async (args: any) => {
        assert.equal(args.ignorePinned, false);
        if (++calls === 1) return [dialog(201, { entity: { bot: true } }), dialog(-100301, { isUser: false, isChannel: true }), dialog(202)];
        assert.equal(args.limit, 5);
        return [dialog(201, { entity: { bot: true } }), dialog(-100301, { isUser: false, isChannel: true }), dialog(202, { message: { id: 51, date: second + 120, out: true } }), dialog(203, { message: { id: 1, date: second - 1 } })];
    } }) as any);
    const first = await listTelegramConversations({ ...range, limit: 2 });
    assert.deepEqual(first.items, []); assert.equal(first.complete, false); assert.ok(first.nextCursor);
    const next = await listTelegramConversations({ cursor: first.nextCursor, limit: 2 });
    assert.equal(next.items[0].chatId, '202'); assert.equal(next.complete, true); assert.equal(next.nextCursor, undefined);
    await assert.rejects(listTelegramConversations({ cursor: first.nextCursor, query: 'другое' }));
    await assert.rejects(listTelegramConversations({ cursor: first.nextCursor, since: '2026-11-12T00:00:00Z', until: range.until }));
});

test('history keeps equal-timestamp messages with offsetId, author/forward metadata and half-open range', async t => {
    let calls = 0;
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getMessages: async (id: string, args: any) => {
        assert.equal(id, '202');
        if (++calls === 1) {
            assert.equal(args.offsetDate, Date.parse(range.until) / 1000);
            return [
                message(10, { out: true, fromId: { userId: 101 }, peerId: new Api.PeerUser({ userId: bigInt(202) }),
                    replyTo: { replyToMsgId: 7, replyToPeerId: new Api.PeerUser({ userId: bigInt(203) }) } }),
                message(9, { fromId: { userId: 202 }, fwdFrom: { fromName: 'Учебный автор' }, replyTo: { replyToMsgId: 8 } }),
                message(8, { date: second }),
            ];
        }
        assert.equal(args.offsetId, 9); assert.equal(args.offsetDate, undefined);
        return [message(8, { date: second }), message(7, { date: second - 1 })];
    } }) as any);
    const first = await readTelegramConversation({ ...range, chatId: '202', limit: 2 });
    assert.equal(first.items[0].isOwn, true); assert.equal(first.items[1].senderId, '202'); assert.equal(first.items[1].isForwarded, true);
    assert.equal(first.items[0].replyToMessageId, undefined);
    assert.equal(first.items[1].replyToMessageId, 8);
    assert.equal(first.complete, false);
    const next = await readTelegramConversation({ chatId: '202', cursor: first.nextCursor, limit: 2 });
    assert.deepEqual(next.items.map(m => m.messageId), [8]); assert.equal(next.complete, true);
    await assert.rejects(readTelegramConversation({ chatId: '203', cursor: first.nextCursor }));
});

test('history bounds payloads with a resumable page and reports text/media gaps', async t => {
    const messages = Array.from({ length: 21 }, (_, i) => message(100 - i, { message: 'я'.repeat(5000), media: { className: 'MessageMediaPhoto' } }));
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getMessages: async () => messages }) as any);
    const result = await readTelegramConversation({ ...range, chatId: '202', limit: 20 });
    assert.ok(JSON.stringify(result).length < 8500); assert.ok(result.items.length < 20); assert.ok(result.nextCursor);
    assert.equal(result.items[0].textTruncated, true); assert.equal(result.items[0].mediaType, 'MessageMediaPhoto');
    const cursor = JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString());
    assert.equal(cursor.messageId, result.items.at(-1)!.messageId);
});

test('depth estimate is a Telegram counter only, using exact half-open time boundaries', async t => {
    const invoke = t.mock.fn(async (_request: any) => ({ count: 530, inexact: true }));
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getInputEntity: async (id: string) => {
        assert.equal(id, '202');
        return {};
    }, invoke }) as any);
    assert.equal(await estimateTelegramConversation('202', { since: '2026-11-13T00:00:00.001Z', until: '2026-11-14T00:00:00.001Z' }), 530);
    const request = invoke.mock.calls[0].arguments[0];
    assert.equal(request.limit, 0);
    assert.equal(request.minDate, second);
    assert.equal(request.maxDate, Date.parse(range.until) / 1000 + 1);
    await assert.rejects(estimateTelegramConversation('202', range, AbortSignal.abort()), /abort/iu);
});

test('full-depth reads keep the complete message and reject a non-advancing page', async t => {
    const content = 'я'.repeat(2000) + ' Длинное решение';
    const init = t.mock.method(telegram, 'initTelegramClient', async () => ({
        getMessages: async () => [message(12, { message: content }), message(11)],
    }) as any);
    const first = await readTelegramConversation({ ...range, chatId: '202', limit: 1 }, undefined, { fullText: true });
    assert.equal(first.items[0].text, content);
    assert.equal(first.items[0].textTruncated, undefined);
    assert.ok(first.nextCursor);
    init.mock.mockImplementation(async () => ({ getMessages: async () => [message(12)] }) as any);
    await assert.rejects(readTelegramConversation({ chatId: '202', cursor: first.nextCursor }, undefined, { fullText: true }), /ID/);
});

test('older pinned chats do not terminate discovery and active pinned conversations remain visible', async t => {
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [
        dialog(201, { pinned: true, message: { id: 1, date: second - 100 } }),
        dialog(202, { pinned: true }), dialog(203),
    ] }) as any);
    const result = await listTelegramConversations({ ...range, chatType: 'private' });
    assert.deepEqual(result.items.map(item => item.chatId), ['202', '203']);
    assert.equal(result.complete, true);
});

test('addressed history discovery accepts usernames with or without @ and explicit channel scope', async t => {
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [
        dialog(202, { entity: { username: 'synthetic_miron' } }),
        dialog(-100203, { isUser: false, isChannel: true, entity: { username: 'synthetic_news' } }),
    ] }) as any);
    for (const query of ['@synthetic_miron', 'synthetic_miron']) {
        const result = await listTelegramConversations({ ...range, query });
        assert.deepEqual(result.items.map(item => item.chatId), ['202']);
    }
    const channel = await listTelegramConversations({ ...range, chatType: 'channel', query: '@synthetic_news' });
    assert.deepEqual(channel.items.map(item => item.chatId), ['-100203']);
});

test('exact username drives runtime history fallback with the requested dates and rejects title impersonation', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    const target = dialog(202, { entity: { username: 'Synthetic_Miron' } });
    const others = [dialog(201, { title: '@synthetic_miron' }), dialog(203, { entity: { username: 'synthetic_miron_backup' } })];
    const getMessages = t.mock.fn(async (id: string, args: { offsetDate: number }) => {
        assert.equal(id, '202');
        assert.equal(args.offsetDate, Date.parse(range.until) / 1000);
        return [message(8)];
    });
    const init = t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => [...others, target], getInputEntity: async () => ({}), invoke: async () => ({ count: 1 }), getMessages,
    }) as any);
    const value = context();
    value.message = 'Перескажи переписку с @synthetic_miron за указанный период';
    value.classification.details.contactQuery = '@synthetic_miron';
    let round = 0;
    const result = await runKiraRuntime(value, { persist: async () => {}, decide: async () => ++round === 1
        ? { calls: [{ id: 'list', tool: 'telegram.listConversations', args: { ...range, query: '@synthetic_miron_backup' } }] } : { finish: true },
        respond: async (_input, evidence) => {
            assert.match(evidence, /Учебное сообщение 8/u);
            return { responseText: 'Сводка получена.' };
        } });
    assert.equal(result.operationStatus, 'ok');
    assert.equal(getMessages.mock.callCount(), 1);
    init.mock.mockImplementation(async () => ({ getDialogs: async () => others }) as any);
    const missing = await listTelegramConversations({ ...range, query: '@synthetic_miron' });
    assert.deepEqual(missing.items, []);
    assert.equal(missing.resolvedChatId, undefined);
});

test('a planner-supplied handle without a confirmed target remains a candidate', async t => {
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [
        dialog(201, { title: '@synthetic_miron' }), dialog(202, { entity: { username: 'synthetic_miron' } }),
    ] }) as any);
    const result = await listTelegramConversations({ ...range, query: '@synthetic_miron' });
    assert.deepEqual(result.items.map(item => item.chatId), ['202']);
    assert.equal(result.resolvedChatId, undefined);
});

test('catalogue cancellation interrupts client initialization and pending dialog reads', { timeout: 1_000 }, async t => {
    for (const stage of ['connect', 'dialogs']) {
        let began!: () => void;
        const started = new Promise<void>(resolve => { began = resolve; });
        let release!: () => void;
        const stalled = new Promise<void>(resolve => { release = resolve; });
        const getDialogs = t.mock.fn(async () => { began(); await stalled; return []; });
        const init = t.mock.method(telegram, 'initTelegramClient', async () => {
            if (stage === 'connect') { began(); await stalled; }
            return { getDialogs } as any;
        });
        const controller = new AbortController();
        const result = listTelegramConversations({ ...range, query: '@synthetic_miron' }, controller.signal);
        try {
            await started;
            controller.abort(new Error('Synthetic cancellation'));
            await assert.rejects(result, /Synthetic cancellation/u);
            assert.equal(getDialogs.mock.callCount(), stage === 'connect' ? 0 : 1);
        } finally {
            release();
            init.mock.restore();
        }
    }
});

test('history planning failure reports which Telegram pages actually arrived', async () => {
    for (const [tools, expected] of [
        [[], /Каталог Telegram не получен/u],
        [['telegram.listConversations'], /Каталог чатов Telegram получен/u],
        [['telegram.listConversations', 'telegram.getHistory'], /Получены страницы истории Telegram/u],
    ] as const) {
        const registry = new ToolRegistry(telegramTools().map(tool => ({ ...tool, execute: async () => ({
            status: 'ok' as const, summary: 'Страница', data: { ...range, items: [] },
        }) })), () => true);
        let round = 0;
        const result = await runKiraRuntime(context(), { registry, persist: async () => {}, decide: async () => {
            const tool = tools[round++];
            if (!tool) throw Error('Synthetic planning failure');
            return { calls: [{ id: 'read' + round, tool, args: tool === 'telegram.getHistory' ? { chatId: '202' } : {} }] };
        } });
        assert.equal(result.operationStatus, 'failed');
        assert.match(result.responseText, expected);
    }
});

test('a named dormant conversation stays discoverable and its history inherits the requested or default dates', async t => {
    const old = second - 45 * 86400;
    const chat = dialog(202, { title: 'Мирон Учебный', message: { id: 8, date: old } });
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => [dialog(201), chat],
        getMessages: async (id: string) => {
            assert.equal(id, '202');
            return [message(8, { date: old }), message(7, { date: old - 31 * 86400 })];
        },
    }) as any);
    const registry = new ToolRegistry(telegramTools(), () => true);
    for (const dates of [{}, range]) {
        const value = context();
        value.classification.details.contactQuery = chat.title;
        const result = await registry.execute('telegram.listConversations', dates, value);
        assert.equal(result.status, 'ok');
        const catalogue = result.data as { resolvedChatId: string; until: string };
        assert.equal(catalogue.resolvedChatId, '202');
        assert.equal(Date.parse(catalogue.until), 'since' in dates ? Date.parse(range.until) : (old + 1) * 1000);
        value.observations = [{ id: 'find', tool: 'telegram.listConversations', ...result }];
        const history = await registry.execute('telegram.getHistory', { chatId: catalogue.resolvedChatId }, value);
        assert.equal(history.status, 'ok');
        assert.deepEqual((history.data as { items: { messageId: number }[] }).items.map(item => item.messageId),
            'since' in dates ? [] : [8]);
    }
});

test('choosing between dormant namesakes inherits the selected conversation window', async t => {
    const title = 'Учебная группа';
    const old = second - 45 * 86400;
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => [dialog(201, { title }), dialog(202, { title, message: { id: 8, date: old } })],
        getMessages: async () => [message(8, { date: old })],
    }) as any);
    const value = context();
    value.classification.details.groupChatQuery = title;
    const registry = new ToolRegistry(telegramTools(), () => true);
    const found = await registry.execute('telegram.listConversations', {}, value);
    assert.equal((found.data as { ambiguousTitle: boolean }).ambiguousTitle, true);
    value.observations = JSON.parse(JSON.stringify([{ id: 'find', tool: 'telegram.listConversations', ...found }]));
    const history = await registry.execute('telegram.getHistory', { chatId: '202' }, { ...value, continuationAnswer: 'Второй' });
    assert.equal(history.status, 'ok');
    assert.deepEqual((history.data as { items: { messageId: number }[] }).items.map(item => item.messageId), [8]);
});

test('addressed catalogue honors its scan cap and does not invent a resolved chat', async t => {
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async ({ limit }: { limit: number }) => {
        assert.equal(limit, 1001);
        return Array.from({ length: limit }, (_, index) => dialog(5000 + index, {
            ...(index === 800 ? { title: 'Учебная встреча' } : {}),
        }));
    } }) as any);
    const result = await listTelegramConversations({ ...range, query: 'Учебная встреча' }, undefined, 'Учебная встреча');
    assert.deepEqual(result.items.map(item => item.chatId), ['5800']);
    assert.equal(result.resolvedChatId, undefined);
    assert.equal(result.complete, false);
    assert.equal(result.scanLimitReached, true);
    assert.equal(result.nextCursor, undefined);
});

test('exact normalized titles take precedence and equal titles require clarification before reading', async t => {
    const similar = dialog(-201, { isUser: false, isGroup: true, title: 'Учебная встреча — архив' });
    const match1 = dialog(-202, { isUser: false, isGroup: true, title: 'Учебная\u00a0встреча' });
    const match2 = dialog(-203, { isUser: false, isGroup: true, title: 'Учебная встреча' });
    const read = t.mock.fn(async () => []);
    const init = t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [similar, match1, match2], getMessages: read }) as any);
    const value = context();
    value.classification.details.groupChatQuery = 'Учебная встреча';
    const registry = new ToolRegistry(telegramTools(), () => true);
    const result = await registry.execute('telegram.listConversations', range, value);
    assert.equal(result.status, 'ok');
    const data = result.data as { items: Array<{ chatId: string }>; ambiguousTitle?: boolean; resolvedChatId?: string };
    assert.deepEqual(data.items.map(item => item.chatId), ['-202', '-203']);
    assert.equal(data.ambiguousTitle, true);
    assert.equal(data.resolvedChatId, undefined);
    value.observations = [{ id: 'find', tool: 'telegram.listConversations', status: 'ok', data, summary: '' }];
    assert.equal((await registry.execute('telegram.getHistory', { chatId: '-202' }, value)).status, 'failed');
    assert.equal(read.mock.callCount(), 0);
    assert.equal((await registry.execute('telegram.getHistory', { chatId: '-203' }, { ...value, continuationAnswer: 'Второй' })).status, 'ok');
    assert.equal(read.mock.callCount(), 1);
    init.mock.mockImplementation(async () => ({ getDialogs: async () => [similar, match1] }) as any);
    const unique = await registry.execute('telegram.listConversations', range, value);
    assert.deepEqual((unique.data as typeof data).items.map(item => item.chatId), ['-202']);
    assert.equal((unique.data as typeof data).resolvedChatId, '-202');
});

test('catalog scan limit is explicitly partial and an upper time boundary is exclusive', async t => {
    const init = t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async ({ limit }: any) => Array.from({ length: limit }, (_, i) => dialog(2000 + i)) }) as any);
    const cursor = Buffer.from(JSON.stringify({ ...range, kind: 'dialogs', peer: '201', messageId: 50, date: second, offset: 980, query: '', chatType: 'conversations' })).toString('base64url');
    const result = await listTelegramConversations({ cursor, limit: 20 });
    assert.equal(result.scanLimitReached, true); assert.equal(result.complete, false); assert.equal(result.nextCursor, undefined);
    init.mock.mockImplementation(async () => ({ getMessages: async () => [message(3, { date: Date.parse(range.until) / 1000 }), message(2, { date: second })] }) as any);
    const history = await readTelegramConversation({ ...range, chatId: '202' });
    assert.deepEqual(history.items.map(m => m.messageId), [2]); assert.equal(history.complete, true);
});

test('coverage follows consumed cursors and distinguishes unvisited chats and abbreviated text', () => {
    const catalog: any = { id: 'find', tool: 'telegram.listConversations', status: 'ok', summary: '', data: { items: [{ chatId: '202' }], nextCursor: 'catalog-next' } };
    assert.match(telegramHistoryCoverage([catalog])!, /не прочитано найденных чатов: 1/);
    const pages: any[] = [catalog, { ...catalog, id: 'next', data: { items: [], cursor: 'catalog-next' } },
        { id: 'history', tool: 'telegram.getHistory', status: 'ok', data: { chatId: '202', items: [], nextCursor: 'history-next' } }];
    assert.match(telegramHistoryCoverage(pages)!, /есть продолжение чтения \(источников: 1\)/);
    pages.push({ id: 'history-next', tool: 'telegram.getHistory', status: 'ok', data: { chatId: '202', cursor: 'history-next', items: [] } });
    assert.equal(telegramHistoryCoverage(pages), undefined);
    pages.at(-1).data.items.push({ textTruncated: true });
    assert.match(telegramHistoryCoverage(pages)!, /с сокращением/);
});

test('frequency counts deduplicate message IDs and keep chats, periods and message direction separate', () => {
    const page = (chatId: string, items: any[], period = range) => ({ id: 'read', tool: 'telegram.getHistory', status: 'ok' as const, summary: '', data: { ...period, chatId, chatTitle: 'Учебный чат', items } });
    const stats = telegramHistoryStatistics([
        page('202', [{ messageId: 1, isOwn: true }, { messageId: 2, isOwn: false }]),
        page('202', [{ messageId: 1, isOwn: true }, { messageId: 3, isOwn: true }]),
        page('203', [{ messageId: 1, isOwn: false }]),
        page('202', [{ messageId: 1, isOwn: true }], { since: '2026-11-12T00:00:00Z', until: range.since }),
    ]);
    assert.deepEqual(stats.map(({ chatId, incoming, outgoing, total }) => ({ chatId, incoming, outgoing, total })), [
        { chatId: '202', incoming: 1, outgoing: 2, total: 3 }, { chatId: '202', incoming: 0, outgoing: 1, total: 1 }, { chatId: '203', incoming: 1, outgoing: 0, total: 1 },
    ]);
});

test('rejected graph reasons stay in diagnostics and partial tool texts are replaced by one synthesis', async t => {
    const warning = t.mock.method(console, 'warn', () => {});
    let step = 0; let reads = 0; let answers = 0;
    const registry = new ToolRegistry(telegramTools().map(tool => ({ ...tool, execute: async (args: any) => {
        reads++; return { status: 'ok' as const, summary: 'Учебные данные', result: { responseText: 'Промежуточный частный ответ' },
            data: tool.name === 'telegram.listConversations' ? { ...range, items: [{ chatId: '202' }] } : { ...range, chatId: args.chatId, items: [] } };
    } })), () => true);
    const result = await runKiraRuntime(context(), { registry, persist: async () => {}, decide: async () => {
        if (++step === 1) return { calls: [{ id: 'bad', tool: 'telegram.listConversations', args: { query: 'synthetic-private-argument' }, dependsOn: ['missing'] }] };
        if (step === 2) { assert.equal(reads, 0); return { calls: [{ id: 'find', tool: 'telegram.listConversations', args: {} }] }; }
        if (step === 3) return { calls: [{ id: 'read', tool: 'telegram.getHistory', args: { chatId: '202' } }] };
        return { finish: true };
    }, respond: async (_input, evidence) => { answers++; assert.doesNotMatch(evidence, /Неизвестная зависимость/); return { responseText: 'Единый итог.' }; } });
    assert.equal(result.responseText, 'Единый итог.'); assert.equal(result.operationStatus, 'ok'); assert.equal(answers, 1);
    const log = warning.mock.calls.find(call => call.arguments[0] === '[KIRA runtime] plan rejected');
    assert.equal((log?.arguments[1] as any)?.code, 'unknown_dependency');
    assert.doesNotMatch(JSON.stringify(log?.arguments), /synthetic-private-argument/);
});

test('runtime cannot declare a history request complete without checking Telegram', async t => {
    const value = context();
    const result = await runKiraRuntime(value, { persist: async () => {}, decide: async () => ({ finish: true }), respond: async (_input, evidence) => {
        assert.match(evidence, /история Telegram не проверена/); return { responseText: 'Нет проверенных сообщений.' };
    } });
    assert.equal(result.operationStatus, 'failed'); assert.equal(result.responseText, 'Нет проверенных сообщений.');
});

test('a premature model finish is replanned before failing an available history task', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [], getMessages: async () => [] }) as any);
    let decisions = 0;
    const result = await runKiraRuntime(context(), { persist: async () => {}, decide: async ({ context: c }) => {
        if (++decisions === 1) return { finish: true };
        if (decisions === 2) {
            assert.ok(c.observations.some(o => o.tool === 'kernel.requireSource'));
            return { calls: [{ id: 'find', tool: 'telegram.listConversations', args: {} }] };
        }
        return { finish: true };
    }, respond: async (_input, evidence) => { assert.doesNotMatch(evidence, /kernel.requireSource/); return { responseText: 'За сегодня доступных переписок не найдено.' }; } });
    assert.equal(result.operationStatus, 'ok'); assert.equal(decisions, 3);
});

test('a serialized legacy analysis continuation keeps its already confirmed read result', async () => {
    const value = context();
    const previous: any = JSON.parse(JSON.stringify({ version: 1, runId: 'legacy-analysis', status: 'running', startedAt: Date.now(), updatedAt: Date.now(), receipts: [], agents: [], skills: ['telegram-reading'], toolNames: ['telegram.readMessages'],
        observations: [{ id: 'legacy-read', tool: 'telegram.readMessages', status: 'ok', summary: 'Подтверждённая сводка учебного чата за неделю.' }], completedCalls: { 'legacy-read': 'ok' } }));
    const result = await runKiraRuntime(value, { continuation: previous, persist: async () => {}, decide: async () => ({ finish: true }),
        respond: async (_input, evidence) => { assert.match(evidence, /Подтверждённая сводка/); return { responseText: 'Сводка готова.' }; } });
    assert.equal(result.operationStatus, 'ok');
});

test('invalid planner JSON preserves full and partial Telegram summaries but requires a successful history page', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    let count = 0;
    let cancelled: AbortController | undefined;
    t.mock.method(completion, 'createJsonChatCompletionForTask', async (task: string) => {
        assert.equal(task, 'runtimePlanning');
        if (++count === 1) return { calls: [{ id: 'list', tool: 'telegram.listConversations', args: range }] };
        if (count === 2) return { calls: [{ id: 'history', tool: 'telegram.getHistory', args: { chatId: '202', limit: 1 } }] };
        cancelled?.abort();
        return null;
    });
    let scenario = '';
    const read = t.mock.fn(async () => {
        if (scenario === 'failed') throw Error('Synthetic Telegram failure');
        if (scenario === 'empty') return [];
        return scenario === 'partial' ? [message(8), message(7)] : [message(8)];
    });
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [dialog(202)], getMessages: read }) as any);
    for (scenario of ['full', 'partial', 'empty', 'failed', 'abort', 'compound']) {
        count = 0;
        cancelled = scenario === 'abort' ? new AbortController() : undefined;
        const value = context();
        if (scenario === 'compound') value.message += ' и создай напоминание';
        let synthesized = false;
        const result = await runKiraRuntime(value, { persist: async () => {}, signal: cancelled?.signal, respond: async (_input, evidence) => {
            synthesized = true;
            if (scenario !== 'empty') assert.match(evidence, /Учебное сообщение 8/u);
            return { responseText: scenario === 'empty' ? 'За период сообщений нет.' : 'Сводка по полученной истории.' };
        } });
        const canSummarize = !['failed', 'abort'].includes(scenario);
        assert.equal(synthesized, canSummarize, scenario);
        assert.equal(result.operationStatus, canSummarize && scenario !== 'compound' ? 'ok' : 'failed', scenario);
        assert.equal(/Обзор частичный/u.test(result.responseText), scenario === 'partial', scenario);
        if (scenario === 'compound') assert.match(result.responseText, /остались невыполненными/u);
        if (scenario === 'full') assert.equal(result.responseText, 'Сводка по полученной истории.');
    }
    assert.equal(read.mock.callCount(), 6);
});

test('only malformed JSON through the whole planning route can recover a summary from history', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    const read = t.mock.fn(async () => [message(8)]);
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [dialog(202)], getMessages: read }) as any);
    let attempt = 0;
    let failure: Error | undefined;
    t.mock.method(openaiProviderAdapter, 'createChatCompletion', async () => {
        const response = (content: string, finish_reason = 'stop') => ({ choices: [{ finish_reason, message: { content } }] }) as any;
        if (++attempt === 1) return response(JSON.stringify({ calls: [{ id: 'list', tool: 'telegram.listConversations', args: range }] }));
        if (attempt === 2) return response(JSON.stringify({ calls: [{ id: 'read', tool: 'telegram.getHistory', args: { chatId: '202' } }] }));
        if (attempt === 4 && failure) throw failure;
        return response('{"calls":[', 'length');
    });
    for (const [fallbackError, expected] of [
        [undefined, /Сводка получена/u],
        [Object.assign(Error('Synthetic refusal'), { status: 400, code: 'content_policy_violation' }), /запрос.*безопасност|не могу/iu],
        [new ApiError(429, 'dialogue_quota_exhausted', 'Synthetic quota'), /Дневной лимит общения/u],
    ] as const) {
        attempt = 0;
        failure = fallbackError;
        const respond = t.mock.fn(async (_input, evidence: string) => {
            assert.match(evidence, /Учебное сообщение 8/u);
            return { responseText: 'Сводка получена.' };
        });
        const result = await runWithChannelPreset('gpt-lean', () => runKiraRuntime(context(), { persist: async () => {}, respond }));
        assert.equal(attempt, 4);
        assert.equal(respond.mock.callCount(), failure ? 0 : 1);
        assert.equal(result.operationStatus, failure ? 'failed' : 'ok');
        assert.match(result.responseText, expected);
    }
    assert.equal(read.mock.callCount(), 3);
});

test('runtime labels a catalogue-only result partial even if the model finishes early', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [dialog(202)] }) as any);
    let step = 0;
    const result = await runKiraRuntime(context(), { persist: async () => {}, decide: async () => ++step === 1 ? { calls: [{ id: 'list', tool: 'telegram.listConversations', args: range }] } : { finish: true },
        respond: async (_input, evidence) => { assert.match(evidence, /Обзор частичный/); return { responseText: 'Найден учебный чат.' }; } });
    assert.match(result.responseText, /Обзор частичный.*не прочитано найденных чатов: 1/);
    assert.equal(result.operationStatus, 'failed');
});

test('large multi-chat reads retain an explicit answer-context coverage warning', async () => {
    const chats = Array.from({ length: 6 }, (_, i) => ({ chatId: String(200 + i), title: `Учебный чат ${i}` }));
    const registry = new ToolRegistry(telegramTools().map(tool => ({ ...tool, execute: async (args: any) => ({ status: 'ok' as const, summary: 'Учебные данные.',
        data: tool.name === 'telegram.listConversations' ? { items: chats, complete: true } : { chatId: args.chatId, items: [{ text: 'а'.repeat(7000) }], complete: true } }) })), () => true);
    let step = 0;
    const result = await runKiraRuntime(context(), { registry, persist: async () => {}, decide: async () => ++step === 1
        ? { calls: [{ id: 'find', tool: 'telegram.listConversations', args: {} }] }
        : step === 2 ? { calls: chats.map((chat, i) => ({ id: `read${i}`, tool: 'telegram.getHistory', args: { chatId: chat.chatId } })) } : { finish: true },
        respond: async (_input, evidence) => { assert.ok(evidence.length <= 40_000); assert.match(evidence, /не поместилась/); return { responseText: 'Учебная выжимка.' }; } });
    assert.match(result.responseText, /Обзор частичный.*не поместилась/);
});

test('unavailable, empty, cancelled and denied history remain distinct; tools are private owner reads', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    const registry = createKiraToolRegistry(), value = context();
    for (const name of ['telegram.listConversations', 'telegram.getHistory']) {
        const def = registry.get(name)!; assert.equal(def.effect, 'read'); assert.equal(def.privateOnly, true);
        const other = context(); other.ctx.from!.id = 102;
        assert.equal((await registry.execute(name, {}, other)).status, 'failed');
        const group = context(); (group.ctx.chat as any).type = 'group';
        assert.equal((await registry.execute(name, {}, group)).status, 'failed');
    }
    assert.equal((await registry.execute('telegram.getHistory', { chatId: '202' }, value)).status, 'failed');
    const init = t.mock.method(telegram, 'initTelegramClient', async () => undefined);
    assert.equal((await registry.execute('telegram.listConversations', {}, value)).status, 'failed');
    init.mock.mockImplementation(async () => ({ getDialogs: async () => [] }) as any);
    const empty = await registry.execute('telegram.listConversations', {}, { ...value, readOnly: true });
    assert.equal(empty.status, 'ok'); assert.equal((empty.data as any).complete, true);
    const abort = new AbortController(); abort.abort();
    await assert.rejects(listTelegramConversations({}, abort.signal));
    init.mock.mockImplementation(async () => ({ getMessages: async () => { throw Error('Synthetic provider details'); } }) as any);
    value.observations = [{ id: 'list', tool: 'telegram.listConversations', status: 'ok', summary: '', data: { items: [{ chatId: '202' }] } }];
    const failure = await registry.execute('telegram.getHistory', { chatId: '202' }, value);
    assert.equal(failure.status, 'failed'); assert.doesNotMatch(failure.summary, /Synthetic provider/);
});

test('actual runtime preserves catalog and history through planning, session JSON and final synthesis', async t => {
    const old = config.allowedUserId; config.allowedUserId = 101; t.after(() => { config.allowedUserId = old; });
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [dialog(202)], getMessages: async () => [message(9, { out: true }), message(8)] }) as any);
    const value = context(); let step = 0;
    const result = await runKiraRuntime(value, {
        persist: async c => { JSON.parse(JSON.stringify(c.ctx.session.agentRuntime)); },
        decide: async ({ context: c }) => {
            if (++step === 1) return { calls: [{ id: 'find', tool: 'telegram.listConversations', args: range }] };
            if (step === 2) {
                const data = c.observations.find(o => o.id === 'find')!.data as any;
                assert.equal(data.items[0].chatId, '202');
                return { calls: [{ id: 'read', tool: 'telegram.getHistory', args: { ...range, chatId: data.items[0].chatId } }] };
            }
            return { finish: true };
        },
        respond: async (_input, evidence) => {
            assert.match(evidence, /Учебный чат 202/); assert.match(evidence, /Учебное сообщение 9/); assert.match(evidence, /"isOwn":true/);
            return { responseText: 'Учебная сводка: владелец обсудил отчёт с собеседником.' };
        },
    });
    assert.equal(result.operationStatus, 'ok'); assert.match(result.responseText, /Учебная сводка/);
    assert.deepEqual(value.ctx.session.agentRuntime?.toolNames, ['telegram.listConversations', 'telegram.getHistory']);
});

test('private overview completes seven dialogs without rereading messages before the period', async t => {
    const ids = Array.from({ length: 7 }, (_, index) => 201 + index);
    const requested: string[] = [];
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        async *iterDialogs() {
            for (const id of ids) yield dialog(id, { entity: new Api.User({ id: bigInt(id) }) });
        },
        async getMessages(chatId: string, args: { offsetId?: number; limit: number }) {
            requested.push(chatId);
            return [message(2, { date: second }), message(1, { date: second - 1 })]
                .filter(item => !args.offsetId || item.id < args.offsetId).slice(0, args.limit);
        },
    }) as any);
    const registry = new ToolRegistry(telegramTools(), () => true);
    const result = await registry.execute('telegram.overviewPrivate', range, context());
    assert.equal(result.status, 'ok');
    assert.deepEqual(requested, ids.map(String));
    const data = result.data as Awaited<ReturnType<typeof readTelegramPrivateOverview>>;
    assert.equal(data.completed, ids.length);
    assert.equal(data.complete, true);
    assert.deepEqual(data.pages.flatMap(page => page.items.map(item => item.messageId)), ids.map(() => 2));
    assert.equal(telegramHistoryCoverage([{ ...result, id: 'overview', tool: 'telegram.overviewPrivate' }]), undefined);
});

test('private overview retains neighboring messages in a dozen dialogs even when their full text cannot fit', async t => {
    const ids = Array.from({ length: 12 }, (_, index) => 201 + index);
    const calls: string[] = [];
    const init = t.mock.method(telegram, 'initTelegramClient', async (_options?: unknown) => ({
        async *iterDialogs() {
            for (const id of ids) yield dialog(id, { entity: new Api.User({ id: bigInt(id) }),
                inputEntity: new Api.InputPeerUser({ userId: bigInt(id), accessHash: bigInt.one }) });
        },
        async getMessages(peer: Api.InputPeerUser, args: { offsetId?: number; limit: number }) {
            assert.ok(peer instanceof Api.InputPeerUser);
            assert.equal(args.limit, 6);
            assert.equal(args.offsetId, undefined);
            calls.push(String(peer.userId));
            const id = peer.userId.toJSNumber();
            return Array.from({ length: 5 }, (_, i) => message(id * 10 - i, {
                message: ('Учебные детали \n"').repeat(50), out: i === 0, fromId: new Api.PeerUser({ userId: peer.userId }),
                ...(i === 1 ? { fwdFrom: { fromName: 'Учебный автор' } } : {}),
            }));
        },
    }) as any);
    const result = await readTelegramPrivateOverview(range, new AbortController().signal);
    assert.deepEqual(init.mock.calls.map(call => call.arguments), [[{ preloadContacts: false }]]);
    assert.deepEqual(calls, ids.map(String));
    assert.equal(result.started, ids.length);
    assert.equal(result.catalogueComplete, true);
    assert.equal(result.reason, 'text_limit');
    assert.equal(result.complete, false);
    assert.equal(result.truncated, true);
    assert.match(telegramHistoryCoverage([{ id: 'overview', tool: 'telegram.overviewPrivate', status: 'ok', summary: '', data: result }]) ?? '',
        /достигнут предел объёма текста/u);
    for (const [index, page] of result.pages.entries()) {
        assert.equal(page.chatTitle, `Учебный чат ${ids[index]}`);
        assert.deepEqual(page.items.map(item => item.messageId), [ids[index] * 10, ids[index] * 10 - 1]);
        assert.deepEqual(page.items.map(item => item.isOwn), [true, false]);
        assert.equal(page.items[1].forwardSource, 'Учебный автор');
        assert.ok(page.items.every(item => item.text.startsWith('Учебные детали')));
        assert.equal(page.complete, false);
    }
    assert.ok(JSON.stringify(result.pages).length <= 9_000);
});

test('private overview distinguishes exhausting history requests from running out of text space', async t => {
    const ids = Array.from({ length: 13 }, (_, index) => 201 + index);
    const read = t.mock.fn(async (id: string) => [message(Number(id) * 10)]);
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        async *iterDialogs() {
            for (const id of ids) yield dialog(id, { entity: new Api.User({ id: bigInt(id) }) });
        },
        getMessages: read,
    }) as any);
    const result = await readTelegramPrivateOverview(range, new AbortController().signal);
    assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), ids.slice(0, 12).map(String));
    assert.equal(result.found, 13);
    assert.equal(result.completed, 12);
    assert.equal(result.truncated, false);
    assert.equal(result.reason, 'history_limit');
});

test('private overview has six useful first pages when the next catalogue fetch spends the remaining deadline', async t => {
    const ids = Array.from({ length: 6 }, (_, index) => 201 + index);
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const read = t.mock.fn(async (id: string, { limit }: { limit: number }) => [
        message(Number(id) * 10, { out: true }), message(Number(id) * 10 - 1), message(Number(id) * 10 - 2, { out: true }),
        message(Number(id) * 10 - 3, { date: second - 1 }),
    ].slice(0, limit));
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        async *iterDialogs() {
            for (const id of ids) yield dialog(id, { entity: new Api.User({ id: bigInt(id) }) });
            deadline.abort();
            await new Promise(() => {});
        },
        getMessages: read,
    }) as any);
    const result = await readTelegramPrivateOverview(range, new AbortController().signal);
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[35_000]]);
    assert.equal(result.reason, 'timeout');
    assert.equal(result.phase, 'catalogue');
    assert.equal(result.catalogueComplete, false);
    assert.equal(result.started, 6);
    assert.equal(result.completed, 6);
    assert.deepEqual(result.pages.map(page => page.items.map(item => item.isOwn)), ids.map(() => [true, false, true]));
    assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), ids.map(String));
});

test('private overview revisits the first incomplete conversations in order once the first pages are read', async t => {
    const ids = [201, 202];
    const read = t.mock.fn(async (id: string, args: { offsetId?: number; limit: number }) =>
        Array.from({ length: 7 }, (_, index) => message(Number(id) * 10 - index))
            .filter(item => !args.offsetId || item.id < args.offsetId).slice(0, args.limit));
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        async *iterDialogs() {
            for (const id of ids) yield dialog(id, { entity: new Api.User({ id: bigInt(id) }) });
        },
        getMessages: read,
    }) as any);
    const result = await readTelegramPrivateOverview(range, new AbortController().signal);
    assert.deepEqual(read.mock.calls.map(({ arguments: [id, args] }) => [id, args.offsetId]), [
        ['201', undefined], ['202', undefined], ['201', 2006], ['202', 2016],
    ]);
    assert.equal(result.completed, 2);
    assert.equal(result.complete, true);
    assert.deepEqual(result.pages.map(page => page.items.length), [7, 7]);
});

test('private overview rereads the exact saved pairs with one Telegram query and validates every returned source', async t => {
    const rows = [
        { ...message(8, { out: true, message: 'Сокращённый учебный текст' }), peerId: new Api.PeerUser({ userId: bigInt(201) }),
            chat: new Api.User({ id: bigInt(201), firstName: 'Учебный собеседник' }) },
        { ...message(7, { fwdFrom: { fromName: 'Учебный источник' } }), peerId: new Api.PeerUser({ userId: bigInt(202) }),
            chat: new Api.User({ id: bigInt(202), firstName: 'Другой собеседник' }) },
    ];
    const source = { ...conversationRange(range), chats: [
        { chatId: '201', complete: false, messages: [{ messageId: 8, textLength: 11 }] },
        { chatId: '202', complete: true, messages: [{ messageId: 7 }] },
    ], catalogueComplete: true, found: 2, started: 2, completed: 1, unavailable: 0,
    complete: false, truncated: true, reason: 'history_limit', phase: 'history' } as const;
    const serialized = JSON.parse(JSON.stringify(source));
    let response: unknown[] = [...rows].reverse();
    const read = t.mock.fn(async (_peer: unknown, _args: unknown) => response);
    const init = t.mock.method(telegram, 'initTelegramClient', async (_options?: unknown) => ({ getMessages: read }) as any);
    const readSource = () => rereadTelegramPrivateOverview(serialized, new AbortController().signal);
    const overview = await readSource();
    assert.ok(overview);
    assert.deepEqual(init.mock.calls.map(call => call.arguments), [[{ preloadContacts: false }]]);
    assert.deepEqual(read.mock.calls.map(call => call.arguments), [[undefined, { ids: [8, 7] }]]);
    assert.deepEqual(telegramPrivateOverviewSource(overview), serialized);
    assert.equal(overview.pages[0].chatTitle, 'Учебный собеседник');
    assert.equal(overview.pages[0].items[0].text, 'Сокращённый');
    assert.equal(overview.pages[0].items[0].isOwn, true);
    assert.equal(overview.pages[1].items[0].forwardSource, 'Учебный источник');

    for (const changed of [
        undefined,
        { ...rows[0], peerId: rows[1].peerId },
        { ...rows[0], chat: rows[1].chat },
        { ...rows[0], chat: new Api.User({ id: bigInt(201), bot: true }) },
        { ...rows[0], date: Date.parse(range.until) / 1000 },
        { ...rows[0], id: 9 },
    ]) {
        response = [changed, rows[1]];
        assert.equal(await readSource(), undefined);
    }
});

test('private overview skips a Telegram peer error and continues reading other dialogs', async t => {
    const requested: string[] = [];
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        async *iterDialogs() {
            for (const id of [201, 202, 203]) yield dialog(id, { entity: new Api.User({ id: bigInt(id) }) });
        },
        async getMessages(chatId: string) {
            requested.push(chatId);
            if (chatId === '202') throw RPCMessageToError(new Api.RpcError({ errorCode: 400, errorMessage: 'PEER_ID_INVALID' }),
                new Api.messages.GetHistory({ peer: new Api.InputPeerSelf(), offsetId: 0, offsetDate: 0, addOffset: 0, limit: 1, maxId: 0, minId: 0, hash: bigInt.zero }));
            return [message(5)];
        },
    }) as any);
    const value = context();
    const registry = new ToolRegistry(telegramTools(), () => true);
    const result = await registry.execute('telegram.overviewPrivate', range, value);
    assert.deepEqual(requested, ['201', '202', '203']);
    assert.equal(result.status, 'ok');
    const data = result.data as Awaited<ReturnType<typeof readTelegramPrivateOverview>>;
    assert.deepEqual(data.pages.map(page => page.chatId), ['201', '203']);
    assert.equal(data.catalogueComplete, true);
    assert.equal(data.complete, false);
    assert.match(telegramHistoryCoverage([{ ...result, id: 'overview', tool: 'telegram.overviewPrivate' }]) ?? '', /2 из 3.*недоступно диалогов: 1/u);
});

test('a recurring private overview distinguishes an unavailable source from a confirmed empty period', async t => {
    let sourceFailed = true;
    t.mock.method(telegram, 'initTelegramClient', async () => {
        if (sourceFailed) throw Error('synthetic_telegram_offline');
        return { async *iterDialogs() {} } as any;
    });
    const registry = new ToolRegistry(telegramTools(), () => true);
    for (const unavailable of [true, false]) {
        sourceFailed = unavailable;
        const value = context();
        const decide = t.mock.fn(async () => ({ calls: [{ id: 'overview', tool: 'telegram.overviewPrivate', args: range }] }));
        const respond = t.mock.fn(async (_input: unknown, evidence: string) => {
            assert.match(evidence, /Личных сообщений за период не найдено/u);
            return { responseText: 'За период личных сообщений нет.' };
        });
        const result = await runKiraRuntime({ ...value, recurringTaskRun: true }, { registry, forceLoop: true, persist: async () => {}, decide, respond });
        assert.equal(decide.mock.callCount(), 1);
        assert.equal(respond.mock.callCount(), 0);
        assert.equal(result.operationStatus, unavailable ? 'failed' : 'ok');
        assert.equal(value.ctx.session.agentRuntime?.status, unavailable ? 'failed' : 'completed');
        if (unavailable) assert.match(result.responseText, /до получения личных сообщений[\s\S]*Telegram прервал поиск чатов/u);
        else {
            assert.match(result.responseText, /в личных чатах Telegram сообщений не нашлось/u);
            assert.doesNotMatch(result.responseText, /Обзор частичный|вчера/u);
        }
    }
});

test('mixed overview leaves large groups, forums, unknown sizes and broadcasts out of implicit history', async t => {
    const group = (id: number, entity: object) => dialog(id, { isUser: false, isGroup: true, isChannel: true, entity });
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => [
        dialog(201), group(-10, { participantsCount: 999 }), group(-11, { participantsCount: 1000 }),
        group(-12, { participantsCount: 2, forum: true }), group(-13, {}), group(-14, { broadcast: true }),
        dialog(777000), dialog(202, { entity: { self: true } }),
    ] }) as any);
    const catalog = await listTelegramConversations({ ...range, chatType: 'all' });
    assert.deepEqual(catalog.items.map(item => item.scope), ['private', 'smallGroup']);
    assert.equal(catalog.excludedByScope, 4);
    assert.match(telegramHistoryCoverage([{ id: 'list', tool: 'telegram.listConversations', status: 'ok', summary: '', data: catalog }])!, /1000/);
    const loose = await listTelegramConversations({ ...range, query: 'Учебный чат' });
    assert.deepEqual(loose.items.map(item => item.chatId), ['201', '-10']);
});

test('named forums have one bounded planner page and a capped depth choice with honest coverage', async t => {
    const { telegramSummarySource, telegramSummaryQuestion, buildTelegramSummary } = await import('../orchestration/runtime/telegramSummary');
    const title = 'Учебный форум';
    const rows = Array.from({ length: 420 }, (_, i) => message(500 - i));
    const read = t.mock.fn(async (_id: string, args: any) => rows.filter(m => !args.offsetId || m.id < args.offsetId).slice(0, args.limit));
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        getDialogs: async () => [dialog(-300, { title, isUser: false, isGroup: true, entity: { forum: true, participantsCount: 31000 } })],
        getMessages: read,
    }) as any);
    const value = context();
    value.classification.details.groupChatQuery = title;
    const registry = new ToolRegistry(telegramTools(), () => true);
    const found = await registry.execute('telegram.listConversations', range, value);
    value.observations = JSON.parse(JSON.stringify([{ id: 'find', tool: 'telegram.listConversations', ...found }]));
    const source = JSON.parse(JSON.stringify({ telegramSummary: { source: telegramSummarySource(value.observations) } })).telegramSummary.source;
    assert.equal(source.bounded, true);
    assert.match(telegramSummaryQuestion({ source, estimate: 420 }), /300 сообщений/);
    const [result, competing] = await Promise.all([
        registry.execute('telegram.getHistory', { chatId: '-300' }, value),
        registry.execute('telegram.getHistory', { chatId: '-300', limit: 5 }, value),
    ]);
    assert.equal(competing.status, 'failed');
    assert.equal(read.mock.calls[0].arguments[1].limit, 21); // 20 visible + lookahead
    assert.equal((result.data as any).items.length, 20);
    assert.equal(result.status, 'ok');
    assert.equal((result.data as any).nextCursor, undefined);
    value.observations = [...value.observations, { id: 'read', tool: 'telegram.getHistory', ...result }];
    assert.match(telegramHistoryCoverage(value.observations)!, /одна страница/);
    assert.equal((await registry.execute('telegram.getHistory', { chatId: '-300' }, value)).status, 'failed');
    assert.equal(read.mock.callCount(), 1);
    t.mock.method(completion, 'createJsonChatCompletionForTask', async () => ({ news: [], decisions: [], outcome: 'Учебный итог' }));
    const summary = await buildTelegramSummary(source, 'Что нового?', 'full');
    assert.equal(summary.count, 300);
    assert.equal(summary.complete, false);
    assert.match(summary.text, /Выборочная сводка/);
    for (const row of rows) row.message = 'я'.repeat(4000);
    const large = await buildTelegramSummary(source, 'Подробности', 'full');
    assert.ok(large.count > 0 && large.count < 25);
    assert.equal(large.complete, false);
});

test('planner guesses cannot authorize a mass group, forum or broadcast without an owner target', async t => {
    const registry = new ToolRegistry(telegramTools(), () => true);
    const value = context();
    const dialogs = [{ forum: true }, { broadcast: true }, { participantsCount: 31000 }].map((entity, i) =>
        dialog(-500 - i, { title: 'Площадка ' + i, isUser: false, isGroup: true, entity }));
    t.mock.method(telegram, 'initTelegramClient', async () => ({ getDialogs: async () => dialogs }) as any);
    const find = async (query: string, ctx = value) => {
        const result = await registry.execute('telegram.listConversations', { ...range, query, chatType: 'all' }, ctx);
        assert.equal(result.status, 'ok');
        return (result.data as any).items.length;
    };
    for (const { title } of dialogs) assert.equal(await find(title), 0);
    value.classification.details.groupChatQueries = [dialogs[0].title, dialogs[1].title];
    assert.equal(await find(dialogs[0].title), 1);
    assert.equal(await find(dialogs[1].title), 1);
    assert.equal(await find(dialogs[2].title), 0);
    assert.equal(await find(dialogs[2].title, { ...value, continuationAnswer: dialogs[2].title }), 1);
});

test('private overview keeps usable text instead of empty pairs when attribution exhausts the budget', async t => {
    t.mock.method(telegram, 'initTelegramClient', async () => ({
        async *iterDialogs() {
            for (let id = 301; id <= 312; id++) yield dialog(id, {
                title: 'Длинное имя '.repeat(15), entity: new Api.User({ id: bigInt(id) }),
            });
        },
        async getMessages() {
            return [2, 1].map(id => message(id, {
                message: '📌'.repeat(600), fwdFrom: { fromName: 'Автор '.repeat(20) },
            }));
        },
    }) as any);
    const result = await readTelegramPrivateOverview(range, new AbortController().signal);
    assert.equal(result.reason, 'text_limit');
    assert.equal(result.pages.length, 12);
    assert.ok(JSON.stringify(result.pages).length <= 9_000);
    for (const page of result.pages) {
        assert.match(page.items[0].text, /^(?:📌)+$/u);
        assert.equal(page.items[0].textTruncated, true);
    }
});
