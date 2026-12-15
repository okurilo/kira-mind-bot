import { addAbortListener } from 'node:events';
import { Api } from 'telegram';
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
async function duringTelegramRead<T>(signal: AbortSignal | undefined, read: () => Promise<T>): Promise<T> {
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
    const since = Date.parse(range.since);
    const until = Date.parse(range.until);
    checkSignal(signal);
    const client = await duringTelegramRead(signal, initTelegramClient);
    if (!client) throw Error('Telegram недоступен');
    checkSignal(signal);
    const messages = await duringTelegramRead(signal, () => client.getMessages(chatId, { limit: limit + 1,
        ...(cursor ? { offsetId: cursor.messageId } : { offsetDate: Math.ceil(until / 1000) }) }));
    checkSignal(signal);
    const items: Array<Record<string, unknown>> = [];
    let last: any; let reachedStart = false; let chars = 0; let consumed = 0;
    let previousId = cursor?.messageId ?? Infinity;
    for (const message of Array.from(messages).slice(0, limit)) {
        const m = message as any;
        const ms = (m.date || 0) * 1000;
        if (ms < since) { reachedStart = true; break; }
        if (!Number.isSafeInteger(m.id) || m.id <= 0 || options?.fullText && m.id >= previousId) throw Error('Некорректный ID сообщения');
        if (ms >= until) { last = m; consumed++; previousId = m.id; continue; }
        const original = String(m.message ?? '');
        const item = { messageId: m.id, at: new Date(ms).toISOString(), isOwn: Boolean(m.out),
            senderId: m.fromId?.userId != null ? String(m.fromId.userId) : undefined,
            isForwarded: Boolean(m.fwdFrom), ...(m.fwdFrom ? { forwardSource: getGramJsForwardSource(m.fwdFrom) } : {}),
            text: options?.fullText ? original : original.slice(0, 1000), ...(!options?.fullText && original.length > 1000 ? { textTruncated: true } : {}),
            ...(m.media ? { mediaType: String(m.media.className ?? 'media').slice(0, 80) } : {}),
            ...(m.replyTo?.replyToMsgId ? { replyToMessageId: m.replyTo.replyToMsgId } : {}) };
        const size = JSON.stringify(item).length;
        if (!options?.fullText && items.length && chars + size > 7000) break;
        items.push(item); chars += size; last = m; consumed++; previousId = m.id;
    }
    // The first unconsumed message can already establish the lower boundary.
    const nextDate = messages[consumed]?.date;
    const nextBeforeStart = typeof nextDate === 'number' && nextDate > 0 && nextDate * 1000 < since;
    const more = !reachedStart && !nextBeforeStart && messages.length > consumed;
    const nextCursor = more && last ? encode({ ...range, kind: 'history', peer: chatId, messageId: last.id, date: last.date }) : undefined;
    return { ...range, chatId, items, cursor: args.cursor ?? null, complete: !more, ...(nextCursor ? { nextCursor } : {}) };
}

const PRIVATE_OVERVIEW_PAGES = 12;
const PRIVATE_OVERVIEW_CHARS = 9_000;
const PRIVATE_OVERVIEW_MS = 35_000;
const UNAVAILABLE_DIALOG_ERRORS = new Set(['PEER_ID_INVALID', 'CHANNEL_PRIVATE']);

type OverviewPage = Awaited<ReturnType<typeof readTelegramConversation>> & { chatTitle: string };

export async function readTelegramPrivateOverview(args: Record<string, unknown>, signal: AbortSignal) {
    const range = conversationRange(args);
    const deadline = AbortSignal.timeout(PRIVATE_OVERVIEW_MS);
    const readSignal = AbortSignal.any([signal, deadline]);
    const pages: OverviewPage[] = [];
    const found = new Set<string>();
    const started = new Set<string>();
    const completed = new Set<string>();
    const pending: OverviewPage[] = [];
    const unavailable = new Set<string>();
    let catalogueComplete = false;
    let phase: 'catalogue' | 'history' = 'catalogue';
    let reason: 'catalogue_limit' | 'history_limit' | 'timeout' | 'source' | 'rate_limit' = 'history_limit';
    let chars = 0;
    let attempts = 0;
    const since = Date.parse(range.since);

    async function read(chatId: string, chatTitle: string, cursor?: string) {
        phase = 'history';
        attempts++;
        let history: Awaited<ReturnType<typeof readTelegramConversation>>;
        try {
            history = await readTelegramConversation({ ...range, chatId, cursor, limit: cursor ? 5 : 1 }, readSignal);
        } catch (error) {
            if (!(error instanceof RPCError) || !UNAVAILABLE_DIALOG_ERRORS.has(error.errorMessage)) throw error;
            unavailable.add(chatId);
            return true;
        }
        const page = { ...history, chatTitle };
        if (!page.complete && (!page.nextCursor || page.nextCursor === cursor)) throw Error('telegram_overview_invalid_page');
        let size = JSON.stringify(page).length + 1;
        const fits = chars + size <= PRIVATE_OVERVIEW_CHARS;
        if (!fits) {
            page.complete = false;
            delete page.nextCursor;
            while (page.items.length && chars + size > PRIVATE_OVERVIEW_CHARS) {
                page.items.pop();
                size = JSON.stringify(page).length + 1;
            }
            if (!page.items.length) return false;
        }
        chars += size;
        pages.push(page);
        started.add(chatId);
        if (page.complete) completed.add(chatId);
        else if (fits) pending.push(page);
        return fits;
    }

    try {
        const client = await duringTelegramRead(readSignal, initTelegramClient);
        if (!client) throw Error('Telegram недоступен');
        const dialogs = client.iterDialogs({ limit: CATALOG_LIMIT + 1, ignorePinned: false })[Symbol.asyncIterator]();
        let scanned = 0;
        // Read the first page as soon as a suitable dialog is found. If the
        // next catalog RPC fails, earlier messages are already available.
        while (attempts < PRIVATE_OVERVIEW_PAGES) {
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
            if (!await read(chatId, String(dialog.title || 'Без названия').slice(0, 200))) break;
        }
        // Give every discovered dialog a first page before taking a second
        // one. Each continuation is queued at the tail.
        while (catalogueComplete && pending.length && attempts < PRIVATE_OVERVIEW_PAGES) {
            const page = pending.shift()!;
            if (!await read(page.chatId, page.chatTitle, page.nextCursor)) break;
        }
    } catch (error) {
        signal.throwIfAborted();
        reason = deadline.aborted ? 'timeout' : error instanceof FloodWaitError ? 'rate_limit' : 'source';
    }
    const truncated = pages.some(page => page.items.some(item => item.textTruncated));
    const complete = catalogueComplete && completed.size === found.size && !truncated && reason === 'history_limit';
    const allHistoriesChecked = catalogueComplete && completed.size + unavailable.size === found.size;
    const stopReason = reason === 'history_limit' && allHistoriesChecked
        ? unavailable.size ? 'dialog_unavailable' : 'text_limit' : reason;
    return { ...range, pages, catalogueComplete, found: found.size, started: started.size, completed: completed.size,
        unavailable: unavailable.size, truncated, complete, ...(complete ? {} : { reason: stopReason, phase }) };
}

export type TelegramPrivateOverview = Awaited<ReturnType<typeof readTelegramPrivateOverview>>;
