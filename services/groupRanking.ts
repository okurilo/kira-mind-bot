import { preferenceBoost, preferenceSignals } from './groupPreferences';
import { Between, In } from 'typeorm';
import type { TrackedMessage } from '../agents/trackingAnalysisAgent';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { PersonIdentityEntity } from '../entity/PersonIdentityEntity';
import { ReminderEntity } from '../entity/ReminderEntity';
import { ReminderStatus } from '../types/reminderTypes';
import { getActiveBotProfile, scopedBotKey } from '../utils/botIdentity';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import type { GroupSummarySettings } from './groupSummarySettings';

const DAY = 86_400_000;
const dayOf = (ms: number) => Math.floor(ms / DAY);
const validGroup = (id: number) => Number.isSafeInteger(id) && id < 0;
const words = (value: string) => value.toLowerCase().match(/[\p{L}]{5,}/gu) ?? [];
const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/gu, ' ');

type Dialog = {
    id?: unknown; title?: string; name?: string; isUser?: boolean; isGroup?: boolean; isChannel?: boolean;
    entity?: unknown; pinned?: boolean; archived?: boolean; date?: number; unreadMentionsCount?: number; unreadCount?: number;
    message?: { date?: number; out?: boolean; mentioned?: boolean; senderId?: unknown };
};
type Activity = { id: number; day: number; own: boolean; addressed: boolean };
type Recommendation = { id: number; title: string; score: number; reason: string; category: string };

// One row per owner, one observation per group/day. Never persist text, titles or sender identities.
async function history(owner: number, now: number, samples: Activity[]): Promise<Activity[]> {
    if (!AppDataSource.isInitialized) return [];
    const key = scopedBotKey(`group-summary:activity:${owner}`);
    const today = dayOf(now);
    try {
        return await AppDataSource.transaction(async manager => {
            if (samples.length) await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
            const repo = manager.getRepository(BotSettingEntity);
            const row = await repo.findOneBy({ key });
            const previous: Activity[] = row ? JSON.parse(row.value) : [];
            const entries = new Map<string, Activity>();
            for (const sample of [...previous, ...samples]) {
                const { id, day, own, addressed } = sample;
                if (!validGroup(id) || !Number.isInteger(day) || day > today || day <= today - 28) continue;
                const index = `${id}:${day}`;
                const before = entries.get(index);
                entries.set(index, { id, day, own: !!(own || before?.own), addressed: !!(addressed || before?.addressed) });
            }
            const result = [...entries.values()].sort((a,b) => b.day - a.day).slice(0, 2048);
            const value = JSON.stringify(result);
            if (samples.length && value !== row?.value) await repo.upsert({ key, value }, ['key']);
            return result;
        });
    } catch {
        // A statistics outage must not block delivery or broaden eligibility.
        return [];
    }
}

export async function observeGroupActivity(owner: number, id: number, messages: TrackedMessage[], now: number): Promise<void> {
    if (!validGroup(id)) return;
    const ownIds = new Set(messages.filter(m => m.isOwn && m.messageId).map(m => m.messageId));
    const samples: Activity[] = [];
    for (const m of messages) {
        const addressed = !m.isOwn && !!m.replyToMessageId && ownIds.has(m.replyToMessageId);
        if (m.isOwn || addressed) samples.push({ id, day: dayOf(m.date.getTime()), own: m.isOwn, addressed });
    }
    if (samples.length) await history(owner, now, samples);
}

async function localContext(owner: number, now: number) {
    const contacts = new Set<string>(), plans = new Set<string>(), topics = new Set<string>();
    if (AppDataSource.isInitialized) {
        const profile = getActiveBotProfile();
        const [people, reminders] = await Promise.all([
            AppDataSource.getRepository(PersonIdentityEntity).find({
                where: { profile, ownerUserId: String(owner), status: 'resolved', detachedFromContacts: false },
                select: { telegramContactId: true }, order: { updatedAt: 'DESC' }, take: 200,
            }).catch(() => []),
            AppDataSource.getRepository(ReminderEntity).find({
                where: { profile, chatId: owner, status: In([ReminderStatus.Pending, ReminderStatus.Postponed]),
                    dueDate: Between(new Date(now), new Date(now + 30 * DAY)) },
                select: { text: true, targetChat: true }, order: { dueDate: 'ASC' }, take: 50,
            }).catch(() => []),
        ]);
        for (const person of people) if (person.telegramContactId) contacts.add(String(person.telegramContactId));
        for (const reminder of reminders) {
            if (reminder.targetChat?.type === 'group') plans.add(normalize(reminder.targetChat.groupName));
            for (const word of words(reminder.text)) topics.add(word);
        }
    }
    return { contacts, plans, topics };
}

