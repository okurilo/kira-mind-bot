import { createHash, randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { InlineKeyboard } from 'grammy';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import type { BotContext } from '../types';
import { type Reminder, getBotRef, getActiveReminderIds, ReminderStatus, restoreReminderAfterRestart } from '../reminder';
import { duringTelegramRead } from './telegramConversationHistory';
import { initTelegramClient } from './telegram';
import { scopedBotKey } from '../utils/botIdentity';
import { editStructured, esc, heading, paragraph, type RichBlock, sendStructured } from '../utils/richMessage';
import { formatDateTimeInTimeZone, getZonedDateKey, getZonedDateTimeParts, zonedDateTimeToDate } from '../utils/time';
import type { InboxGuardianItem } from './inboxGuardianScheduler';
import { ReminderRepository } from './ReminderRepository';
import { reminderService } from './ReminderService';

type Entry = Pick<InboxGuardianItem, 'chatId' | 'sourceMessageIds' | 'openAction' | 'suggestedAction' |
    'anchorId' | 'reviewedIds' | 'evidenceHash' | 'senderName' | 'observation' | 'kiraView' | 'urgency'> & {
    status: 'open' | 'done' | 'later' | 'returned' | 'dismissed' | 'reminded';
    lastDeferredCheck?: number;
    changedOn?: string;
    reviewOnly?: boolean;
    times?: number[];
    due?: number;
    reminderId?: string;
    sourceTime: number;
};
const REPORT_TTL = 30 * 86400000;
type InboxReport = { id: string; expires: number; messageId?: number; entries: Entry[] };

const key = (owner: number) => scopedBotKey(`inboxGuardian:reports:${owner}`);
async function reports(manager: EntityManager | typeof AppDataSource, owner: number, lock = true): Promise<InboxReport[]> {
    if (lock) await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key(owner)]);
    const row = await manager.getRepository(BotSettingEntity).findOneBy({ key: key(owner) });
    const data: InboxReport[] = JSON.parse(row?.value ?? '[]');
    return data.filter(report => report.expires > Date.now());
}

async function save(manager: EntityManager, owner: number, data: InboxReport[]) {
    await manager.getRepository(BotSettingEntity).upsert({ key: key(owner), value: JSON.stringify(data) }, ['key']);
}

export function inboxEvidence(messages: { id: number; text: string; isOwn?: boolean; isForwarded?: boolean }[], ids: number[]) {
    return createHash('sha256').update(JSON.stringify(ids.map(id => {
        const m = messages.find(item => item.id === id);
        return m && [id, !!m.isOwn, !!m.isForwarded, m.text];
    }))).digest('hex');
}

function fresh(entry: Entry) {
    const signal = AbortSignal.timeout(5000);
    return duringTelegramRead(signal, async () => {
        const client = await initTelegramClient({ preloadContacts: false });
        signal.throwIfAborted();
        if (!client) throw new Error('Inbox history unavailable');
        const messages = await client.getMessages(Number(entry.chatId), { limit: 12 });
        return !messages.some(m => m.message?.trim() && m.id > Math.max(...entry.reviewedIds)) &&
            inboxEvidence(messages.map(m => ({ id: m.id, text: m.message, isOwn: m.out, isForwarded: !!m.fwdFrom })), entry.reviewedIds) === entry.evidenceHash;
    });
}

// A missing receipt may mean a timeout or a crash after reserving the report.
// Keep the original keyboard usable until a later review actually replaces it.
function needsReview(report: InboxReport, entry: Entry) {
    return entry.status === 'later' || (entry.status === 'open' && !report.messageId &&
        getZonedDateKey(new Date(report.expires - REPORT_TTL)) !== getZonedDateKey(new Date()));
}

export async function freshDeferred() {
    const deferred = (await reports(AppDataSource, config.allowedUserId, false)).flatMap(r => r.entries.filter(e => needsReview(r, e)));
    deferred.sort((a, b) => (a.lastDeferredCheck ?? 0) - (b.lastDeferredCheck ?? 0));
    return new Map(await Promise.all(deferred.slice(0, 3).map(async e =>
        [e.chatId + ':' + e.evidenceHash, await fresh(e).catch(() => undefined)] as const)));
}

