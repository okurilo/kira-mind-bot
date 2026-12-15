import { requiresNamedHistory, type TelegramDialogScope } from '../../utils/telegramDialogScope';
import { type ConversationRange, listTelegramConversations, normalizeTelegramChatTitle, readTelegramConversation, readTelegramPrivateOverview, type TelegramPrivateOverview } from '../../services/telegramConversationHistory';
import { hasTelegramHistoryRequest } from '../../utils/knowledgeSource';
import { objectSchema, textSchema } from './registry';
import type { RuntimeToolCall, ToolContext, ToolDefinition, ToolObservation } from './types';

export function canOverviewPrivateTelegram(classification: ToolContext['classification']): boolean {
    const details = classification.details;
    return hasTelegramHistoryRequest(classification) && classification.intent === 'ПРОВЕРКА_СООБЩЕНИЙ' &&
        !details.contactQuery && !details.groupChatQuery && !details.groupChatQueries?.length && !details.relationshipRole;
}

export function isTelegramHistoryObservation(o: ToolObservation): boolean {
    if (o.status !== 'ok') return false;
    return o.tool === 'telegram.getHistory' ||
        o.tool === 'telegram.overviewPrivate' && Boolean((o.data as TelegramPrivateOverview | undefined)?.pages?.length);
}

/** Only actual successful pages consume cursors. Duplicate reads do not add work. */
export function pendingTelegramPages(observations: readonly ToolObservation[]): RuntimeToolCall[] {
    const pages = observations.filter(o => ['telegram.listConversations', 'telegram.getHistory'].includes(o.tool) && o.status === 'ok');
    const key = (tool: string, cursor: unknown) => JSON.stringify([tool, cursor]);
    const consumed = new Set(pages.map(o => key(o.tool, (o.data as any)?.cursor)));
    const pending = new Map<string, RuntimeToolCall>();
    for (const observation of pages) {
        const data = observation.data as { nextCursor?: string; chatId?: string } | undefined;
        if (!data?.nextCursor || consumed.has(key(observation.tool, data.nextCursor))) continue;
        pending.set(key(observation.tool, data.nextCursor), { id: '', tool: observation.tool, args: {
            cursor: data.nextCursor, ...(observation.tool === 'telegram.getHistory' ? { chatId: data.chatId } : {}),
        } });
    }
    return [...pending.values()];
}

/** Counts come from unique source message IDs, not an estimate by the model. */
export function telegramHistoryStatistics(observations: readonly ToolObservation[]) {
    const chats = new Map<string, { chatId: string; title?: string; since: string; until: string; incoming: number; outgoing: number; total: number }>();
    const seen = new Set<string>();
    const history = observations.flatMap(o => o.tool === 'telegram.overviewPrivate' && o.status === 'ok'
        ? ((o.data as TelegramPrivateOverview | undefined)?.pages ?? []).map(data => ({ ...o, tool: 'telegram.getHistory', data }))
        : [o]);
    for (const observation of history) {
        if (observation.tool !== 'telegram.getHistory' || observation.status !== 'ok') continue;
        const data = observation.data as { chatId: string; chatTitle?: string; since: string; until: string; items?: Array<{ messageId: number; isOwn: boolean }> };
        if (!data?.chatId) continue;
        const key = JSON.stringify([data.chatId, data.since, data.until]);
        const chat = chats.get(key) ?? { chatId: data.chatId, title: data.chatTitle, since: data.since, until: data.until, incoming: 0, outgoing: 0, total: 0 };
        chats.set(key, chat);
        for (const message of data.items ?? []) {
            if (!Number.isSafeInteger(message.messageId)) continue;
            const id = `${key}:${message.messageId}`;
            if (seen.has(id)) continue;
            seen.add(id); chat.total++;
            if (message.isOwn) chat.outgoing++; else chat.incoming++;
        }
    }
    return [...chats.values()].sort((a, b) => b.outgoing - a.outgoing || b.total - a.total);
}

