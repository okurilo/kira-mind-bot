import { addAbortListener } from 'node:events';
import { Api, utils, type TelegramClient } from 'telegram';
import { FloodWaitError, RPCError } from 'telegram/errors';
import bigInt from 'big-integer';
import { initTelegramClient } from './telegram';
import { telegramDialogScope, requiresNamedHistory, type TelegramDialogScope } from '../utils/telegramDialogScope';
import { USER_TIMEZONE } from '../constants';
import { getZonedDateTimeParts, zonedDateTimeToDate } from '../utils/time';
import { getGramJsForwardSource } from '../utils/forwardedMessage';

export interface ConversationRange { since: string; until: string }
type ConversationItem = { scope: TelegramDialogScope; chatId: string; title: string; chatType: string; latestAt: string; username?: string; historyRange?: ConversationRange };
interface ConversationCatalogue extends ConversationRange {
    timeZone: string;
    items: ConversationItem[];
    cursor: string | null;
    complete: boolean;
    nextCursor?: string;
    scanLimitReached?: boolean;
    excludedByScope?: number;
    resolvedChatId?: string;
    ambiguousTitle?: boolean;
}
const CATALOG_LIMIT = 1000;
// GramJS reads up to 100 per RPC. Reserve one result to look ahead.
export const TELEGRAM_FULL_HISTORY_PAGE = 99;

export function normalizeTelegramChatTitle(value: string): string {
    return value.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
}
type Cursor = ConversationRange & { kind: 'dialogs' | 'history'; peer: string; messageId: number; date: number; offset?: number; query?: string; chatType?: string };

function encode(cursor: Cursor): string { return Buffer.from(JSON.stringify(cursor)).toString('base64url'); }
function decode(value: unknown, kind: Cursor['kind']): Cursor | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > 2000) throw Error('Некорректный курсор');
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Cursor;
    if (cursor.kind !== kind || !/^-?\d{1,16}$/.test(cursor.peer) || !Number.isSafeInteger(cursor.messageId) || cursor.messageId <= 0 ||
        !Number.isSafeInteger(cursor.date) || cursor.date <= 0) throw Error('Некорректный курсор');
    if (kind === 'dialogs' && (!Number.isInteger(cursor.offset) || cursor.offset! < 0 || cursor.offset! >= CATALOG_LIMIT)) throw Error('Некорректное смещение');
    return cursor;
}

/** Half-open calendar range in the account timezone; never a rolling 24-hour cache. */
export function conversationRange(args: { since?: unknown; until?: unknown }, now = new Date(), timeZone = USER_TIMEZONE): ConversationRange {
    if ((args.since === undefined) !== (args.until === undefined)) throw Error('Укажи обе границы периода');
    if (args.since === undefined) {
        const p = getZonedDateTimeParts(now, timeZone);
        return { since: zonedDateTimeToDate(p.year, p.month, p.day, 0, 0, timeZone).toISOString(), until: now.toISOString() };
    }
    const parse = (value: unknown) => {
        if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value) || !Number.isFinite(Date.parse(value))) throw Error('Нужен ISO-период с часовым поясом');
        return new Date(value);
    };
    const since = parse(args.since), until = parse(args.until);
    if (since >= until || until.getTime() - since.getTime() > 366 * 86400000) throw Error('Недопустимый период');
    return { since: since.toISOString(), until: until.toISOString() };
}

function rangeWithCursor(args: Record<string, unknown>, cursor?: Cursor): ConversationRange {
    const range = conversationRange(cursor ?? args);
    if (cursor && (args.since !== undefined || args.until !== undefined) && JSON.stringify(conversationRange(args)) !== JSON.stringify(range)) throw Error('Курсор другого периода');
    return range;
}

function checkSignal(signal?: AbortSignal): void { if (signal?.aborted) throw Error('Чтение отменено'); }

