import { Bot, InlineKeyboard } from 'grammy';
import { config } from '../config';
import { REMINDER_EXPIRY_TIME, USER_TIMEZONE } from '../constants';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import type { Reminder } from '../reminder';
import { ReminderRegistry } from '../stores/ReminderRegistry';
import type { BotContext } from '../types';
import { ReminderStatus } from '../types/reminderTypes';
import { getZonedDateKey, getZonedDateTimeParts } from '../utils/time';
import { scopedBotKey } from '../utils/botIdentity';
import { esc, heading, list, paragraph, sendStructured } from '../utils/richMessage';
import { isValidRuntimeOwnerId } from '../utils/runtimeIdentity';
import { isBackgroundFeatureEnabled } from './backgroundFeatureService';
import { ReminderRepository } from './ReminderRepository';
import type { queueUiNotification } from './uiNotifications';

const DAY = 24 * 60 * 60_000;
const LIMIT = 3;

// Read current data first. Only a non-empty, deliverable batch consumes the day.
// Keep other repository calls outside the transaction to avoid exhausting the tenant pool.
async function prepareDigest(owner: number, now: Date, day: string, ids: string[]) {
    const key = scopedBotKey(`overdue-reminders:v1:${owner}`);
    const row = await AppDataSource.getRepository(BotSettingEntity).findOneBy({ key });
    const previous = row && JSON.parse(row.value);
    if (previous?.day >= day || previous?.retryAfter > now.getTime()) return;
    const start = (ids.indexOf(previous?.last) + 1) % ids.length;
    const ordered = [...ids.slice(start), ...ids.slice(0, start)];
    const registry = ReminderRegistry.getInstance();
    const stillEligible = (r: Reminder) => {
        const live = registry.get(r.id);
        return live && eligibleForOverdueDigest(live, owner, now.getTime()) && +live.dueDate === +r.dueDate;
    };
    const candidates: Reminder[] = [];
    for (let i = 0; i < ordered.length; i += LIMIT) {
        const chunk = await Promise.all(ordered.slice(i, i + LIMIT).map(id => ReminderRepository.findById(id)));
        for (const r of chunk) {
            if (r && eligibleForOverdueDigest(r, owner, now.getTime())) candidates.push(r);
        }
        if (candidates.filter(stillEligible).length >= LIMIT) break;
    }
    if (!candidates.length || !await isBackgroundFeatureEnabled('overdueReminders')) return;

    return AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const settings = manager.getRepository(BotSettingEntity);
        const current = await settings.findOneBy({ key });
        if (current?.value !== row?.value) return; // A concurrent poll already advanced the cursor.
        const batch = candidates.filter(stillEligible).slice(0, LIMIT);
        if (!batch.length) return;
        const lines = batch.map(reminder => {
            const due = reminder.dueDate.toLocaleDateString('ru-RU', { timeZone: USER_TIMEZONE, day: 'numeric', month: 'short' });
            const text = (reminder.displayText || reminder.text).replace(/\s+/g, ' ').trim();
            const chars = Array.from(text);
            return `${due} · ${chars.length > 180 ? chars.slice(0, 179).join('') + '…' : text}`;
        });
        const value = JSON.stringify({ day, last: batch[batch.length - 1].id });
        await settings.upsert({ key, value }, ['key']);
        return { lines, key, value, previous };
    });
}

export function eligibleForOverdueDigest(r: Reminder, owner: number, now: number): boolean {
    // Recurring reminders already have a separate scheduled successor.
    return r.chatId === owner && r.status === ReminderStatus.Expired && !r.recurrence
        && new Date(r.dueDate).getTime() + REMINDER_EXPIRY_TIME + DAY <= now;
}

export async function runOverdueReminderDigest(bot: Bot<BotContext>, notify: typeof queueUiNotification, now = new Date()): Promise<boolean> {
    const owner = config.allowedUserId;
    if (!isValidRuntimeOwnerId(owner)) return false;
    const { hour } = getZonedDateTimeParts(now);
    if (hour < 10 || hour >= 20 || !await isBackgroundFeatureEnabled('overdueReminders')) return false;
    const day = getZonedDateKey(now);
    const registry = ReminderRegistry.getInstance();
    const ids = registry.getActiveByChatId(owner)
        .filter(r => eligibleForOverdueDigest(r, owner, now.getTime()))
        .map(r => r.id);
    if (!ids.length) return false;
    const digest = await prepareDigest(owner, now, day, ids);
    if (!digest) return false;
    const { lines, key, value, previous } = digest;

    const title = '⏳ Просроченные напоминания';
    const prompt = 'Что уже можно закрыть, а что перенесём?';
    const keyboard = new InlineKeyboard().text('Открыть личные напоминания', `reminder_chat_${owner}`);
    try {
        await sendStructured(bot.api as any, owner, [
            heading(title, 3), list(lines.map(esc)), paragraph(prompt),
        ], { replyMarkup: keyboard, fallbackOnlyOnRejection: true });
    } catch (error) {
        // Only a definitive rate limit can release the reservation. An ambiguous timeout may have delivered.
        const api = error as { error_code?: number; parameters?: { retry_after?: number } };
        if (api?.error_code === 429) {
            const retryAfter = now.getTime() + Math.max(60, api.parameters?.retry_after ?? 0) * 1000;
            await AppDataSource.transaction(async manager => {
                await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
                const settings = manager.getRepository(BotSettingEntity);
                if ((await settings.findOneBy({ key }))?.value !== value) return;
                await settings.upsert({ key, value: JSON.stringify({ ...previous, retryAfter }) }, ['key']);
            });
        }
        throw error;
    }
    notify(owner, [title, ...lines, prompt].join('\n'), `overdue:${day}`);
    return true;
}

export function startOverdueReminderScheduler(bot: Bot<BotContext>, notify: typeof queueUiNotification): void {
    const tick = () => runOverdueReminderDigest(bot, notify).catch(() => console.error('[reminder] overdue digest failed'));
    void tick();
    setInterval(tick, 15 * 60_000).unref();
}