function overlaps(a: Entry, b: InboxGuardianItem | Entry) {
    return a.chatId === b.chatId && (a.anchorId && b.anchorId ? a.anchorId === b.anchorId :
        a.sourceMessageIds.some(id => b.sourceMessageIds.includes(id)));
}

export async function reserveInbox(manager: EntityManager, items: InboxGuardianItem[], deferred: Awaited<ReturnType<typeof freshDeferred>>) {
    const owner = config.allowedUserId;
    const history = await reports(manager, owner);
    const previous = history.flatMap(r => r.entries);
    const pending = new Set(history.flatMap(r => r.entries.filter(e => needsReview(r, e))));
    const entries: Entry[] = [];
    const changed: Entry[] = [];
    const today = getZonedDateKey(new Date());
    for (const e of previous) {
        if (!pending.has(e) || entries.length >= 3) continue;
        const hash = e.chatId + ':' + e.evidenceHash;
        if (deferred.has(hash)) e.lastDeferredCheck = Date.now();
        const valid = deferred.get(hash);
        // A changed thread invalidates the old advice, not the user's deferral.
        // Consume it only when a verified replacement has a slot in this report.
        if (valid === undefined) continue;
        if (!valid) {
            if (e.openAction) {
                e.changedOn ??= today;
                if (e.changedOn !== today) changed.push(e);
            }
            continue;
        }
        e.status = 'returned';
        entries.push({ ...e, status: 'open', changedOn: undefined, reviewOnly: false });
    }
    // Give the normal review a chance to replace a changed task first.
    // On a later day, surface only a neutral check, never the outdated action.
    for (const e of changed) {
        if (entries.length >= 3) break;
        if (items.some(item => item.openAction && overlaps(e, item)) || entries.some(other => overlaps(other, e))) continue;
        e.status = 'returned';
        entries.push({ ...e, status: 'open', reviewOnly: true });
    }
    for (const item of items) {
        if (entries.length >= 3) break;
        if (entries.some(e => overlaps(e, item))) continue;
        const matching = previous.filter(e => e.status !== 'returned' && overlaps(e, item));
        if (matching.some(e => (!pending.has(e) && !(e.reviewOnly && e.status === 'open')) || (e.openAction && !item.openAction))) continue;
        for (const e of matching) e.status = 'returned';
        const { chatId, sourceMessageIds, senderName, observation, kiraView, suggestedAction, openAction, urgency } = item;
        entries.push({ chatId, sourceMessageIds, anchorId: item.anchorId, evidenceHash: item.evidenceHash,
            reviewedIds: item.reviewedIds, senderName: senderName.slice(0, 80), observation, kiraView,
            suggestedAction, openAction, urgency, sourceTime: item.lastIncomingAt.getTime(), status: 'open',
            lastDeferredCheck: matching.length ? Date.now() : undefined });
    }
    entries.sort((a, b) => Number(!!b.openAction) - Number(!!a.openAction));
    const report: InboxReport | undefined = entries.length ? { id: randomUUID(), expires: Date.now() + REPORT_TTL, entries } : undefined;
    await save(manager, owner, report ? [...history, report] : history);
    return report;
}