/** Pages retain Telegram order, including outgoing-only conversations. No mark-as-read calls. */
export async function listTelegramConversations(args: Record<string, unknown>, signal?: AbortSignal, namedTarget?: string, ownerTargets?: readonly string[]): Promise<ConversationCatalogue> {
    const cursor = decode(args.cursor, 'dialogs');
    const range = rangeWithCursor(args, cursor);
    const query = String(args.query ?? cursor?.query ?? '').trim().toLocaleLowerCase();
    const chatType = String(args.chatType ?? cursor?.chatType ?? 'conversations');
    if (!['conversations', 'private', 'group', 'channel', 'all'].includes(chatType) || query.length > 200 ||
        cursor && (query !== cursor.query || chatType !== cursor.chatType)) throw Error('Курсор другого фильтра');
    const limit = Number(args.limit ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw Error('Недопустимый размер страницы');
    checkSignal(signal);
    const client = await duringTelegramRead(signal, initTelegramClient);
    if (!client) throw Error('Telegram недоступен');
    checkSignal(signal);
    // GramJS ignorePinned excludes those conversations entirely. Keep them and
    // paginate the bounded catalogue before filtering, as with other resource lists.
    const offset = cursor?.offset ?? 0;
    // A named search can have hundreds of nonmatching dialogs before its first hit.
    // Read the bounded catalogue once inside the tool, independently of planner rounds.
    const addressed = Boolean(query) && !cursor;
    const end = addressed ? CATALOG_LIMIT : Math.min(CATALOG_LIMIT, offset + limit);
    const dialogs = await duringTelegramRead(signal, () => client.getDialogs({ limit: end + 1, ignorePinned: false }));
    checkSignal(signal);
    const items: ConversationItem[] = [];
    const exact = new Map<string, ConversationItem>();
    const search = normalizeTelegramChatTitle(query);
    const named = normalizeTelegramChatTitle(namedTarget ?? '');
    // Direct callers supply their own query. The planner must additionally match a
    // target from the owner's request, never just a guessed tool argument.
    const namedScope = addressed && (ownerTargets ?? [query]).some(target => normalizeTelegramChatTitle(target) === search);
    const handle = /^@[a-z0-9_]+$/u.test(search) ? search.slice(1) : undefined;
    const since = Date.parse(range.since);
    let last: any; let reachedStart = false;
    let excludedByScope = 0;
    for (const dialog of Array.from(dialogs).slice(offset, end)) {
        const d = dialog as any;
        last = d;
        if (!d.message?.date || d.id == null) continue;
        const date = d.message.date * 1000;
        if (!addressed && date < since) {
            if (d.pinned) continue;
            reachedStart = true; break;
        }
        const scope = telegramDialogScope(dialog);
        if (scope === 'excluded') continue;
        const type = scope === 'private' || scope === 'channel' ? scope : 'group';
        if (!['all', 'conversations', type].includes(chatType)) continue;
        if (!namedScope && requiresNamedHistory(scope)) {
            excludedByScope++;
            continue;
        }
        const title = String(d.title || d.name || d.entity?.title || [d.entity?.firstName, d.entity?.lastName].filter(Boolean).join(' ') || 'Без названия').slice(0, 200);
        const username = d.entity?.username ? String(d.entity.username).slice(0, 100) : undefined;
        const normalizedTitle = normalizeTelegramChatTitle(title);
        const normalizedUsername = username?.toLowerCase();
        if (handle !== undefined) {
            if (handle !== normalizedUsername) continue;
        } else if (search && !`${normalizedTitle} ${normalizedUsername ?? ''}`.includes(search)) continue;
        // A loose title match must not pull a forum or news feed into a summary.
        if (requiresNamedHistory(scope) && !handle && normalizedTitle !== search && normalizedUsername !== search) continue;
        // A quiet chat can still be the requested peer. Only its messages are date-filtered.
        const endOfHistory = Math.min(date + 1000, Date.parse(range.until));
        const historyRange = addressed && args.since === undefined ? {
            since: new Date(endOfHistory - 30 * 86400000).toISOString(),
            until: new Date(endOfHistory).toISOString(),
        } : undefined;
        const item: ConversationItem = { scope, ...(historyRange && { historyRange }), chatId: String(d.id), title, chatType: type, latestAt: new Date(date).toISOString(), ...(username ? { username } : {}) };
        items.push(item);
        if (handle || (named && (normalizedTitle === named || normalizedUsername === named))) exact.set(item.chatId, item);
    }
    const more = !reachedStart && dialogs.length > end;
    const scanLimitReached = more && end >= CATALOG_LIMIT;
    if (addressed) {
        const matches = exact.size ? [...exact.values()] : items;
        const capped = scanLimitReached || matches.length > limit;
        const complete = !capped;
        const resultRange = matches.length === 1 ? matches[0].historyRange ?? range : range;
        return { ...resultRange, timeZone: USER_TIMEZONE, items: matches.slice(0, limit), cursor: null, complete,
            ...(capped ? { scanLimitReached: true } : {}),
            ...(complete && exact.size === 1 && (!handle || named === search) ? { resolvedChatId: matches[0].chatId } : {}),
            ...(exact.size > 1 ? { ambiguousTitle: true } : {}) };
    }
    const nextCursor = more && !scanLimitReached && last?.message?.id && last?.message?.date && last.id != null
        ? encode({ ...range, kind: 'dialogs', peer: String(last.id), messageId: last.message.id, date: last.message.date, offset: end, query, chatType }) : undefined;
    if (more && !scanLimitReached && !nextCursor) throw Error('Не удалось продолжить каталог');
    return { ...range, timeZone: USER_TIMEZONE, items, ...(excludedByScope ? { excludedByScope } : {}), cursor: typeof args.cursor === 'string' ? args.cursor : null, complete: !more, ...(nextCursor ? { nextCursor } : {}), ...(scanLimitReached ? { scanLimitReached } : {}) };
}

/** Bound an interactive turn even if GramJS is waiting for a connection or a retry. */
export async function duringTelegramRead<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
    if (!signal) return read();
    signal.throwIfAborted();
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
        return await Promise.race([new Promise<never>((_, reject) => {
            listener = addAbortListener(signal, () => reject(signal.reason));
        }), read()]);
    } finally {
        listener?.[Symbol.dispose]();
    }
}

