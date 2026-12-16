import { In } from 'typeorm';
import { backgroundFeatureSettingKey } from '../ai/backgroundFeatures';
import { BUDGET_MODE_SETTING_KEY, resolveBudgetMode } from '../ai/budgetMode';
import { randomUUID } from 'node:crypto';
import type { Bot } from 'grammy';
import { Api } from 'telegram';
import bigInt from 'big-integer';
import { withBackgroundAiTask } from '../ai/accountPolicy';
import { analyzeTrackedMessages, type TrackedMessage } from '../agents/trackingAnalysisAgent';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import type { BotContext } from '../types';
import { scopedBotKey } from '../utils/botIdentity';
import { blockquote, esc, footer, heading, sendStructured } from '../utils/richMessage';
import { isBackgroundFeatureEnabled } from './backgroundFeatureService';
import { initTelegramClient } from './telegram';

const INTERVAL = 15 * 60_000;
const LIMIT = 20;
export const MAX_TOPICS = 5;

interface Topic {
    token: string;
    channel: string;
    accessHash: string;
    id: number;
    title: string;
    forum: string;
    seen: number;
    checked: number;
}

export function parseTopicLink(link: string) {
    // Telegram topic links, links to a post in a topic, and the legacy thread query.
    const match = /^(?:https:\/\/)?t\.me\/(?:(?:c\/([1-9]\d{0,14}))|([a-z][a-z\d_]{3,31}))\/([1-9]\d{0,9})(?:\/[1-9]\d{0,9}|\?thread=([1-9]\d{0,9}))?\/?$/i.exec(link);
    if (!match) return;
    const id = Number(match[4] ?? match[3]);
    // General has no independent thread root. Never fall back to forum history.
    if (id <= 1 || id > 2147483647) return;
    return { channel: match[1], username: match[2], id };
}

function key(owner: number) {
    if (!Number.isSafeInteger(owner) || owner <= 0 || owner !== config.allowedUserId) throw Error('Invalid topic owner');
    return scopedBotKey(`telegram-topics:v1:${owner}`);
}

function parse(row: BotSettingEntity | null): Topic[] {
    const topics: Topic[] = row ? JSON.parse(row.value) : [];
    if (!Array.isArray(topics) || topics.length > MAX_TOPICS || topics.some(t =>
        !Number.isSafeInteger(t.id) || t.id <= 1 || !Number.isSafeInteger(t.seen) || t.seen < t.id ||
        !/^\d+$/.test(t.channel) || !/^-?\d+$/.test(t.accessHash))) throw Error('Invalid topic settings');
    return topics;
}

async function subscriptions(owner: number) {
    return parse(await AppDataSource.getRepository(BotSettingEntity).findOneBy({ key: key(owner) }));
}

export async function listTopics(owner: number) {
    return (await subscriptions(owner)).map(({ token, forum, title }) => ({ token, forum, title }));
}

async function change<T>(owner: number, mutate: (topics: Topic[]) => T): Promise<T> {
    const name = key(owner);
    return AppDataSource.transaction(async manager => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [name]);
        const repo = manager.getRepository(BotSettingEntity);
        const topics = parse(await repo.findOneBy({ key: name }));
        const result = mutate(topics);
        await repo.upsert({ key: name, value: JSON.stringify(topics) }, ['key']);
        return result;
    });
}

export async function removeTopic(owner: number, token: string) {
    return change(owner, topics => {
        const index = topics.findIndex(t => t.token === token);
        if (index < 0) return false;
        topics.splice(index, 1);
        return true;
    });
}

export async function subscribeTopic(owner: number, link: string): Promise<'invalid' | 'unavailable' | 'duplicate' | 'full' | 'added'> {
    key(owner);
    const parsed = parseTopicLink(link);
    if (!parsed) return 'invalid';
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) return 'unavailable';
    const entity = parsed.channel
        ? await client.getEntity(new Api.PeerChannel({ channelId: bigInt(parsed.channel) })).catch(async () => {
            // A private link lacks an access hash. On a cold session use only the catalogue,
            // never a title search or any dialog's message history.
            const dialogs = await client.getDialogs({ limit: 200 });
            return dialogs.find(d => d.entity instanceof Api.Channel && String(d.entity.id) === parsed.channel)?.entity;
        })
        : await client.getEntity('@' + parsed.username);
    if (!(entity instanceof Api.Channel) || !entity.forum || !entity.megagroup || entity.broadcast ||
        entity.left || !entity.accessHash || (parsed.channel && String(entity.id) !== parsed.channel)) return 'invalid';
    const result = await client.invoke(new Api.channels.GetForumTopicsByID({ channel: entity, topics: [parsed.id] }));
    const item = result.topics.find(t => t.id === parsed.id);
    if (!(item instanceof Api.ForumTopic) || item.hidden || !Number.isSafeInteger(item.topMessage) || item.topMessage < item.id) return 'invalid';
    return change(owner, topics => {
        if (topics.some(t => t.channel === String(entity.id) && t.id === item.id)) return 'duplicate';
        if (topics.length >= MAX_TOPICS) return 'full';
        topics.push({ token: randomUUID(), channel: String(entity.id), accessHash: String(entity.accessHash),
            id: item.id, forum: entity.title.slice(0, 80), title: item.title.slice(0, 80), checked: 0, seen: item.topMessage });
        return 'added';
    });
}

