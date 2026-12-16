import { USER_TIMEZONE } from '../constants';
import { zonedDateTimeToDate } from '../utils/time';
import { Api } from 'telegram';
import bigInt from 'big-integer';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot } from 'grammy';
import { FloodWaitError } from 'telegram/errors';
import { config } from '../config';
import { BotApiBackend } from '../api/backend';
import type { BotContext, SessionData } from '../types';
import { TypeORMSessionStorage } from '../services/SessionStorage';
import * as storage from '../services/SessionStorage';
import * as history from '../utils/history';
import * as completion from '../ai/chatCompletion';
import * as memory from '../utils/agentMemoryContext';
import * as conversation from '../agents/conversationAgent';
import * as web from '../agents/webSearchAgent';
import * as telegram from '../services/telegram';
import * as reading from '../agents/readMessagesAgent';
import * as agenda from '../utils/todayImportance';
import * as reconsolidation from '../services/MemoryReconsolidationService';
import { ChatGroupRepository } from '../services/ChatGroupRepository';
import { DialogueJobRepository } from '../services/DialogueJobRepository';
import { registerDialogueLifecycle } from '../services/dialogueJobs';
import { registerTextMessageHandler } from '../handlers/textMessages';
import * as shared from '../handlers/shared';
import { llmCache } from '../utils/llmCache';

const namedHistoryRequests = {
    'depth-full': 'Что нового в учебной группе за неделю, что решили и чем всё закончилось?',
    'depth-recent': 'Прочитай учебную группу за последнюю неделю и собери итог.',
    'depth-detailed': 'Какие новости учебной группы за неделю?',
    'depth-unknown': 'Что решили в учебной группе за последние семь дней?',
    'depth-interrupted': 'Собери недельную сводку из учебной группы.',
    'depth-rate-limit': 'Подытожь, что обсуждали в учебной группе за неделю.',
    'depth-cancel': 'Сводка за неделю по учебной группе, пожалуйста.',
    'named-news': 'Какие последние новости и решения за неделю в чате «Учебная группа»?',
    'named-prices': 'Посмотри учебную группу в Telegram и подведи итог обсуждению цен и расписания за неделю.',
    'mixed-web': 'Собери новости за неделю в учебной группе и отдельно проверь в интернете расписание городских выставок.',
    'mixed-web-success': 'Собери новости за неделю в учебной группе и отдельно проверь в сети расписание городских выставок.',
    'mixed-web-unplanned': 'Что нового за неделю в учебной группе? Ещё найди расписание городских выставок в интернете.',
};