/** Coverage comes from actual pages, independently of the model's finish decision. */
export function telegramHistoryCoverage(observations: readonly ToolObservation[]): string | undefined {
    const pages = observations.filter(o => ['telegram.listConversations', 'telegram.getHistory'].includes(o.tool) && o.status === 'ok')
        .map(o => ({ tool: o.tool, data: o.data as { items?: Array<{ chatId?: string; textTruncated?: boolean }>; chatId?: string; cursor?: string; nextCursor?: string; scanLimitReached?: boolean; excludedByScope?: number; limitedSample?: boolean } }));
    const overview = observations.find(o => o.tool === 'telegram.overviewPrivate' && o.data)?.data as TelegramPrivateOverview | undefined;
    if (overview && !overview.complete) {
        const stage = overview.phase === 'catalogue' ? 'поиск чатов' : 'чтение сообщений';
        const issue = overview.reason === 'source' ? `Telegram прервал ${stage}` : overview.reason === 'timeout' ? `истекло время на ${stage}`
            : overview.reason === 'rate_limit' ? `Telegram временно ограничил ${stage}`
                : overview.reason === 'catalogue_limit' ? 'достигнут предел поиска чатов'
                : overview.reason === 'history_limit' ? 'достигнут предел чтения' : undefined;
        return `Обзор частичный. Прочитано диалогов: ${overview.started} из ${overview.found} найденных, полностью дочитано: ${overview.completed}. ${[
            overview.catalogueComplete ? 'Поиск диалогов за период завершён' : 'Поиск диалогов за период не завершён',
            issue, overview.unavailable ? `недоступно диалогов: ${overview.unavailable}` : undefined,
            overview.truncated ? 'длинные сообщения показаны с сокращением' : undefined,
        ].filter(Boolean).join('; ')}.`;
    }
    if (!pages.length) return undefined;
    const pending = pendingTelegramPages(observations);
    const found = new Set(pages.filter(p => p.tool === 'telegram.listConversations').flatMap(p => p.data?.items?.map(item => item.chatId) ?? []));
    const read = new Set(pages.filter(p => p.tool === 'telegram.getHistory').map(p => p.data?.chatId));
    const unread = [...found].filter(id => !read.has(id)).length;
    const truncated = pages.some(p => p.data?.items?.some(item => item.textTruncated));
    const capped = pages.some(p => p.data?.scanLimitReached);
    const limited = pages.some(p => p.data?.limitedSample);
    const excluded = pages.some(p => p.data?.excludedByScope);
    const scope = excluded ? 'Каналы, форумы и группы от 1000 участников или без известного размера читаю отдельно по точному названию или @username.' : '';
    if (!pending.length && !unread && !truncated && !capped && !limited) return scope || undefined;
    return `Обзор частичный: ${[
        unread ? `не прочитано найденных чатов: ${unread}` : '',
        pending.length ? `есть продолжение чтения (источников: ${pending.length})` : '',
        truncated ? 'длинные сообщения показаны с сокращением' : '',
        capped ? 'достигнут предел поиска чатов' : '',
        limited ? 'из объёмных чатов взята только одна страница' : '',
    ].filter(Boolean).join('; ')}.${scope ? ' ' + scope : ''}`;
}

const page = {
    since: textSchema('Начало включительно: ISO 8601 с offset. Передавай даты только для запрошенного периода, включая явно указанное «сегодня».', 60),
    until: textSchema('Конец исключительно: ISO 8601 с offset. Передай обе границы вместе.', 60),
    cursor: textSchema('nextCursor предыдущей страницы без изменений; сохраняет период и фильтр.', 2000),
    limit: { type: 'integer' as const, minimum: 1, maximum: 20 },
};

// Shared by concurrent reads in a turn, even before the kernel records observations.
const boundedReads = new WeakMap<ToolContext, Set<string>>();