function local(ms: number) {
    return formatDateTimeInTimeZone(new Date(ms), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function card(report: InboxReport) {
    const blocks: RichBlock[] = [heading('🛡️ Вечерний Inbox Guardian', 3)];
    const keyboard = new InlineKeyboard();
    const status = { open: '', done: 'Закрыто', later: 'До следующего обзора', returned: 'Перенесено',
        dismissed: 'Отклонено', reminded: 'Напоминание' };
    report.entries.forEach((entry, i) => {
        if (!i || !!report.entries[i - 1].openAction !== !!entry.openAction) {
            blocks.push(heading(entry.openAction ? 'Требует внимания' : 'Мои мысли', 4));
        }
        const label = entry.status === 'open' ? local(entry.sourceTime) : status[entry.status] + (entry.due ? ' · ' + local(entry.due) : '');
        const prefix = `${i + 1}. `;
        if (entry.reviewOnly) {
            blocks.push(paragraph(`<b>${prefix}${esc(entry.senderName)}</b> · ${label}\nПереписка изменилась. Проверь актуальность дела в чате.`));
            if (entry.status === 'open') keyboard.text(prefix + 'Закрыть', `ig:${report.id}:${i}:done`).row();
            return;
        }
        const action = entry.openAction ?? entry.suggestedAction;
        blocks.push(paragraph(`<b>${prefix}${esc(entry.senderName)}</b> · ${label}${entry.urgency === 'high' ? ' 🔴' : ''}\n` +
            `${esc(entry.observation)}\n${esc(entry.kiraView)}\n<i>${entry.openAction ? 'Осталось' : 'Предлагаю'}</i> — ${esc(action)}`));
        if (entry.status !== 'open') return;
        const button = (text: string, op: string) => keyboard.text(prefix + text, `ig:${report.id}:${i}:${op}`);
        if (entry.times) {
            for (const ms of entry.times) button(local(ms), String(ms));
            button('Назад', 'back');
        } else {
            if (entry.openAction) button('Закрыть', 'done');
            if (entry.openAction) button('Отложить', 'later');
            button('Напомнить', 'time');
            if (!entry.openAction) button('Не нужно', 'dismissed');
        }
        keyboard.row();
    });
    return { blocks, replyMarkup: { inline_keyboard: keyboard.inline_keyboard.filter(row => row.length) } };
}

export async function sendInbox(api: BotContext['api'] | undefined, report: InboxReport,
    reservation?: { key: string; dateKey: string }) {
    // Retrying a permanent refusal (e.g. a blocked bot) would rerun paid analysis every poll.
    let retryAfter: number | undefined = api ? undefined : 0;
    const owner = config.allowedUserId;
    const { blocks, replyMarkup } = card(report);
    const sent = api && await sendStructured(api, owner, blocks, { replyMarkup, preferText: true, fallbackOnlyOnRejection: true })
        .catch(error => {
            if (error?.error_code >= 400 && error.error_code < 500) {
                if (error.error_code === 429) retryAfter = Number(error.parameters?.retry_after) || 0;
                return false;
            }
            throw error;
        }) as { message_id: number } | false;
    if (api && sent !== false && !sent?.message_id) throw new Error('Inbox delivery not confirmed');
    await AppDataSource.transaction(async manager => {
        // Match the scheduler's lock order. Never release the daily reservation
        // after an ambiguous transport failure, or after a new day has started.
        if (retryAfter !== undefined && reservation) await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [reservation.key]);
        const history = await reports(manager, owner);
        const stored = history.find(r => r.id === report.id);
        if (!stored) throw new Error('Missing Inbox report');
        if (sent) stored.messageId = sent.message_id;
        else if (!stored.messageId) {
            stored.entries = stored.entries.filter(e => e.lastDeferredCheck).map(e => ({ ...e, status: 'later' }));
            if (retryAfter !== undefined && reservation) {
                const settings = manager.getRepository(BotSettingEntity);
                const { key, dateKey } = reservation;
                if ((await settings.findOneBy({ key }))?.value === dateKey) {
                    const retryAt = Date.now() + Math.max(0, retryAfter) * 1000;
                    await settings.upsert({ key, value: 'retry:' + retryAt }, ['key']);
                }
            }
        }
        await save(manager, owner, history);
    });
    if (!sent) throw new Error('Inbox not delivered');
}

export async function handleInboxCallback(ctx: BotContext, data: string): Promise<boolean> {
    if (!data.startsWith('ig:')) return false;
    const owner = config.allowedUserId;
    const message = ctx.callbackQuery?.message;
    const match = /^ig:([a-f0-9-]{36}):([0-2]):(done|later|dismissed|time|back|\d{13})$/.exec(data);
    let acknowledged = false;
    const answer = (text: string) => { acknowledged = true; return ctx.answerCallbackQuery({ text }).catch(() => {}); };
    try {
        if (!match || ctx.from?.id !== owner || ctx.chat?.type !== 'private' || ctx.chat.id !== owner || !message?.message_id) return true;
        const [, id, index, op] = match;
        const candidate = /^\d+$/.test(op) && (await reports(AppDataSource, owner, false))
            .find(r => r.id === id && r.messageId === message.message_id)?.entries[Number(index)];
        const verified = candidate && candidate.times?.includes(Number(op)) && Number(op) > Date.now() && await fresh(candidate);
        const result = await AppDataSource.transaction(async manager => {
            const history = await reports(manager, owner);
            const report = history.find(r => r.id === id);
            // Recover only from the bot's original keyboard if Telegram delivered but its receipt was lost.
            if (report && !report.messageId && 'from' in message && message.from?.id === ctx.me.id && !message.forward_origin &&
                message.reply_markup?.inline_keyboard.flat().some(b => 'callback_data' in b && b.callback_data === data)) {
                report.messageId = message.message_id;
            }
            if (report?.messageId !== message.message_id) return;
            const entry = report.entries[Number(index)];
            if (!entry) return;
            if (entry.status !== 'open') return { notice: 'Уже обработано', recover: entry.reminderId };
            if (entry.reviewOnly && op !== 'done') return { notice: 'Проверь актуальность дела в чате' };
            let reminder: Reminder | undefined;
            let response = 'Готово';
            if (entry.times) {
                if (op === 'back') delete entry.times;
                else if (entry.times.includes(Number(op))) {
                    delete entry.times;
                    if (Number(op) <= Date.now()) response = 'Время прошло. Выбери заново';
                    else if (!verified) response = 'Переписка изменилась. Проверь договорённость';
                    else {
                        const text = `${entry.senderName} — ${entry.openAction ?? entry.suggestedAction}`;
                        reminder = reminderService.prepareReminder(ctx, { id: randomUUID(), text, dueDate: new Date(Number(op)) });
                        await ReminderRepository.insert(manager, reminder);
                        entry.status = 'reminded';
                        entry.due = Number(op);
                        entry.reminderId = reminder.id;
                        response = 'Напоминание на ' + local(entry.due);
                    }
                } else return { notice: 'Выбери время' };
            } else if (op === 'time') {
                const { year, month, day } = getZonedDateTimeParts(new Date());
                entry.times = [1, 7].map(n => zonedDateTimeToDate(year, month, day + n, 10, 0).getTime());
                response = 'Когда напомнить?';
            } else if (entry.openAction && (op === 'done' || op === 'later')) entry.status = op;
            else if (!entry.openAction && op === 'dismissed') entry.status = op;
            else return { notice: 'Кнопки обновлены' };
            await save(manager, owner, history);
            return { notice: response, reminder };
        });
        if (!result) return true;
        const ack = answer(result.notice);
        if (result.reminder) void reminderService.publishReminder(ctx, result.reminder).catch(() => console.warn('[inbox-guardian] reminder sync failed'));
        if (result.recover && getBotRef()) {
            const saved = await ReminderRepository.findById(result.recover);
            if (saved?.chatId === owner && saved.status === ReminderStatus.Pending && !getActiveReminderIds().includes(saved.id))
                restoreReminderAfterRestart(getBotRef()!, saved);
        }
        await ack;
        const latest = (await reports(AppDataSource, owner, false)).find(r => r.id === id);
        if (!latest) return true;
        const { blocks, replyMarkup } = card(latest);
        await editStructured(ctx.api, owner, message.message_id, blocks, { replyMarkup, preferText: true });
    } catch {
        if (!acknowledged) await answer('Не удалось сохранить. Попробуй ещё раз');
        console.warn('[inbox-guardian] callback failed');
    } finally {
        if (!acknowledged) await answer('Этот пункт недоступен');
    }
    return true;
}