/** An index estimate for offering reading depth. The pager is authoritative for coverage. */
export async function estimateTelegramConversation(chatId: string, dates: ConversationRange, signal?: AbortSignal): Promise<number | undefined> {
    const range = conversationRange(dates);
    if (!/^-?\d{1,16}$/.test(chatId)) return undefined;
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000);
    try {
        return await duringTelegramRead(bounded, async () => {
            const client = await initTelegramClient();
            if (!client) return undefined;
            bounded.throwIfAborted();
            const peer = await client.getInputEntity(chatId);
            bounded.throwIfAborted();
            const result = await client.invoke(new Api.messages.Search({
                peer, q: '', filter: new Api.InputMessagesFilterEmpty(),
                minDate: Math.max(0, Math.ceil(Date.parse(range.since) / 1000) - 1),
                maxDate: Math.ceil(Date.parse(range.until) / 1000),
                offsetId: 0, addOffset: 0, limit: 0, maxId: 0, minId: 0, hash: bigInt.zero,
            }));
            return 'count' in result && Number.isSafeInteger(result.count) && result.count >= 0 ? result.count : undefined;
        });
    } catch {
        signal?.throwIfAborted();
        return undefined;
    }
}

export async function readTelegramConversation(args: Record<string, unknown>, signal?: AbortSignal, options?: { fullText: boolean }) {
    const cursor = decode(args.cursor, 'history');
    const range = rangeWithCursor(args, cursor);
    const chatId = String(args.chatId);
    if (!/^-?\d{1,16}$/.test(chatId) || cursor && cursor.peer !== chatId) throw Error('Курсор другого чата');
    const limit = Number(args.limit ?? 10);
    const pageLimit = options?.fullText ? TELEGRAM_FULL_HISTORY_PAGE : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > pageLimit) throw Error('Недопустимый размер страницы');
    checkSignal(signal);
    const client = await duringTelegramRead(signal, initTelegramClient);
    if (!client) throw Error('Telegram недоступен');
    const { items, complete, next } = await readTelegramHistoryPage(client, chatId, chatId, range, limit, cursor, signal, options?.fullText);
    return { ...range, chatId, items, cursor: args.cursor ?? null, complete, ...(next ? { nextCursor: encode(next) } : {}) };
}