export function telegramTools(): ToolDefinition[] {
    return [
        {
            name: 'telegram.overviewPrivate', skill: 'telegram-reading', effect: 'read', ownerOnly: true, privateOnly: true,
            description: 'Одним вызовом прочитать личные Telegram-переписки за период для общей сводки. Только диалоги с людьми. Используй для общего обзора именно личных чатов без выбранного собеседника. Передай обе границы явно запрошенного периода. Результат уже содержит историю и её охват.',
            inputSchema: objectSchema({ since: page.since, until: page.until }, []),
            async execute(args, context) {
                if (!canOverviewPrivateTelegram(context.classification)) {
                    return { status: 'failed', summary: 'Этот инструмент предназначен для общего обзора личных переписок.' };
                }
                const data = await readTelegramPrivateOverview(args, context.signal);
                if (data.reason) console.info('[KIRA telegram overview]', {
                    runId: context.runId, phase: data.phase, reason: data.reason, found: data.found, read: data.started,
                    completed: data.completed, unavailable: data.unavailable, catalogueComplete: data.catalogueComplete,
                });
                const count = data.pages.reduce((total, item) => total + item.items.length, 0);
                return { status: count || data.complete ? 'ok' : 'failed', summary: count ? `Прочитано сообщений из личных диалогов: ${count}.`
                    : data.complete ? 'Личных сообщений за период не найдено.' : 'Чтение остановлено до получения личных сообщений. Наличие сообщений за период не установлено.', data };
            },
        },
        {
            name: 'telegram.listConversations', skill: 'telegram-reading', effect: 'read', ownerOnly: true, privateOnly: true,
            description: 'Найти активные Telegram-переписки за период в живом аккаунте, включая прочитанные и исходящие. Общий обзор за сегодня включает только людей и группы до 999 участников. Для иных источников укажи точное название или @username из запроса. По имени или username ищи независимо от активности. Без запрошенных дат опусти since/until для чтения последних 30 дней до последнего сообщения чата. Это каталог: содержание читай через telegram.getHistory. Продолжай nextCursor, даже если items пуст.',
            inputSchema: objectSchema({ ...page, query: textSchema('Фильтр имени чата или username; роль сначала разреши через people.resolve.', 200),
                chatType: { type: 'string', enum: ['conversations', 'private', 'group', 'channel', 'all'] } }, []),
            async execute(args, context) {
                const details = context.classification.details;
                const target = details.messagesCheckType === 'ANALYZE_CONVERSATION' && !details.saveFactsAboutUser && !details.groupChatQueries?.length
                    ? (details.groupChatQuery ?? (!details.relationshipRole ? details.contactQuery : undefined))?.trim() : undefined;
                const normalizedTarget = normalizeTelegramChatTitle(target ?? '');
                const exactHandle = /^@[a-z0-9_]+$/u.test(normalizedTarget);
                const query = typeof args.query === 'string' ? normalizeTelegramChatTitle(args.query) : '';
                const namedTarget = !args.cursor && target && (exactHandle || !query || query === normalizedTarget)
                    ? target : undefined;
                // The caller cannot replace an explicit handle, including on a resumed catalogue page.
                const boundQuery = exactHandle ? normalizedTarget : namedTarget;
                const ownerTargets = [details.groupChatQuery, ...(details.groupChatQueries ?? []),
                    exactHandle ? target : undefined, context.continuationAnswer].filter((value): value is string => !!value);
                const data = await listTelegramConversations(boundQuery ? { ...args, query: boundQuery } : args, context.signal, namedTarget, ownerTargets);
                const coverage = data.ambiguousTitle ? 'У нескольких чатов это название; уточни выбор у владельца.'
                    : data.complete ? 'Поиск завершён.' : data.nextCursor ? 'Поиск неполный; продолжи nextCursor.' : 'Достигнут предел поиска.';
                return { status: 'ok', summary: `Найдены переписки: ${data.items.length}. ${coverage}`, data };
            },
        },
        {
            name: 'telegram.getHistory', skill: 'telegram-reading', effect: 'read', ownerOnly: true, privateOnly: true,
            description: 'Прочитать страницу переписки по chatId из telegram.listConversations. Без дат наследует период выбранного чата. Сохраняет ID, время, направление и пересылку. Не отмечает прочитанным, не сохраняет факты. Продолжай nextCursor для полной выжимки.',
            inputSchema: objectSchema({ ...page, chatId: textSchema('Точный chatId из результата каталога переписок.', 20) }, ['chatId']),
            async execute(args, context) {
                const source = context.observations.filter(o => o.status === 'ok').flatMap<{ scope?: TelegramDialogScope; chatId?: string; title?: string; since?: string; until?: string }>(o => o.tool === 'telegram.listConversations'
                    ? ((o.data as { items?: Array<{ chatId: string; title?: string; historyRange?: ConversationRange }> })?.items ?? []).map(item => ({ ...item, since: (o.data as { since?: string }).since, until: (o.data as { until?: string }).until, ...item.historyRange }))
                    : o.tool === 'telegram.getHistory' ? [{ scope: (o.data as { scope?: TelegramDialogScope })?.scope, chatId: (o.data as { chatId?: string })?.chatId, title: (o.data as { chatTitle?: string })?.chatTitle, since: (o.data as { since?: string })?.since, until: (o.data as { until?: string })?.until }] : [])
                    .find(item => item.chatId === args.chatId);
                if (!source) return { status: 'failed', summary: 'Сначала найди точный chatId через telegram.listConversations. Не угадывай ID или имя.' };
                if (!context.continuationAnswer && context.observations.some(o => {
                    const data = o.data as { ambiguousTitle?: boolean; items?: Array<{ chatId: string }> } | undefined;
                    return o.tool === 'telegram.listConversations' && o.status === 'ok' && data?.ambiguousTitle && data.items?.some(item => item.chatId === args.chatId);
                })) return { status: 'failed', summary: 'У нескольких чатов это название. Сначала уточни, какой чат нужен.' };
                const inherited = !args.cursor && args.since === undefined && args.until === undefined && source.since && source.until
                    ? { ...args, since: source.since, until: source.until } : args;
                const bounded = source.scope && requiresNamedHistory(source.scope);
                const reserved = boundedReads.get(context) ?? new Set<string>();
                if (bounded && (args.cursor || reserved.has(String(args.chatId)) || context.observations.some(o => o.tool === 'telegram.getHistory' &&
                    o.status === 'ok' && (o.data as { chatId?: string })?.chatId === args.chatId))) {
                    return { status: 'failed', summary: 'Для этого чата доступна одна выборочная страница. Уточни период отдельным запросом.' };
                }
                if (bounded) {
                    reserved.add(String(args.chatId));
                    boundedReads.set(context, reserved);
                }
                const data = await readTelegramConversation(bounded ? { ...inherited, limit: args.limit ?? 20 } : inherited, context.signal);
                if (bounded && !data.complete) {
                    const { nextCursor, ...sample } = data;
                    return { status: 'ok', summary: `Выборочная страница. Прочитано сообщений: ${sample.items.length}. Не продолжай чтение.`,
                        data: { ...sample, scope: source.scope, limitedSample: true, chatTitle: source.title } };
                }
                return { status: 'ok', summary: `Прочитано сообщений: ${data.items.length}. ${data.complete ? 'Период прочитан полностью.' : 'Период прочитан частично; продолжи nextCursor.'}`, data: { ...data, scope: source.scope, chatTitle: source.title } };
            },
        },
    ];
}