/** Rebuild from existing dialogs, without Telegram history scans, embeddings or model calls. */
export async function rankGroups(owner: number, dialogs: readonly (Dialog | undefined)[], settings: GroupSummarySettings, now: number): Promise<Recommendation[]> {
    const eligible = new Map<number, Dialog>();
    const excluded = new Set(settings.excluded);
    for (const d of dialogs) {
        if (!d) continue;
        const id = Number(d.id);
        if (!validGroup(id) || excluded.has(id)) continue;
        const scope = telegramDialogScope(d);
        if (scope === 'smallGroup' || (scope === 'unknownGroup' && d.isChannel)) eligible.set(id, d);
    }
    if (!eligible.size) return [];
    const samples: Activity[] = [];
    if (settings.mode === 'smart') {
        for (const [id, d] of eligible) {
            if (!d.message?.out && !d.message?.mentioned) continue;
            samples.push({ id, day: dayOf((d.message.date ?? d.date ?? 0) * 1000),
                own: !!d.message.out, addressed: !!d.message.mentioned });
        }
    }
    const [context, stored] = await Promise.all([localContext(owner, now), history(owner, now, samples)]);
    const byGroup = new Map<number, Activity[]>();
    for (const entry of stored) {
        const group = byGroup.get(entry.id) ?? [];
        group.push(entry);
        byGroup.set(entry.id, group);
    }
    // Transfer only distinctive multi-word topics from groups the owner explicitly endorsed.
    // Generic words shared by many group titles should not promote unrelated chats.
    const endorsed = new Set(settings.ids);
    const interests = new Set<string>();
    for (const [id, d] of eligible) {
        if (!endorsed.has(id) && !(Number(settings.feedback?.[id]) > 0)) continue;
        for (const term of words(d.title ?? d.name ?? '')) interests.add(term);
    }
    const ranked: Recommendation[] = [];
    const hasInterests = settings.interests && Object.keys(settings.interests).length > 0;
    for (const [id, d] of eligible) {
        const age = Math.max(0, (now - (d.message?.date ?? d.date ?? 0) * 1000) / DAY);
        if (!Number.isFinite(age) || age > 28) continue;
        const title = d.title || d.name || 'Без названия';
        const records = byGroup.get(id) ?? [];
        const ownDays = records.filter(r => r.own).length;
        // Daily decay and a four-week rolling review reward regular participation over one busy day.
        const weeks = new Set(records.map(r => Math.floor((dayOf(now) - r.day) / 7))).size;
        const active = ownDays > 0 || !!d.message?.out;
        const mentioned = !!d.message?.mentioned || Number(d.unreadMentionsCount) > 0;
        const known = context.contacts.has(String(d.message?.senderId));
        const planned = context.plans.has(normalize(title));
        const terms = [...new Set(words(title))];
        const relevant = terms.some(word => context.topics.has(word));
        const similar = !endorsed.has(id) && !(Number(settings.feedback?.[id]) > 0) &&
            terms.filter(word => interests.has(word)).length >= 2;
        const feedback = Math.max(-3, Math.min(3, settings.feedback?.[id] ?? 0));
        const size = (d.entity as {participantsCount?: number})?.participantsCount;
        const learned = hasInterests
            ? preferenceBoost(settings.interests, preferenceSignals(owner, title, d.message?.senderId?.toString())) : 0;
        const score = Math.round(learned * 4 +
            (active ? 17 + Math.min(8, ownDays * 2) : 0) + (known ? 14 : 0) +
            (planned ? 20 : relevant ? 9 : similar ? 7 : 0) + (mentioned ? 18 : records.some(r => r.addressed) ? 10 : 0) +
            Math.min(10, weeks * 3) + Math.max(0, 10 - age) + (d.pinned ? 13 : 0) +
            (size && size <= 30 ? 5 : 0) + feedback * 12 - (d.archived ? 12 : 0) -
            (!mentioned && !active && Number(d.unreadCount) >= 100 ? 16 : 0)
        );
        if (score < 22) continue;
        const [category, reason] = mentioned ? ['Обращения', 'есть упоминания']
            : planned ? ['Планы', 'есть напоминание для группы']
            : feedback > 0 ? ['Избранное', 'полезные сводки']
            : active ? ['Общение', weeks > 1 ? 'регулярное участие' : 'недавнее участие']
            : known ? ['Знакомые', 'пишет знакомый человек']
            : d.pinned ? ['Закреплённые', 'закреплённая группа']
            : relevant ? ['Планы', 'совпадение с планами']
            : learned > 0 ? ['Интересы', 'похожие темы или авторы в полезных сводках']
            : similar ? ['Интересы', 'похожа на отмеченные группы'] : ['Общение', 'ответы на сообщения'];
        ranked.push({ id, title, score: Math.min(score, 100), category, reason });
    }
    return ranked.sort((a,b) => b.score - a.score || a.id - b.id).slice(0, 20);
}
