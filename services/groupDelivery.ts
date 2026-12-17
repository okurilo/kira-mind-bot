import { createHash } from 'node:crypto';
import { Bot, InlineKeyboard } from 'grammy';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import type { BotContext } from '../types';
import { deliveryKey } from './groupPreferences';
import { blockquote, esc, footer, heading, RichBlock, sendStructured } from '../utils/richMessage';
import { getZonedDateKey, getZonedDateTimeParts } from '../utils/time';

export interface GroupEvent {
    id: number;
    title: string;
    groupName: string;
    groupId?: number;
    epoch?: number;
    signals?: string[];
    messageId: number;
    at: number;
    text: string;
    reason: string;
    priority: 'urgent' | 'important' | 'evening';
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BATCH_SIZE = 3; // Up to 700 chars of summary + 180 of explanation per entry.
const labels = { urgent: 'Срочно из групп', important: 'Важное из групп', evening: 'Вечерний обзор групп' };
interface Queue {
    pending: GroupEvent[];
    seen: { token: string; at: number; signals?: string[] }[];
    lastSent?: number;
    lastImportant?: number;
    lastEvening?: number;
    retryAfter?: number;
}

function token(event: GroupEvent): string {
    return createHash('sha256').update(`${event.id}:${event.messageId}`).digest('hex').slice(0, 16);
}

// Claim under a per-owner transaction lock. Never hold the connection while calling Telegram.
async function update<T>(owner: number, mutate: (queue: Queue) => T): Promise<T> {
    const key = deliveryKey(owner);
    return AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
        const repo = manager.getRepository(BotSettingEntity);
        const row = await repo.findOneBy({ key });
        const queue: Queue = row ? JSON.parse(row.value) : { pending: [], seen: [] };
        const before = JSON.stringify(queue);
        const result = mutate(queue);
        const value = JSON.stringify(queue);
        if (value !== before) await repo.upsert({ key, value }, ['key']);
        return result;
    });
}

export async function enqueueGroupEvent(owner: number, event: GroupEvent): Promise<void> {
    await update(owner, queue => {
        const id = token(event);
        if (queue.seen.some(item => item.token === id) || queue.pending.some(item => token(item) === id)) return;
        queue.pending.push(event);
        queue.pending = queue.pending.slice(-128);
        queue.seen.push({ token: id, at: event.at, signals: event.signals });
        queue.seen = queue.seen.slice(-512);
    });
}

function quietHour(hour: number): boolean {
    const { kiraLifeProactiveQuietHoursEnabled: enabled, kiraLifeProactiveQuietHourStart: start,
        kiraLifeProactiveQuietHourEnd: end } = config;
    return enabled && (start < end ? hour >= start && hour < end : hour >= start || hour < end);
}

function claim(queue: Queue, now: number, quiet: boolean, hour: number, liveIds?: ReadonlySet<number>): GroupEvent[] {
    queue.pending = queue.pending.filter(event => now - event.at < 48 * HOUR);
    queue.seen = queue.seen.filter(item => now - item.at < 48 * HOUR);
    const elapsed = now - (queue.lastSent ?? -Infinity);
    if (elapsed < 5 * MINUTE || now < (queue.retryAfter ?? 0)) return [];
    const due = queue.pending.filter(event => event.at <= now);
    // A live update has fresh membership and size information for its own peers only.
    let batch = due.filter(event => event.priority === 'urgent' && (!liveIds || liveIds.has(event.id)));
    if (!liveIds && !batch.length && !quiet && elapsed >= 15 * MINUTE) {
        // A digest may span several Telegram messages. Drain only the original
        // snapshot in subsequent polls; new arrivals wait for the next window.
        if (hour >= config.inboxGuardianHour) {
            const cutoff = queue.lastEvening && getZonedDateKey(new Date(queue.lastEvening)) === getZonedDateKey(new Date(now))
                ? queue.lastEvening : now;
            batch = due.filter(event => event.priority === 'evening' && event.at <= cutoff);
            if (batch.length) queue.lastEvening = cutoff;
        }
        if (!batch.length) {
            const important = due.filter(event => event.priority === 'important');
            const cutoff = queue.lastImportant ?? -Infinity;
            if (now - cutoff >= 2 * HOUR && important.some(event => now - event.at >= 2 * HOUR)) {
                batch = important;
                queue.lastImportant = now;
            } else {
                batch = important.filter(event => event.at <= cutoff);
            }
        }
    }
    if (!batch.length) return [];
    const selected = batch.slice(0, BATCH_SIZE);
    queue.pending = queue.pending.filter(event => !selected.includes(event));
    queue.lastSent = now;
    return selected;
}

export async function flushGroupEvents(bot: Bot<BotContext>, owner: number, now: number,
    allowed: (event: GroupEvent) => Promise<boolean>, current: () => boolean = () => true,
    liveIds?: ReadonlySet<number>): Promise<void> {
    const { hour } = getZonedDateTimeParts(new Date(now));
    const quiet = quietHour(hour);
    const batch = await update(owner, queue => claim(queue, now, quiet, hour, liveIds));
    if (!batch.length) return;
    let attempted = false;
    try {
        const approved: GroupEvent[] = [];
        for (const event of batch) if (await allowed(event)) approved.push(event);
        if (!approved.length || owner !== config.allowedUserId || !current()) return;
        const blocks: RichBlock[] = [heading(labels[approved[0].priority], 2)];
        const keyboard = new InlineKeyboard();
        approved.forEach((event, index) => {
            const number = index + 1;
            const key = `${event.id}:${token(event)}`;
            blocks.push(heading(`${number}. ${esc(event.groupName.slice(0, 80))} · ${esc(event.title.slice(0, 100))}`, 3),
                blockquote(esc(event.text.slice(0, 700))), footer(esc(event.reason.slice(0, 180))));
            const prefix = approved.length > 1 ? `${number}. ` : '';
            keyboard.text(`${prefix}👍 Полезно`, `cg:fb:up:${key}`).text('👎 Неинтересно', `cg:fb:down:${key}`)
                .text('🔕 Не следить', `cg:fb:mute:${key}`).row();
        });
        attempted = true;
        await sendStructured(bot.api, owner, blocks, {
            fallbackOnlyOnRejection: true, replyMarkup: keyboard, disableNotification: quiet,
        });
    } catch (error) {
        // Telegram may have delivered an ambiguous transport failure. Only retry a
        // pre-send failure or an explicit rate limit, and re-check consent then.
        const api = error as { error_code?: number; parameters?: { retry_after?: number } };
        if (!attempted || api?.error_code === 429) {
            await update(owner, queue => {
                queue.pending.unshift(...batch);
                queue.retryAfter = now + Math.max(60, api?.parameters?.retry_after ?? 0) * 1000;
                if (queue.lastSent === now) delete queue.lastSent;
                if (batch[0].priority === 'important' && queue.lastImportant === now) delete queue.lastImportant;
                if (batch[0].priority === 'evening' && queue.lastEvening === now) delete queue.lastEvening;
            });
        }
        throw error;
    }
}
