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

// Reserve before transport. A restart after an ambiguous send must not replay the digest.
async function reserve(owner: number, day: string, ids: string[]): Promise<string[]> {
    const key = scopedBotKey(`overdue-reminders:v1:${owner}`);
    return AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const settings = manager.getRepository(BotSettingEntity);
        const row = await settings.findOneBy({ key });
        const previous = row && JSON.parse(row.value);
        if (previous?.day >= day) return [];
        const start = (ids.indexOf(previous?.last) + 1) % ids.length;
        const batch = [...ids.slice(start), ...ids.slice(0, start)].slice(0, LIMIT);
        await settings.upsert({ key, value: JSON.stringify({ day, last: batch[batch.length - 1] }) }, ['key']);
        return batch;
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
    const batch = await reserve(owner, day, ids);
    if (!batch.length) return false;

    const current = await Promise.all(batch.map(id => ReminderRepository.findById(id)));
    if (!await isBackgroundFeatureEnabled('overdueReminders')) return false;
    const lines: string[] = [];
    for (const reminder of current) {
        if (!reminder || !eligibleForOverdueDigest(reminder, owner, now.getTime())) continue;
        const live = registry.get(reminder.id);
        if (!live || !eligibleForOverdueDigest(live, owner, now.getTime()) || +live.dueDate !== +reminder.dueDate) continue;
        const due = reminder.dueDate.toLocaleDateString('ru-RU', { timeZone: USER_TIMEZONE, day: 'numeric', month: 'short' });
        const text = (reminder.displayText || reminder.text).replace(/\s+/g, ' ').trim();
        const chars = Array.from(text);
        lines.push(`${due} · ${chars.length > 180 ? chars.slice(0, 179).join('') + '…' : text}`);
    }
    if (!lines.length) return false;

    const title = '⏳ Просроченные напоминания';
    const prompt = 'Что уже можно закрыть, а что перенесём?';
    const keyboard = new InlineKeyboard().text('Открыть личные напоминания', `reminder_chat_${owner}`);
    await sendStructured(bot.api as any, owner, [
        heading(title, 3), list(lines.map(esc)), paragraph(prompt),
    ], { replyMarkup: keyboard });
    notify(owner, [title, ...lines, prompt].join('\n'), `overdue:${day}`);
    return true;
}

export function startOverdueReminderScheduler(bot: Bot<BotContext>, notify: typeof queueUiNotification): void {
    const tick = () => runOverdueReminderDigest(bot, notify).catch(() => console.error('[reminder] overdue digest failed'));
    void tick();
    setInterval(tick, 15 * 60_000).unref();
}