// An off/on between polls invalidates the batch even if the cached preference is still true.
async function permissionEpoch(): Promise<number | null> {
    if (!await isBackgroundFeatureEnabled('telegramTopics')) return null;
    const rows = await AppDataSource.getRepository(BotSettingEntity).findBy({
        key: In([backgroundFeatureSettingKey('telegramTopics'), backgroundFeatureSettingKey('telegramReading'), BUDGET_MODE_SETTING_KEY]),
    });
    if (rows.some(row => row.key === BUDGET_MODE_SETTING_KEY
        ? resolveBudgetMode(row.value) === 'maximum' : row.value !== 'true')) return null;
    const epoch = Math.max(0, ...rows.map(row => row.updatedAt.getTime()));
    return Number.isFinite(epoch) ? epoch : null;
}

async function active(owner: number, topic: Topic, epoch: number) {
    return await permissionEpoch() === epoch && (await listTopics(owner)).some(t => t.token === topic.token);
}

export async function pollTopics(bot: Bot<BotContext>, now = Date.now()) {
    const owner = config.allowedUserId;
    if (owner <= 0) return;
    const epoch = await permissionEpoch();
    if (epoch === null) return;
    const topics = (await subscriptions(owner)).filter(t => now - t.checked >= INTERVAL).sort((a, b) => a.checked - b.checked);
    if (!topics.length) return;
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) return;
    for (const topic of topics.slice(0, 2)) {
        const claim = await change(owner, list => {
            const t = list.find(entry => entry.token === topic.token);
            if (!t || t.checked !== topic.checked || t.seen !== topic.seen) return false;
            t.checked = now;
            return true;
        });
        if (!claim || !await active(owner, topic, epoch)) continue;
        try {
            const peer = new Api.InputPeerChannel({ channelId: bigInt(topic.channel), accessHash: bigInt(topic.accessHash) });
            const page = await client.invoke(new Api.messages.GetReplies({ peer, msgId: topic.id, limit: LIMIT,
                offsetId: 0, offsetDate: 0, addOffset: 0, minId: topic.seen, maxId: 0, hash: bigInt.zero }));
            if (!('messages' in page)) continue;
            const users = new Map(page.users.filter((u): u is Api.User => u instanceof Api.User).map(u => [String(u.id), u]));
            const messages: TrackedMessage[] = [];
            let latest = topic.seen;
            for (const m of page.messages.slice(0, LIMIT).reverse()) {
                if (!(m instanceof Api.Message) || !(m.peerId instanceof Api.PeerChannel) || String(m.peerId.channelId) !== topic.channel
                    || !(m.replyTo instanceof Api.MessageReplyHeader) || !m.replyTo.forumTopic
                    || (m.replyTo.replyToTopId ?? m.replyTo.replyToMsgId) !== topic.id || !Number.isSafeInteger(m.id) || m.id <= topic.seen
                    || !Number.isFinite(m.date) || m.date * 1000 > now) continue;
                latest = Math.max(latest, m.id);
                if (m.date * 1000 <= epoch || !m.message?.trim() || m.fwdFrom || !(m.fromId instanceof Api.PeerUser)) continue;
                const sender = users.get(String(m.fromId.userId));
                if (!sender || sender.deleted || sender.bot) continue;
                messages.push({ senderName: ([sender.firstName, sender.lastName].filter(Boolean).join(' ') || 'Участник').slice(0, 60),
                    senderId: String(sender.id), messageId: m.id,
                    replyToMessageId: m.replyTo.replyToPeerId ? undefined : m.replyTo.replyToMsgId, isOwn: Boolean(m.out),
                    text: m.message.trim().slice(0, 700), date: new Date(m.date * 1000) });
            }
            if (latest === topic.seen) continue;
            const result = messages.some(m => !m.isOwn)
                ? await withBackgroundAiTask('telegram-topic', `${owner}:${topic.token}:${topic.seen}:${latest}`, async () =>
                    await active(owner, topic, epoch) ? analyzeTrackedMessages(topic.title, topic.forum, messages) : null)
                : { isImportant: false, notificationText: '', reason: '' };
            if (!result || await permissionEpoch() !== epoch) continue;
            // Commit before sending. Removed/re-added subscriptions have a different token.
            const committed = await change(owner, list => {
                const t = list.find(entry => entry.token === topic.token);
                if (!t || t.checked !== now || t.seen !== topic.seen) return false;
                t.seen = latest;
                return true;
            });
            if (!committed || !result.isImportant || !await active(owner, topic, epoch)) continue;
            await sendStructured(bot.api as any, owner, [
                heading(`💬 ${esc(topic.forum)} · ${esc(topic.title)}`, 3),
                blockquote(esc(result.notificationText)), footer(esc(result.reason)),
            ], { fallbackOnlyOnRejection: true }).catch(() => console.warn('[topics] Topic delivery uncertain'));
            return;
        } catch { console.warn('[topics] Topic review unavailable'); }
    }
}

let timer: NodeJS.Timeout | undefined;
export function startTopicTracker(bot: Bot<BotContext>) {
    if (timer) return;
    const tick = async () => {
        try { await pollTopics(bot); } catch { console.warn('[topics] Poll unavailable'); }
        timer = setTimeout(tick, INTERVAL).unref();
    };
    timer = setTimeout(tick, 60_000).unref();
}