// Keep Telegram text offsets in UTF-16 units without splitting a supplementary character.
function textPrefix(text: string, limit: number) {
    return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

function historyMessage(m: Api.Message, fullText = false) {
    const original = String(m.message ?? '');
    const reply = m.replyTo && 'replyToMsgId' in m.replyTo ? m.replyTo : undefined;
    const localReply = reply?.replyToMsgId && (!reply.replyToPeerId || m.peerId && utils.getPeerId(reply.replyToPeerId) === utils.getPeerId(m.peerId));
    return { messageId: m.id, at: new Date(m.date * 1000).toISOString(), isOwn: Boolean(m.out),
        senderId: m.fromId && 'userId' in m.fromId && m.fromId.userId != null ? String(m.fromId.userId) : undefined,
        isForwarded: Boolean(m.fwdFrom), ...(m.fwdFrom ? { forwardSource: getGramJsForwardSource(m.fwdFrom) } : {}),
        text: fullText ? original : textPrefix(original, 1000), ...(!fullText && original.length > 1000 ? { textTruncated: true } : {}),
        ...(m.media ? { mediaType: String(m.media.className ?? 'media').slice(0, 80) } : {}),
        ...(localReply ? { replyToMessageId: reply.replyToMsgId } : {}) };
}

async function readTelegramHistoryPage(client: TelegramClient, peer: Api.TypeInputPeer | string, chatId: string,
    range: ConversationRange, limit: number, cursor?: Cursor, signal?: AbortSignal, fullText = false) {
    const since = Date.parse(range.since);
    const until = Date.parse(range.until);
    checkSignal(signal);
    const messages = await duringTelegramRead(signal, () => client.getMessages(peer, { limit: limit + 1,
        ...(cursor ? { offsetId: cursor.messageId } : { offsetDate: Math.ceil(until / 1000) }) }));
    checkSignal(signal);
    const items: Array<ReturnType<typeof historyMessage>> = [];
    let last: Api.Message | undefined; let reachedStart = false; let chars = 0; let consumed = 0;
    let previousId = cursor?.messageId ?? Infinity;
    for (const m of Array.from(messages).slice(0, limit)) {
        const ms = (m.date || 0) * 1000;
        if (ms < since) { reachedStart = true; break; }
        if (!Number.isSafeInteger(m.id) || m.id <= 0 || fullText && m.id >= previousId) throw Error('Некорректный ID сообщения');
        if (ms >= until) { last = m; consumed++; previousId = m.id; continue; }
        const item = historyMessage(m, fullText);
        const size = JSON.stringify(item).length;
        if (!fullText && items.length && chars + size > 7000) break;
        items.push(item); chars += size; last = m; consumed++; previousId = m.id;
    }
    // The first unconsumed message can already establish the lower boundary.
    const nextDate = messages[consumed]?.date;
    const nextBeforeStart = typeof nextDate === 'number' && nextDate > 0 && nextDate * 1000 < since;
    const more = !reachedStart && !nextBeforeStart && messages.length > consumed;
    const next = more && last ? { ...range, kind: 'history' as const, peer: chatId, messageId: last.id, date: last.date } : undefined;
    return { items, complete: !more, next };
}

const PRIVATE_OVERVIEW_PAGES = 12;
const PRIVATE_OVERVIEW_PAGE_ITEMS = 5;
const PRIVATE_OVERVIEW_CHARS = 9_000;
const PRIVATE_OVERVIEW_MS = 35_000;
const UNAVAILABLE_DIALOG_ERRORS = new Set(['PEER_ID_INVALID', 'CHANNEL_PRIVATE']);

type OverviewPage = Omit<Awaited<ReturnType<typeof readTelegramConversation>>, 'nextCursor'> & { chatTitle: string };
type DialogHistory = { page: OverviewPage; peer: Api.TypeInputPeer | string; next?: Cursor };

function trimOverviewMessage(item: OverviewPage['items'][number], limit: number) {
    return item.text.length <= limit ? item : { ...item, text: textPrefix(item.text, limit), textTruncated: true };
}

function overviewChatTitle(title: string | undefined) {
    return (title || 'Без названия').slice(0, 200).replace(/[\p{Cc}\p{Cs}]/gu, ' ');
}

function packOverviewPages(histories: readonly OverviewPage[]) {
    const pages = histories.map(history => ({ ...history, items: [] as OverviewPage['items'], complete: false }));
    let size = JSON.stringify(pages).length;
    const itemSize = (item: OverviewPage['items'][number]) => JSON.stringify(item).length;
    // Reserve room for the first two adjacent messages across chats, including
    // their identity and direction. Smaller histories leave room for their neighbors.
    const requiredSize = (depth: number, limit: number) => histories.reduce((total, history) =>
        history.items.slice(0, depth).reduce((sum, item, index) =>
            sum + itemSize(trimOverviewMessage(item, limit)) + Number(index > 0), total), size);
    // Long titles and attribution can consume the whole budget before a single
    // word fits. Prefer one usable excerpt per chat over pairs of empty strings.
    const depth = requiredSize(2, 16) <= PRIVATE_OVERVIEW_CHARS ? 2 : 1;
    let min = requiredSize(depth, 1000) <= PRIVATE_OVERVIEW_CHARS ? 1000 : 16;
    let max = 1000;
    while (min < max) {
        const limit = Math.ceil((min + max) / 2);
        if (requiredSize(depth, limit) <= PRIVATE_OVERVIEW_CHARS) min = limit;
        else max = limit - 1;
    }

    const deepest = Math.max(0, ...histories.map(history => history.items.length));
    for (let index = 0; index < deepest; index++) {
        for (const [chat, history] of histories.entries()) {
            const page = pages[chat];
            const message = history.items[index];
            if (!message || page.items.length !== index) continue;
            const item = index < depth ? trimOverviewMessage(message, min) : message;
            const added = itemSize(item) + Number(index > 0);
            if (size + added > PRIVATE_OVERVIEW_CHARS) continue;
            page.items.push(item);
            size += added;
        }
    }
    for (const [chat, page] of pages.entries()) {
        const history = histories[chat];
        page.complete = history.complete && page.items.length === history.items.length;
    }
    return pages;
}

export async function readTelegramPrivateOverview(args: Record<string, unknown>, signal: AbortSignal) {
    const range = conversationRange(args);
    const deadline = AbortSignal.timeout(PRIVATE_OVERVIEW_MS);
    const readSignal = AbortSignal.any([signal, deadline]);
    const found = new Set<string>();
    const histories: OverviewPage[] = [];
    const pending: DialogHistory[] = [];
    const unavailable = new Set<string>();
    let catalogueComplete = false;
    let textBudgetReached = false;
    let phase: 'catalogue' | 'history' = 'catalogue';
    let reason: 'catalogue_limit' | 'history_limit' | 'text_limit' | 'dialog_unavailable' | 'timeout' | 'source' | 'rate_limit' = 'history_limit';
    let attempts = 0;
    const since = Date.parse(range.since);

    async function read(client: TelegramClient, history: DialogHistory) {
        phase = 'history';
        attempts++;
        const { page, peer, next: cursor } = history;
        let batch: Awaited<ReturnType<typeof readTelegramHistoryPage>>;
        try {
            batch = await readTelegramHistoryPage(client, peer, page.chatId, range, PRIVATE_OVERVIEW_PAGE_ITEMS, cursor, readSignal);
        } catch (error) {
            if (!(error instanceof RPCError) || !UNAVAILABLE_DIALOG_ERRORS.has(error.errorMessage)) throw error;
            unavailable.add(page.chatId);
            return;
        }
        if (!batch.complete && (!batch.next || cursor && batch.next.messageId >= cursor.messageId)) throw Error('telegram_overview_invalid_page');
        if (!cursor) histories.push(page);
        page.items.push(...batch.items);
        page.complete = batch.complete;
        history.next = batch.next;
        if (batch.next) pending.push(history);
    }

    try {
        const client = await duringTelegramRead(readSignal, () => initTelegramClient({ preloadContacts: false }));
        if (!client) throw Error('Telegram недоступен');
        const dialogs = client.iterDialogs({ limit: CATALOG_LIMIT + 1, ignorePinned: false })[Symbol.asyncIterator]();
        let scanned = 0;
        // Read the first page as soon as a suitable dialog is found. If the
        // next catalog RPC fails, earlier messages are already available.
        while (true) {
            phase = 'catalogue';
            const next = await duringTelegramRead(readSignal, () => dialogs.next());
            if (next.done) {
                catalogueComplete = true;
                break;
            }
            const dialog = next.value;
            const latest = dialog.message?.date;
            if (latest && latest * 1000 < since) {
                if (!dialog.pinned) {
                    catalogueComplete = true;
                    break;
                }
            }
            if (++scanned > CATALOG_LIMIT) { reason = 'catalogue_limit'; break; }
            if (latest && latest * 1000 < since) continue;
            const entity = dialog.entity;
            if (!(entity instanceof Api.User) || telegramDialogScope(dialog) !== 'private' || dialog.id == null) continue;
            const chatId = String(dialog.id);
            if (found.has(chatId)) continue;
            found.add(chatId);
            if (attempts === PRIVATE_OVERVIEW_PAGES) break;
            const history = { peer: dialog.inputEntity ?? chatId,
                page: { ...range, chatId, chatTitle: overviewChatTitle(dialog.title), items: [], cursor: null, complete: false } };
            await read(client, history);
        }
        // Give every discovered dialog a first page before taking a second
        // one. Each continuation is queued at the tail.
        while (catalogueComplete && pending.length && attempts < PRIVATE_OVERVIEW_PAGES) {
            if (JSON.stringify(histories).length >= PRIVATE_OVERVIEW_CHARS) {
                textBudgetReached = true;
                break;
            }
            await read(client, pending.shift()!);
        }
    } catch (error) {
        signal.throwIfAborted();
        reason = deadline.aborted ? 'timeout' : error instanceof FloodWaitError ? 'rate_limit' : 'source';
    }
    signal.throwIfAborted();
    const pages = packOverviewPages(histories);
    const completed = pages.filter(page => page.complete).length;
    const truncated = pages.some(page => page.items.some(item => item.textTruncated));
    const complete = catalogueComplete && completed === found.size && !truncated && reason === 'history_limit';
    if (!complete && reason === 'history_limit') {
        if (textBudgetReached || pages.some((page, index) => page.items.length < histories[index].items.length)) reason = 'text_limit';
        else if (catalogueComplete && completed + unavailable.size === found.size) reason = unavailable.size ? 'dialog_unavailable' : 'text_limit';
    }
    return { ...range, pages, catalogueComplete, found: found.size, started: histories.length, completed,
        unavailable: unavailable.size, truncated, complete, ...(complete ? {} : { reason, phase }) };
}

export type TelegramPrivateOverview = Awaited<ReturnType<typeof readTelegramPrivateOverview>>;

export type TelegramPrivateOverviewSource = Omit<TelegramPrivateOverview, 'pages'> & {
    chats: Array<{ chatId: string; complete: boolean; messages: Array<{ messageId: number; textLength?: number }> }>;
};

/** Only source identities and coverage are needed between user turns. */
export function telegramPrivateOverviewSource({ pages, ...coverage }: TelegramPrivateOverview): TelegramPrivateOverviewSource {
    return { ...coverage, chats: pages.filter(page => page.items.length).map(({ chatId, complete, items }) => ({ chatId, complete,
        messages: items.map(item => ({ messageId: item.messageId, ...(item.textTruncated ? { textLength: item.text.length } : {}) })),
    })) };
}

/** Resolve the original source IDs in a single non-channel Telegram request. */
export async function rereadTelegramPrivateOverview(source: TelegramPrivateOverviewSource, signal: AbortSignal): Promise<TelegramPrivateOverview | undefined> {
    signal.throwIfAborted();
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(PRIVATE_OVERVIEW_MS)]);
    try {
        const { chats, ...coverage } = source;
        const range = conversationRange(coverage);
        const since = Date.parse(range.since), until = Date.parse(range.until);
        const ids = chats.flatMap(chat => chat.messages.map(item => item.messageId));
        if (!ids.length || chats.length > PRIVATE_OVERVIEW_PAGES || ids.length > PRIVATE_OVERVIEW_PAGES * PRIVATE_OVERVIEW_PAGE_ITEMS ||
            new Set(ids).size !== ids.length || new Set(chats.map(chat => chat.chatId)).size !== chats.length ||
            ids.some(id => !Number.isSafeInteger(id) || id <= 0 || id > 0x7fff_ffff) ||
            chats.some(chat => !/^\d{1,16}$/u.test(chat.chatId) || chat.chatId === '777000' || !chat.messages.length ||
                chat.messages.some(({ textLength }) => textLength !== undefined &&
                    (!Number.isSafeInteger(textLength) || textLength < 0 || textLength > 1000)))) return undefined;
        const client = await duringTelegramRead(readSignal, () => initTelegramClient({ preloadContacts: false }));
        if (!client) return undefined;
        const rows = await duringTelegramRead(readSignal, () => client.getMessages(undefined, { ids }));
        const byId = new Map(Array.from(rows).filter(row => row?.peerId instanceof Api.PeerUser).map(row => [row.id, row]));
        const pages: OverviewPage[] = [];
        for (const chat of chats) {
            const items: OverviewPage['items'] = [];
            let chatTitle = 'Без названия';
            for (const pointer of chat.messages) {
                const row = byId.get(pointer.messageId);
                if (!row || !(row.peerId instanceof Api.PeerUser) || String(row.peerId.userId) !== chat.chatId ||
                    !Number.isSafeInteger(row.date) || row.date * 1000 < since || row.date * 1000 >= until ||
                    !(row.chat instanceof Api.User) || String(row.chat.id) !== chat.chatId ||
                    telegramDialogScope({ id: chat.chatId, isUser: true, entity: row.chat }) !== 'private') return undefined;
                chatTitle = overviewChatTitle(utils.getDisplayName(row.chat));
                const item = historyMessage(row);
                items.push(pointer.textLength === undefined ? item : trimOverviewMessage(item, pointer.textLength));
            }
            pages.push({ ...range, chatId: chat.chatId, chatTitle, items, cursor: null, complete: chat.complete });
        }
        if (JSON.stringify(pages).length > PRIVATE_OVERVIEW_CHARS) return undefined;
        return { ...coverage, pages };
    } catch {
        signal.throwIfAborted();
        return undefined;
    }
}