for (const channel of ['app', 'telegram'] as const) for (const scenario of ['topics', 'frequency', 'continuation', 'partial', 'named-news', 'named-prices', 'mixed-web', 'mixed-web-success', 'mixed-web-unplanned', 'depth-full', 'depth-recent', 'depth-detailed', 'depth-unknown', 'depth-interrupted', 'depth-rate-limit', 'depth-cancel', 'private-empty', 'private-offline', 'private-week', 'private-week-fair', 'private-week-failure', 'private-week-catalogue-failure', 'private-week-who', 'private-week-ambiguous', 'private-week-source-lost', ...(channel === 'telegram' ? ['private-week-last-fragment'] as const : [])] as const)
test(`${channel}: ${scenario} reads private/group history and delivers one final answer`, async t => {
    const previous = { owner: config.allowedUserId, mode: process.env.KIRA_ORCHESTRATION_MODE, decisions: process.env.KIRA_DECISIONS_ENABLED };
    config.allowedUserId = 730061; process.env.KIRA_ORCHESTRATION_MODE = 'skills'; delete process.env.KIRA_DECISIONS_ENABLED;
    t.after(() => { config.allowedUserId = previous.owner;
        for (const [key, value] of [['KIRA_ORCHESTRATION_MODE', previous.mode], ['KIRA_DECISIONS_ENABLED', previous.decisions]])
            if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    });
    const sessions = new Map<string, SessionData>();
    const key = channel === 'app' ? 'api:730061' : '730061';
    const originalQuestion = 'Какие сегодня были важные темы в чатах?';
    const overview = scenario.startsWith('private-');
    const overnight = scenario === 'private-empty' || scenario === 'private-offline';
    const lastFragmentFollowup = scenario === 'private-week-last-fragment';
    const overviewFollowup = scenario === 'private-week-who' || scenario === 'private-week-ambiguous' || scenario === 'private-week-source-lost' || lastFragmentFollowup;
    const ambiguousFollowup = scenario === 'private-week-ambiguous';
    const splitOverview = channel === 'telegram' && (scenario === 'private-week-who' || ambiguousFollowup || lastFragmentFollowup);
    const followupQuestion = 'Знакомая? Это ты о ком?';
    if (overnight) t.mock.timers.enable({ apis: ['Date'], now: zonedDateTimeToDate(2026, 12, 16, 1, 43).getTime() });
    const overviewQuestion = overnight ? (channel === 'app' ? 'Что сегодня было важного в личных переписках?' : 'Проанализируй сегодняшние личные переписки') : channel === 'app' ? 'Какие договорённости в личных переписках за последние семь дней?' : 'Прочитай мои личные чаты за неделю и собери сводку';
    const namedRequest = namedHistoryRequests[scenario as keyof typeof namedHistoryRequests];
    const depthScenario = scenario.startsWith('depth-');
    const mixedWeb = scenario.startsWith('mixed-web');
    const executesWeb = mixedWeb && scenario !== 'mixed-web-unplanned';
    if (scenario === 'continuation') sessions.set(key, {
        reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1,
        messageHistory: [{ role: 'bot', content: 'С кем проанализировать переписку?', timestamp: new Date() }, { role: 'user', content: originalQuestion, timestamp: new Date() }],
        agentRuntime: JSON.parse(JSON.stringify({ version: 1, runId: 'legacy-read', goal: originalQuestion, status: 'waiting', startedAt: Date.now(), updatedAt: Date.now(),
            classification: { intent: 'ПРОВЕРКА_СООБЩЕНИЙ', confidenceLevel: 'ВЫСОКИЙ', details: { messagesCheckType: 'ANALYZE_CONVERSATION' } },
            question: 'С кем проанализировать переписку?', skills: ['telegram-reading'], receipts: [], agents: [], toolNames: [], pendingCalls: [], completedCalls: { old: 'needs_input' },
            parameterCall: { id: 'old', tool: 'telegram.readMessages', args: { request: originalQuestion, mode: 'conversation' } },
            observations: [{ id: 'old', tool: 'telegram.readMessages', status: 'needs_input', summary: 'С кем проанализировать переписку?' }] })),
    });
    t.mock.method(llmCache, 'get', () => undefined);
    t.mock.method(TypeORMSessionStorage.prototype, 'read', async (key: string) => structuredClone(sessions.get(key)));
    t.mock.method(TypeORMSessionStorage.prototype, 'write', async (key: string, value: SessionData) => { sessions.set(key, structuredClone(value)); });
    t.mock.method(storage, 'persistAgentRuntime', async () => {});
    t.mock.method(history, 'addToHistory', async (ctx: BotContext, role: string, content: string) => { ctx.session.messageHistory.unshift({ role, content, timestamp: new Date() }); });
    t.mock.method(reconsolidation, 'reconsolidateAfterResponse', async () => {});
    t.mock.method(DialogueJobRepository, 'beginTurn', async () => {});
    t.mock.method(ChatGroupRepository, 'findAll', async () => []);
    t.mock.method(memory, 'fetchAgentMemoryContext', async (_ctx: unknown, _message: string, options: any) => { assert.equal(options.memoryNeed, 'none'); return { domain: 'personal', context: '', recalledMemories: [] }; });
    const legacy = t.mock.method(reading, 'readMessagesAgent', async () => { throw Error('Legacy last-50 reading must not run'); });
    const snapshot = t.mock.method(agenda, 'buildTodayImportanceSnapshot', async () => { throw Error('Chat history must not become an agenda'); });
    const webSearch = t.mock.method(web, 'performWebSearch', async (query: string, options: { context?: string }) => {
        assert.equal(executesWeb, true, 'Chat history must not go to web search');
        assert.equal(query, 'Расписание городских выставок');
        assert.doesNotMatch(options.context ?? '', /учебн|макет/iu);
        return scenario === 'mixed-web-success'
            ? { success: true, results: 'Учебная выставка открывается в субботу.' }
            : { success: false, results: '' };
    });
    t.mock.method(shared, 'shouldRunProactiveHint', () => false);
    const at = Math.floor(Date.now() / 1000) - 1;
    const dataset = depthScenario ? Array.from({ length: 527 }, (_, index) => ({
        id: 527 - index, date: at - index * 500, out: index % 10 === 0,
        message: (index === 526 ? 'Старое решение: утвердили учебный макет. ' : 'Учебное обсуждение. ') + 'a'.repeat(365),
    })) : [];
    const fullHistoryCalls: Array<{ offsetId?: number; offsetDate?: number; limit: number }> = [];
    const submittedIds: number[] = [];
    let mergeCalls = 0, finalCalls = 0;
    const overviewHistory: Array<{ id: string; limit: number; offsetId?: number }> = [];
    const overviewRereads: number[][] = [];
    const privateChat = (id: number, firstName: string, lastName: string) => new Api.User({ id: bigInt(id), firstName, lastName });
    const miron = privateChat(81061, 'Мирон', 'Учебный');
    const lada = privateChat(81062, 'Лада', 'Учебная');
    const privateMessage = (chat: Api.User, id: number, message: string, out = false) => ({
        id, date: at, message, out, chat, peerId: new Api.PeerUser({ userId: chat.id }),
        fromId: new Api.PeerUser({ userId: out ? bigInt(730061) : chat.id }),
    });
    const privateMessages = new Map([
        ['81061', [privateMessage(miron, 6, 'Утвердили учебный плакат.', true),
            ...(scenario === 'private-week-fair' ? [
                privateMessage(miron, 5, 'Сверили место встречи.'),
                privateMessage(miron, 4, 'Принесу раздаточные карточки.'),
                privateMessage(miron, 3, 'Проверили список участников.'),
                privateMessage(miron, 2, 'Получили подтверждение брони.'),
                privateMessage(miron, 1, 'Зарезервировали запасной зал.'),
            ] : []),
            ...(ambiguousFollowup ? [privateMessage(miron, 5, 'Моя знакомая привезёт папки.')] : []),
        ]],
        ['81062', [privateMessage(lada, 12, 'Назначили репетицию на пятницу.'),
            ...(overviewFollowup ? [privateMessage(lada, 11, 'Моя знакомая заберёт пробники.')] : []),
        ]],
    ]);
    let scanned = 0, iterators = 0;
    const init = t.mock.method(telegram, 'initTelegramClient', async () => ({
        iterDialogs: async function* (args: { limit: number; ignorePinned: boolean }) {
            assert.equal(overview, true);
            assert.equal(args.ignorePinned, false);
            iterators++;
            if (scenario === 'private-offline') throw Error('synthetic_disconnect');
            if (scenario === 'private-empty') {
                yield { id: 81061, title: 'Вчера', isUser: true, entity: new Api.User({ id: bigInt.one }), message: { date: at - 86400 } };
                return;
            }
            const dialog = (id: number, title: string, entity = new Api.User({ id: bigInt.one })) =>
                ({ id, title, isUser: true, entity, message: { date: at }, inputEntity: new Api.InputPeerUser({ userId: bigInt(id), accessHash: bigInt.one }) });
            yield dialog(81063, 'Избранное', new Api.User({ id: bigInt.one, self: true }));
            yield dialog(81064, 'Учебный бот', new Api.User({ id: bigInt.one, bot: true }));
            yield { ...dialog(81061, 'Мирон Учебный', miron), pinned: true };
            for (let index = 0; index < 100; index++) {
                scanned++;
                if (scenario === 'private-week-catalogue-failure' && index === 99) throw Error('synthetic_catalogue_failure');
                yield { id: -10090000 - index, isGroup: true, message: { date: at } };
            }
            yield dialog(81062, 'Лада Учебная', lada);
        },
        getDialogs: async ({ limit }: { limit: number }) => {
            const regular = [{ id: 81061, title: 'Мирон Учебный', isUser: true, entity: {}, message: { id: 5, date: at } }];
            const group = { id: -10081062, title: 'Учебная\u00a0группа', isGroup: true, entity: { participantsCount: 12 }, message: { id: 4, date: at } };
            const decoys = namedRequest ? Array.from({ length: 425 }, (_, index) => ({
                id: 82000 + index, title: `Учебный диалог ${index}`, isUser: true, entity: {}, message: { id: 5, date: at },
            })) : [];
            return [...regular, ...decoys, group].slice(0, limit);
        },
        getInputEntity: async (chatId: string) => {
            assert.equal(chatId, '-10081062');
            return {};
        },
        invoke: async (request: { minDate: number; maxDate: number; limit: number }) => {
            assert.equal(request.minDate, at - 7 * 86400 - 1);
            assert.equal(request.maxDate, at + 1);
            assert.equal(request.limit, 0);
            if (scenario === 'depth-unknown') throw Error('synthetic_counter_unavailable');
            return { count: depthScenario ? 511 : 11, inexact: true };
        },
        getMessages: async (peer: string | Api.InputPeerUser | undefined, args: any) => {
            if (overview) {
                if (args.ids) {
                    assert.equal(overviewFollowup, true);
                    assert.equal(peer, undefined);
                    overviewRereads.push(args.ids);
                    return [...privateMessages.values()].flat().filter(message => args.ids.includes(message.id)
                        && !(scenario === 'private-week-source-lost' && message.id === 11));
                }
                assert.ok(peer instanceof Api.InputPeerUser, 'Для чтения используется peer из каталога');
                const id = String(peer.userId);
                assert.ok(id === '81061' || id === '81062');
                overviewHistory.push({ id, limit: args.limit, offsetId: args.offsetId });
                if (id === '81062' && scenario === 'private-week-failure') throw Error('synthetic_history_failure');
                if (!args.offsetId) assert.equal(args.offsetDate, at + 1);
                return privateMessages.get(id)!.filter(item => !args.offsetId || item.id < args.offsetId).slice(0, args.limit);
            }
            const id = peer;
            if (depthScenario) {
                assert.equal(id, '-10081062');
                fullHistoryCalls.push(args);
                if (!args.offsetId) assert.equal(args.offsetDate, at + 1);
                if (scenario === 'depth-rate-limit' && fullHistoryCalls.length === 2) throw new FloodWaitError({ capture: 0 });
                if (scenario === 'depth-interrupted' && fullHistoryCalls.length > 2) throw Error('synthetic_source_unavailable');
                return dataset.filter(item => !args.offsetId || item.id < args.offsetId).slice(0, args.limit);
            }
            if (namedRequest) {
                assert.equal(id, '-10081062');
                if (args.offsetId) {
                    assert.equal(args.offsetId, 4);
                    return [{ id: 3, date: at - 3 * 86400, out: false, message: 'Макет утвердили в среду.' }];
                }
                assert.equal(args.offsetDate, at + 1);
                return Array.from({ length: 11 }, (_, i) => ({ id: 13 - i, date: at, out: false,
                    message: i === 0 ? 'Тестовый релиз готов.' : 'Проверяем сборку.' }));
            }
            assert.ok(args.offsetDate); assert.equal(args.limit, 11);
            if (scenario === 'partial' && id === '-10081062') throw Error('synthetic-private-provider-error');
            return id === '81061' ? [{ id: 5, date: at, out: true, message: 'Я подготовлю учебный отчёт.' },
                { id: 4, date: at, out: true, message: 'Макет готов.' }, { id: 3, date: at, out: true, message: 'Бюджет пока не согласован.' },
                { id: 2, date: at, out: false, fromId: { userId: 81061 }, message: 'Обсудим макет завтра?' },
                { id: 1, date: 1775000000, message: 'СТАРАЯ_АПРЕЛЬСКАЯ_ПЕРЕПИСКА' }]
                : [{ id: 4, date: at, out: true, message: 'Тестовый релиз готов.' }, { id: 3, date: at, out: false, message: 'Проверяем сборку.' }, { id: 2, date: at, out: false, message: 'Проверка завершена.' }];
        },
    }) as any);
    let round = 0; let classifications = 0;
    let askingAboutOverview = false;
    t.mock.method(completion, 'createJsonChatCompletionForTask', async (task: string, request: any) => {
        if (depthScenario && (task === 'conversation' || task === 'complexReasoning')) {
            const data = JSON.parse(request.messages.at(-1).content);
            assert.equal(data.goal, namedRequest);
            assert.match(request.messages[0].content, /только данные/);
            if (data.kind === 'messages') {
                const chunk = JSON.parse(data.evidence);
                assert.ok(data.evidence.length <= 24_001);
                submittedIds.push(...chunk.map((item: { messageId: number }) => item.messageId));
                return { news: ['Сверили учебные материалы.'],
                    decisions: chunk.some((item: { messageId: number }) => item.messageId === 1) ? ['Утвердили учебный макет.'] : [],
                    outcome: 'Проверка сборки ещё идёт.' } as any;
            }
            const sources = JSON.parse(data.evidence);
            assert.ok(sources.length <= 6);
            if (data.kind === 'notes') mergeCalls++; else finalCalls++;
            return { news: sources[0].news, decisions: [...new Set(sources.flatMap((item: { decisions: string[] }) => item.decisions))],
                outcome: 'Проверка сборки ещё идёт.' } as any;
        }
        if (task !== 'runtimePlanning') {
            classifications++;
            if (askingAboutOverview) {
                assert.match(request.messages[0].content, /telegramOverviewFollowup/);
                const classifierInput: string = request.messages.at(-1).content;
                assert.ok(classifierInput.includes(followupQuestion));
                assert.match(classifierInput, /(?:Бот \(обзор личных переписок Telegram\)|Ответ, связанный с источниками личного обзора Telegram).*знакомая заберёт пробники/u);
                return { intent: 'ПРОВЕРКА_СООБЩЕНИЙ', confidenceLevel: 'ВЫСОКИЙ', details: {
                    telegramOverviewFollowup: true, messagesCheckType: 'ANALYZE_CONVERSATION', memoryNeed: 'none', memoryTask: 'none',
                }, fastReply: { mode: 'route' } } as any;
            }
            return { intent: 'ПРОВЕРКА_СООБЩЕНИЙ', confidenceLevel: 'СРЕДНИЙ', details: {
                messagesCheckType: 'ANALYZE_CONVERSATION', memoryNeed: 'none', memoryTask: 'none',
                ...(namedRequest ? { groupChatQuery: 'Учебная группа' } : {}),
            }, ...(mixedWeb ? { subIntents: [{ intent: 'ВЕБ_ПОИСК' }] } : {}),
            ...(scenario === 'named-news' ? { intentScores: [{ intent: 'ВЕБ_ПОИСК', score: 0.51 }, { intent: 'ПРОВЕРКА_СООБЩЕНИЙ', score: 0.49 }] } : {}),
            fastReply: { mode: 'route' } } as any;
        }
        const input = JSON.parse(request.messages.at(-1).content);
        assert.ok(!request.messages[0].content.includes('"name":"telegram.readMessages"'));
        if (overview) {
            assert.equal(askingAboutOverview, false, 'Уточнение использует источники обзора без нового планирования');
            assert.equal(input.request, overviewQuestion);
            assert.match(request.messages[0].content, /Для общего обзора только личных переписок/);
            assert.equal(++round, 1, 'Нужен один план на весь обзор');
            if (overnight) return { calls: [{ id: 'today', tool: 'telegram.overviewPrivate', args: {} }] } as any;
            const previousPlanner = channel === 'telegram' && scenario === 'private-week';
            return { calls: [{ id: 'overview', tool: previousPlanner ? 'telegram.listConversations' : 'telegram.overviewPrivate', args: {
                ...(previousPlanner ? { chatType: 'private', limit: 10 } : {}),
                since: new Date((at - 7 * 86400) * 1000).toISOString(), until: new Date((at + 1) * 1000).toISOString(),
            } }] } as any;
        }
        if (namedRequest) {
            assert.equal(request.messages[0].content.includes('"name":"web.search"'), mixedWeb);
            if (++round === 1) return { calls: [{ id: 'catalog', tool: 'telegram.listConversations', args: {
                query: 'Учебная группа', since: new Date((at - 7 * 86400) * 1000).toISOString(), until: new Date((at + 1) * 1000).toISOString(),
            } }] } as any;
            if (round === 2) {
                // Named discovery must pass all 425 decoys in one call. The kernel
                // must use the verified chat even when the planner finishes early.
                assert.equal(input.observations[0].data.items[0].chatId, '-10081062');
                assert.equal(input.observations[0].data.complete, true);
                return { finish: true } as any;
            }
            if (executesWeb && !input.observations.some((item: any) => item.tool === 'web.search'))
                return { calls: [{ id: 'public_web', tool: 'web.search', args: { query: 'Расписание городских выставок' } }] } as any;
            if (scenario === 'named-prices' && round === 3) return { question: 'Прислать остальные сообщения?' } as any;
            return { finish: true } as any;
        }
        if (scenario === 'continuation') { assert.equal(input.request, originalQuestion); assert.equal(input.continuationAnswer, 'Все за сегодня'); }
        if (++round === 1) return { calls: [{ id: 'catalog', tool: 'telegram.listConversations', args: {} }] } as any;
        const data = input.observations;
        assert.equal(data[0].data.items[0].chatId, '81061');
        if (round === 2) return { calls: data[0].data.items.map((item: any, i: number) => ({ id: `read${i}`, tool: 'telegram.getHistory', args: { chatId: item.chatId } })) } as any;
        assert.match(JSON.stringify(data), /учебный отчёт/);
        assert.doesNotMatch(JSON.stringify(data), /СТАРАЯ_АПРЕЛЬСКАЯ/);
        return { finish: true } as any;
    });
    const synthesis = t.mock.method(conversation, 'conversationAgent', async (...args: any[]) => {
        if (overview) {
            const context: string = args[6].context;
            assert.match(context, /Утвердили учебный плакат/);
            if (overviewFollowup) {
                const evidence = context.match(/Сообщения для обзора личных переписок Telegram:\s*(\{[^\n]+\})/u);
                assert.ok(evidence, 'История должна передать структуру диалогов в синтез');
                const { chats } = JSON.parse(evidence[1]);
                assert.deepEqual(chats.map((chat: any) => [chat.chatId, chat.chatTitle]), [['81061', 'Мирон Учебный'], ['81062', 'Лада Учебная']]);
                assert.ok(chats[0].messages.some((item: any) => item.text === 'Утвердили учебный плакат.' && item.sender.role === 'owner'));
                assert.ok(chats[1].messages.some((item: any) => item.text === 'Моя знакомая заберёт пробники.' && item.sender.role === 'contact' && item.sender.id === '81062'));
                assert.equal(chats[0].messages.some((item: any) => item.text === 'Моя знакомая привезёт папки.'), ambiguousFollowup);
                if (askingAboutOverview) {
                    assert.equal(args[1], followupQuestion);
                    assert.equal(scenario === 'private-week-source-lost', false);
                    assert.match(context, /Прежний ответ \(только для определения пункта/);
                    assert.match(context, /Если имя или связь с владельцем не указаны в источнике, скажи об этом/);
                    assert.match(context, /нескольким пунктам.*задай один короткий уточняющий вопрос/);
                    if (splitOverview) {
                        const expectedFragment = lastFragmentFollowup ? 'Эта договорённость касается пробников'
                            : ambiguousFollowup ? 'материалы пронумерованы' : 'знакомая заберёт пробники';
                        assert.match(context, new RegExp(`Фрагмент сводки, на который отвечает владелец.*${expectedFragment}`, 'u'));
                    }
                    return { responseText: ambiguousFollowup
                        ? 'Ты про знакомую, которая заберёт пробники, или про знакомую, которая привезёт папки?'
                        : 'Лада Учебная написала, что её знакомая заберёт пробники. Имени этой женщины в переписке нет.', skipOptionalFollowups: true };
                }
                const recap = 'Мирон Учебный: утвердили учебный плакат. ' + (ambiguousFollowup ? 'Его знакомая привезёт папки. ' : '') +
                    'Лада Учебная: назначили репетицию на пятницу, её знакомая заберёт пробники.';
                const detail = 'Остальные сообщения о подготовке экспозиции. ';
                const continuation = detail.repeat(122) + 'Середина обзора: материалы пронумерованы. ' + detail.repeat(83) + 'Эта договорённость касается пробников.';
                return { responseText: splitOverview ? `${recap}\n\n${continuation.trim()}` : recap, skipOptionalFollowups: true };
            }
            if (scenario === 'private-week' || scenario === 'private-week-fair') {
                assert.match(context, /Назначили репетицию на пятницу/);
                if (scenario === 'private-week-fair') {
                    assert.match(context, /Сверили место встречи/);
                    assert.match(context, /Зарезервировали запасной зал/);
                }
                return { responseText: 'Утвердили учебный плакат. Назначили репетицию на пятницу.', skipOptionalFollowups: true };
            }
            assert.doesNotMatch(context, /Назначили репетицию|synthetic_(catalogue|history)_failure/);
            return { responseText: 'Утвердили учебный плакат.', skipOptionalFollowups: true };
        }
        if (namedRequest) {
            assert.match(args[6].context, /Тестовый релиз готов/);
            assert.match(args[6].context, /Макет утвердили в среду/);
            assert.doesNotMatch(args[6].context, /Обзор частичный|Мирон Учебный/);
            if (!mixedWeb) assert.doesNotMatch(args[6].context, /Источник знаний: внешний/);
            if (scenario === 'mixed-web-success') assert.match(args[6].context, /выставка открывается в субботу/);
            return { responseText: 'Макет утвердили в среду. Тестовый релиз готов.' +
                (scenario === 'mixed-web-success' ? ' Выставка открывается в субботу.' : ''), skipOptionalFollowups: true };
        }
        assert.match(args[6].context, /Мирон Учебный/); assert.match(args[6].context, /Я подготовлю учебный отчёт/);
        assert.match(args[6].context, /"isOwn":true/); assert.match(args[6].context, /"isOwn":false/);
        assert.match(args[6].context, /"outgoing":3,"total":4/); assert.doesNotMatch(args[6].context, /СТАРАЯ_АПРЕЛЬСКАЯ/);
        if (scenario !== 'partial') assert.match(args[6].context, /"outgoing":1,"total":3/);
        return { responseText: scenario === 'frequency' ? 'Чаще всего ты писал Мирону: 3 исходящих сообщения, в учебную группу — 1.' : scenario === 'partial' ? 'Сегодня с Мироном обсудили макет. Группу прочитать не удалось.' : 'Сегодня с Мироном обсудили макет; в группе — тестовый релиз.', skipOptionalFollowups: true };
    });
    const bot = new Bot<BotContext>('1234567890:abcdefghijklmnopqrstuvwxyzABCDE', { botInfo: { id: 1234567890, is_bot: true, first_name: 'Test', username: 'synthetic_bot' } as any });
    const delivered: Array<{ message_id: number; text: string }> = [];
    const telegramChat = { id: 730061, type: 'private' as const, first_name: 'Synthetic' };
    let deliveryId = 9100;
    bot.api.config.use(async (_prev, method, payload: any) => {
        assert.equal(channel, 'telegram');
        if (method === 'sendMessage') {
            const message = { message_id: ++deliveryId, text: payload.text };
            delivered.push(message);
            return { ok: true, result: { ...message, date: at, chat: telegramChat } } as any;
        }
        assert.equal(method, 'sendChatAction'); return { ok: true, result: true } as any;
    });
    if (channel === 'telegram') {
        bot.use(async (ctx, next) => { ctx.session = structuredClone(sessions.get(key)) ?? { messageHistory: [], reminders: [], domains: {}, dialogueSummary: '', lastSummarizedIndex: -1 }; await next(); sessions.set(key, structuredClone(ctx.session)); });
        registerDialogueLifecycle(bot); registerTextMessageHandler(bot, { immediate: true });
    }
    let updateId = 9000;
    const send = async (text: string, replyToPart?: number) => {
        round = 0;
        if (channel === 'app') {
            const backend = new BotApiBackend(bot, { token: 'synthetic-history-token-32-characters', ownerId: 730061, host: '127.0.0.1', port: 0 }, { read: async () => ({ preset: 'gpt-lean', revision: 'synthetic' }) } as any);
            const reply = (await backend.message(text)).messages.filter(m => m.text); assert.equal(reply.length, 1); return reply[0].text!;
        }
        const start = delivered.length;
        const reply = replyToPart === undefined ? undefined : { ...delivered[replyToPart], date: at, chat: telegramChat, from: bot.botInfo };
        await bot.handleUpdate({ update_id: ++updateId, message: { message_id: updateId, date: at, from: { id: 730061, is_bot: false, first_name: 'Synthetic' }, chat: telegramChat, text, reply_to_message: reply } });
        const replies = delivered.slice(start);
        assert.equal(replies.length, splitOverview && !askingAboutOverview ? 3 : 1);
        return replies.map(message => message.text).join('\n\n');
    };
    if (scenario === 'frequency') await send(originalQuestion);
    const result = await send((overview ? overviewQuestion : namedRequest) ?? (scenario === 'continuation' ? 'Все за сегодня' : scenario === 'frequency' ? 'С кем чаще всего сегодня общался?' : originalQuestion));
    assert.equal(webSearch.mock.callCount(), executesWeb ? 1 : 0);
    if (overnight) {
        assert.equal(classifications, 1);
        assert.equal(round, 1);
        assert.equal(iterators, 1);
        assert.equal(synthesis.mock.callCount(), 0);
        assert.deepEqual(overviewHistory, []);
        if (scenario === 'private-offline') {
            assert.match(result, /Наличие сообщений за период не установлено/);
            assert.doesNotMatch(result, /не найдено|вчера/);
        } else {
            assert.match(result, /16\.12\.2026.*00:00.*01:43/);
            assert.ok(result.includes(USER_TIMEZONE));
            assert.match(result, /вчера/);
        }
        return;
    }
    if (overview) {
        assert.match(result, /утвердили учебный плакат/iu);
        assert.equal(iterators, 1);
        assert.equal(scanned, 100);
        assert.equal(classifications, 1);
        assert.equal(round, 1);
        assert.equal(synthesis.mock.callCount(), 1);
        assert.equal(init.mock.callCount(), 1);
        assert.deepEqual(overviewHistory.map(({ id }) => id), scenario === 'private-week-catalogue-failure' ? ['81061'] : scenario === 'private-week-fair' ? ['81061', '81062', '81061'] : ['81061', '81062']);
        if (scenario === 'private-week-fair') {
            assert.deepEqual(overviewHistory.map(({ offsetId }) => offsetId), [undefined, undefined, 2]);
            assert.ok(overviewHistory[0].limit >= 6, 'Первая страница сразу читает несколько реплик и проверяет продолжение');
        }
        if (scenario === 'private-week' || scenario === 'private-week-fair' || overviewFollowup) {
            assert.match(result, /назначили репетицию на пятницу/iu);
            assert.doesNotMatch(result, /Обзор частичный/);
        } else {
            assert.match(result, /Обзор частичный/);
            assert.doesNotMatch(result, /Назначили репетицию/);
            if (scenario === 'private-week-failure') assert.match(result, /1 из 2 найденных.*чтение сообщений/u);
            else assert.match(result, /Поиск диалогов за период не завершён.*поиск чатов/u);
        }
        if (overviewFollowup) {
            assert.match(result, /Лада Учебная:.*её знакомая заберёт пробники/u);
            assert.deepEqual(overviewRereads, []);
            const session = sessions.get(key);
            assert.ok(session?.telegramOverviewFollowup);
            if (splitOverview) {
                const [first, middle, last] = delivered;
                assert.match(first.text, /^Часть 1\/3/);
                assert.match(middle.text, /^Часть 2\/3/);
                assert.match(middle.text, /материалы пронумерованы/u);
                assert.match(last.text, /^Часть 3\/3[\s\S]*Эта договорённость касается пробников/u);
                assert.doesNotMatch(middle.text, /Лада|Мирон|знакомая/u);
                assert.deepEqual(session.telegramOverviewFollowup.splitDelivery, { partIds: [first.message_id, middle.message_id], fullMessageId: last.message_id });
                assert.deepEqual(Object.keys(session.sentMessageContexts ?? {}), [String(last.message_id)]);
                assert.match(session.sentMessageContexts?.[last.message_id]?.text ?? '', /Лада Учебная.*знакомая заберёт пробники/u);
            }
            const serializedFollowup = JSON.stringify(session.telegramOverviewFollowup);
            assert.doesNotMatch(serializedFollowup, /Мирон|Лада|пробники|папки|плакат/u);
            session.telegramOverviewFollowup = JSON.parse(serializedFollowup);
            askingAboutOverview = true;
            const replyPart = lastFragmentFollowup ? 2 : ambiguousFollowup ? 1 : 0;
            const followup = await send(followupQuestion, splitOverview ? replyPart : undefined);
            assert.equal(classifications, 2, 'Одна классификация на ход');
            assert.equal(round, 0, 'Уточнение обходится без повторного планирования');
            assert.equal(iterators, 1, 'Уточнение не открывает каталог');
            assert.equal(init.mock.callCount(), 2, 'Одно подключение на обзор и одно на сверку источников');
            assert.equal(overviewHistory.length, 2, 'Уточнение не перечитывает страницы');
            assert.equal(overviewRereads.length, 1);
            assert.deepEqual([...overviewRereads[0]].sort((a, b) => a - b), ambiguousFollowup ? [5, 6, 11, 12] : [6, 11, 12]);
            assert.equal(webSearch.mock.callCount(), 0);
            if (scenario === 'private-week-source-lost') {
                assert.equal(synthesis.mock.callCount(), 1, 'Без данных источника второй синтез не запускается');
                assert.match(followup, /не удалось.*исходные сообщения.*не могу подтвердить/iu);
                assert.doesNotMatch(followup, /Лада|Мирон|пробники|папки/u);
            } else {
                assert.equal(synthesis.mock.callCount(), 2, 'Один синтез на ход');
                if (ambiguousFollowup) assert.match(followup, /пробники.*или.*папки.*\?/u);
                else assert.match(followup, /Лада Учебная написала.*её знакомая.*Имени этой женщины в переписке нет/u);
            }
        }
        return;
    }
    if (depthScenario) {
        assert.match(result, scenario === 'depth-unknown' ? /не вернул оценку/ : /примерно 511 сообщений/);
        assert.match(result, /50 сообщений[\s\S]*150 сообщений[\s\S]*вся переписка/);
        assert.equal(fullHistoryCalls.length, 0);
        const prompt = sessions.get(key)?.agentRuntime;
        assert.equal(prompt?.status, 'waiting');
        assert.equal(prompt?.telegramSummary?.source.chatId, '-10081062');
        assert.equal(prompt?.telegramSummary?.estimate, scenario === 'depth-unknown' ? null : 511);
        assert.doesNotMatch(JSON.stringify(prompt), /Старое решение/);
        if (scenario === 'depth-cancel') {
            assert.match(await send('отмена'), /отменена/);
            assert.equal(fullHistoryCalls.length, 0);
            assert.equal(finalCalls, 0);
            return;
        }
        const answer = await send(scenario === 'depth-recent' ? '1' : scenario === 'depth-detailed' ? '2' : scenario === 'depth-unknown' ? 'быстро' : '3');
        const expected = scenario === 'depth-recent' || scenario === 'depth-unknown' ? 50 :
            scenario === 'depth-detailed' ? 150 : scenario === 'depth-interrupted' ? 198 : 527;
        assert.match(answer, new RegExp(String(expected)));
        assert.match(answer, /Новости[\s\S]*Решения[\s\S]*Итог/);
        if (scenario === 'depth-full' || scenario === 'depth-rate-limit') {
            assert.match(answer, /за весь выбранный период/);
            assert.match(answer, /Утвердили учебный макет/);
            assert.ok(mergeCalls > 0);
            assert.equal(fullHistoryCalls.length, scenario === 'depth-rate-limit' ? 7 : 6);
            assert.ok(fullHistoryCalls.every(call => call.limit === 100));
            if (scenario === 'depth-rate-limit') assert.equal(fullHistoryCalls[1].offsetId, fullHistoryCalls[2].offsetId);
        } else if (scenario === 'depth-interrupted') assert.match(answer, /Частичная сводка/);
        else assert.match(answer, /Выборочная сводка/);
        assert.deepEqual([...submittedIds].sort((a, b) => b - a), dataset.slice(0, expected).map(item => item.id));
        assert.equal(finalCalls, 1);
        assert.equal(classifications, 1);
        assert.equal(synthesis.mock.callCount(), 0);
        const saved = sessions.get(key)?.agentRuntime;
        assert.equal(saved?.runId, prompt?.runId);
        assert.notEqual(saved?.status, 'waiting');
        assert.doesNotMatch(JSON.stringify(saved), /Старое решение/);
        return;
    }
    if (namedRequest) {
        assert.match(result, /Макет утвердили в среду/);
        if (scenario === 'mixed-web-success') assert.match(result, /Выставка открывается в субботу/);
        else if (mixedWeb) assert.match(result, /Не удалось проверить.*интернет/);
        else assert.doesNotMatch(result, /интернет|Обзор частичный/);
        assert.equal(synthesis.mock.callCount(), 1);
        assert.equal(init.mock.callCount(), mixedWeb ? 3 : 4);
        return;
    }
    assert.match(result, scenario === 'frequency' ? /Мирону: 3/ : /Сегодня с Мироном/);
    assert.doesNotMatch(result, /С кем|За какой период|СТАРАЯ_АПРЕЛЬСКАЯ|Не завершены некоторые шаги|provider-error/);
    if (scenario === 'partial') assert.match(result, /Обзор частичный/);
    assert.equal(synthesis.mock.callCount(), scenario === 'frequency' ? 2 : 1); assert.equal(init.mock.callCount(), scenario === 'frequency' ? 6 : 3);
    assert.equal(classifications, scenario === 'continuation' ? 0 : scenario === 'frequency' ? 2 : 1);
    assert.equal(legacy.mock.callCount(), 0); assert.equal(snapshot.mock.callCount(), 0);
});
