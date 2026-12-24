import { withBackgroundAiTask } from '../ai/accountPolicy';
import { Bot } from 'grammy';
import { Dialog } from 'telegram/tl/custom/dialog';
import { getPeerId } from 'telegram/Utils';
import { Api } from 'telegram';
import { telegramDialogScope } from '../utils/telegramDialogScope';
import { BotContext } from '../types';
import { getGroupSummarySettings } from './groupSummarySettings';
import { ChatGroupRepository } from './ChatGroupRepository';
import { initTelegramClient } from './telegram';
import { analyzeTrackedMessages, TrackedMessage, hasUrgentSignal, isWorthReviewing } from '../agents/trackingAnalysisAgent';
import { config } from '../config';
import { preferenceBoost, preferenceSignals } from './groupPreferences';
import { rankGroups, observeGroupActivity } from './groupRanking';
import { enqueueGroupEvent, flushGroupEvents } from './groupDelivery';
import { GroupCursor as Cursor, restoreGroupCursors, saveGroupCursors, reserveGroupReview } from './groupReviewState';
import { isBackgroundFeatureEnabled } from './backgroundFeatureService';

// Exact title matching needs the entire catalogue to reject duplicates. Live checks use stable IDs.
const POLL_INTERVAL_MS = 15 * 60 * 1000;
const REVIEW_INTERVAL_MS = 30 * 60 * 1000;
const DELIVERY_INTERVAL_MS = 15 * 60 * 1000;
const HISTORY_LIMIT = 20;
const MAX_GROUPS_PER_POLL = 3;

const normalizeTitle = (name: string) => name.trim().toLowerCase();
const smartIds = new Set<number>();
const urgent = new Set<number>();
let busy = false;
let baselineTimer: NodeJS.Timeout | undefined;
let wake: NodeJS.Timeout | undefined;

export function isTrackedGroup(id: number) {
    return cursorOwner === config.allowedUserId && cursors.has(id);
}

// Coalesce bursty updates. Unselected peers never cause network calls.
export function requestUrgentGroupReview(id: number, messageId: number) {
    if (!botRef || !isTrackedGroup(id) || messageId <= cursors.get(id)!.seen) return;
    if (urgent.size < MAX_GROUPS_PER_POLL) urgent.add(id);
    scheduleUrgent();
}

function scheduleUrgent() {
    if (wake || !urgent.size) return;
    wake = setTimeout(async () => {
        wake = undefined;
        if (!busy && botRef) {
            const now = Date.now();
            const ids = [...urgent].filter(id => now - (cursors.get(id)?.reviewedAt ?? 0) >= 60_000);
            for (const id of ids) urgent.delete(id);
            try { if (ids.length) await pollTrackedGroups(botRef, now, ids); }
            catch { console.warn('[chatGroupTracker] Live review unavailable'); }
        }
        scheduleUrgent();
    }, 5000);
}
let cursorEpoch: number | undefined;
let cursorOwner: number | undefined;
const cursors = new Map<number, Cursor>();
let nextDelivery = 0;
let selectionRevision = 0;
let botRef: Bot<BotContext> | undefined;

export function notifyChatGroupTrackerChange(id?: number): void {
    // Even an off/on pair between polls must invalidate the old read and its baseline.
    selectionRevision++;
    if (id === undefined) { cursors.clear(); smartIds.clear(); nextDelivery = 0; }
    else cursors.delete(id);
    if (botRef && !baselineTimer) baselineTimer = setTimeout(async () => {
        baselineTimer = undefined;
        if (!botRef || busy) return;
        try { await pollTrackedGroups(botRef); }
        catch { console.warn('[chatGroupTracker] Baseline unavailable'); }
    }, 5000);
}

async function stillSelected(owner: number, id: number, title: string, groupId?: number) {
    if (owner !== config.allowedUserId || !await isBackgroundFeatureEnabled('chatGroupTracking')) return false;
    const settings = await getGroupSummarySettings(owner);
    if (settings.mode === 'off' || settings.epoch !== cursorEpoch || settings.excluded?.includes(id)) return false;
    if (settings.mode === 'all' || settings.ids.includes(id) || (settings.mode === 'smart' && smartIds.has(id))) return true;
    return groupId !== undefined && (await ChatGroupRepository.findAll(owner)).some(g =>
        g.id === groupId && g.isTracking && g.chatNames.some(name => normalizeTitle(name) === normalizeTitle(title)));
}

// A live wake-up only reads metadata for previously selected peers. Title-only
// collections still need the regular full scan to establish uniqueness.
async function liveDialogs(client: NonNullable<Awaited<ReturnType<typeof initTelegramClient>>>, ids: number[]) {
    const peers = await Promise.all(ids.map(async id => new Api.InputDialogPeer({ peer: await client.getInputEntity(id) })));
    const data = await client.invoke(new Api.messages.GetPeerDialogs({ peers }));
    const entities = new Map(data.chats.map(chat => [getPeerId(chat), chat]));
    return data.dialogs.flatMap(d => {
        if (!(d instanceof Api.Dialog)) return [];
        const message = data.messages.find(m => m.id === d.topMessage && m.peerId && getPeerId(m.peerId) === getPeerId(d.peer));
        return message instanceof Api.Message ? [new Dialog(client, d, entities, message)] : [];
    });
}

export async function pollTrackedGroups(bot: Bot<BotContext>, now = Date.now(), live?: number[]): Promise<void> {
    if (busy) return;
    busy = true;
    try { await review(bot, now, live); }
    finally { busy = false; }
}

async function review(bot: Bot<BotContext>, now: number, live?: number[]) {
    const owner = config.allowedUserId;
    const revision = selectionRevision;
    const startup = owner !== cursorOwner;
    if (startup) {
        smartIds.clear();
        cursors.clear();
        cursorOwner = owner;
        nextDelivery = 0;
    }
    if (!owner || !await isBackgroundFeatureEnabled('chatGroupTracking')) {
        cursors.clear();
        return;
    }
    const settings = await getGroupSummarySettings(owner);
    if (settings.epoch !== cursorEpoch) {
        smartIds.clear();
        cursors.clear();
        cursorEpoch = settings.epoch;
    }
    if (startup && !live && settings.mode !== 'off') {
        const saved = await restoreGroupCursors(owner, now, settings.epoch, settings.selectionEpoch);
        if (revision !== selectionRevision) return;
        for (const [id, cursor] of saved) cursors.set(id, cursor);
    }
    const groups = settings.mode === 'selected' || settings.mode === 'smart' ? (await ChatGroupRepository.findAll(owner)).filter(group => group.isTracking) : [];
    const ids = new Set(settings.ids);
    if (settings.mode === 'off' || (settings.mode === 'selected' && !ids.size && !groups.length)) {
        cursors.clear();
        return;
    }
    if (!live && now < nextDelivery) return;
    if (live) {
        live = live.filter(id => cursors.has(id) && !settings.excluded?.includes(id) &&
            (settings.mode === 'all' || ids.has(id) || (settings.mode === 'smart' && smartIds.has(id))));
        if (!live.length) return;
    }
    const client = await initTelegramClient({ preloadContacts: false });
    if (!client) return;
    const dialogs = live ? await liveDialogs(client, live) : await client.getDialogs({});
    if (revision !== selectionRevision || owner !== config.allowedUserId) return;
    const scores = new Map<number, number>();
    if (!live) {
        smartIds.clear();
        if (settings.mode === 'smart') {
            for (const group of await rankGroups(owner, dialogs, settings, now)) {
                smartIds.add(group.id);
                scores.set(group.id, group.score);
            }
        }
    }
    if (revision !== selectionRevision || owner !== config.allowedUserId) return;
    const legacy = new Map<string, typeof groups[number]>();
    for (const group of groups) {
        for (const name of group.chatNames) {
            const key = normalizeTitle(name);
            if (key && !legacy.has(key)) legacy.set(key, group);
        }
    }
    // A legacy title is safe only when unique. Explicit IDs survive renames and duplicate titles.
    const counts = new Map<string, number>();
    if (legacy.size) for (const dialog of dialogs) {
        if (dialog.isUser) continue;
        const key = normalizeTitle(dialog.title || dialog.name || '');
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const selected = new Set<number>();
    const readThrough = new Map<number, number>();
    const unknown = new Map<number, Api.TypeInputPeer>();
    const verified = new Set<number>();
    async function verifySize(id: number) {
        const channel = unknown.get(id);
        if (!channel || verified.has(id)) return true;
        const { fullChat } = await client!.invoke(new Api.channels.GetFullChannel({ channel }));
        if (!(fullChat instanceof Api.ChannelFull) ||
            telegramDialogScope({ isGroup: true, entity: fullChat }) !== 'smallGroup') return false;
        verified.add(id);
        return true;
    }
    const pending: Array<{ id: number; title: string; groupName: string; groupId?: number; snapshot: number; cursor: Cursor; weight: number; unread: number }> = [];
    for (const dialog of dialogs) {
        const id = Number(dialog.id), latest = dialog.message?.id;
        if (!Number.isSafeInteger(id) || id >= 0 || !latest || selected.has(id)) continue;
        const title = dialog.title || dialog.name || '';
        const key = normalizeTitle(title);
        const group = !live && counts.get(key) === 1 ? legacy.get(key) : undefined;
        if (settings.excluded?.includes(id)) continue;
        if (settings.mode !== 'all' && !ids.has(id) && !group && !(settings.mode === 'smart' && smartIds.has(id))) continue;
        const scope = telegramDialogScope(dialog);
        const checkSize = scope === 'unknownGroup' && dialog.isChannel ? dialog.inputEntity : undefined;
        if (scope !== 'smallGroup' && !checkSize) continue;
        selected.add(id);
        readThrough.set(id, dialog.dialog?.readInboxMaxId ?? 0);
        if (checkSize) unknown.set(id, checkSize);
        const cursor = cursors.get(id);
        if (!cursor) {
            cursors.set(id, { seen: latest, reviewedAt: 0 });
        } else if (latest > cursor.seen && now - cursor.reviewedAt >= (live ? 60_000 : REVIEW_INTERVAL_MS)) {
            const read = dialog.dialog?.readInboxMaxId ?? 0;
            cursor.seen = Math.max(cursor.seen, read);
            if (latest <= cursor.seen) continue;
            const weight = (dialog.unreadMentionsCount ? 100 : 0) + (ids.has(id) ? 80 : scores.get(id) ?? 0)
                + (settings.feedback?.[id] ?? 0) * 10;
            pending.push({ id, title: title || 'Без названия', groupName: group?.name || 'Сводка группы', groupId: group?.id, snapshot: latest, cursor, weight, unread: dialog.unreadCount });
        }
    }
    if (!live) for (const id of cursors.keys()) if (!selected.has(id)) cursors.delete(id);
    // Age protects quieter groups from starvation when many groups are active.
    pending.sort((a, b) => a.cursor.reviewedAt - b.cursor.reviewedAt + (b.weight - a.weight) * 60_000);
    for (const { id, title, groupName, groupId, snapshot, cursor, unread } of pending.slice(0, MAX_GROUPS_PER_POLL)) {
        // A failing lookup consumes its slot as well; let untried groups go first on the next poll.
        cursor.reviewedAt = now;
        try {
            if (!await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) continue;
            // Api.Channel may omit participantsCount. Only request the full metadata for
            // an active selected supergroup. Do not fetch history if size remains unknown.
            if (!await verifySize(id)) {
                cursor.seen = snapshot;
                continue;
            }
            if (revision !== selectionRevision) return;
            const limit = Math.max(HISTORY_LIMIT, Math.min(100, unread || 0));
            const messages = await client.getMessages(id, { limit, minId: cursor.seen });
            const fresh = [...messages].filter(m => m.id > cursor.seen)
                .sort((a, b) => a.id - b.id).slice(-limit);
            if (!fresh.length) continue;
            const latest = fresh[fresh.length - 1].id;
            const incoming: TrackedMessage[] = fresh.flatMap(m => {
                const sender = m.sender;
                if (!m.message?.trim() || m.fwdFrom || (sender && 'bot' in sender && sender.bot)) return [];
                const senderName = sender && 'firstName' in sender
                    ? [sender.firstName, sender.lastName].filter(Boolean).join(' ')
                    : sender && 'title' in sender ? sender.title : undefined;
                return [{
                    senderName: (senderName || 'Участник').slice(0, 60), senderId: m.senderId?.toString(),
                    messageId: m.id,
                    replyToMessageId: m.replyTo instanceof Api.MessageReplyHeader && !m.replyTo.replyToPeerId
                        ? m.replyTo.replyToMsgId : undefined,
                    isOwn: Boolean(m.out), text: m.message.trim().slice(0, 700), date: new Date(m.date * 1000),
                }];
            });
            if (revision !== selectionRevision) return;
            if (settings.mode === 'smart') await observeGroupActivity(owner, id, incoming, now);
            const signal = (m: TrackedMessage) => !m.isOwn && hasUrgentSignal(m.text);
            const important = incoming.filter(signal).slice(-8);
            const recent = incoming.filter(m => !important.includes(m)).slice(-(HISTORY_LIMIT - important.length));
            const batch = [...important, ...recent].sort((a, b) => a.messageId! - b.messageId!);
            if (!isWorthReviewing(batch)) {
                cursor.seen = latest;
                continue;
            }
            const authors = new Set(batch.filter(m => !m.isOwn).map(m => m.senderId));
            const author = authors.size === 1 ? [...authors][0] : undefined;
            const preference = preferenceBoost(settings.interests,
                preferenceSignals(owner, batch.map(m => m.text).join(' '), author));
            // The account task itself can consume quota. Reject duplicates and over-budget
            // batches before opening it, and do not replay stale messages the following day.
            if (!await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) continue;
            if (!await reserveGroupReview(owner, id, latest, now, important.length > 0)) {
                cursor.seen = latest;
                continue;
            }
            const result = await withBackgroundAiTask('tracked-chat', `${owner}:${id}:${cursor.seen}:${latest}`, async () => {
                if (!await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) return null;
                return analyzeTrackedMessages(title, groupName, batch, (settings.feedback?.[id] ?? 0) + preference);
            });
            if (revision !== selectionRevision) return;
            if (!result?.isImportant) {
                cursor.seen = latest;
                continue;
            }
            if (!await stillSelected(owner, id, title, groupId) || revision !== selectionRevision) continue;
            await enqueueGroupEvent(owner, {
                id, title, groupName, groupId, epoch: settings.epoch, messageId: latest, at: now,
                signals: preferenceSignals(owner, result.notificationText, author),
                text: result.notificationText, reason: result.reason, priority: result.priority,
            });
            cursor.seen = latest;
            if (result.priority === 'urgent') break;
        } catch {
            console.warn('[chatGroupTracker] Group review unavailable');
        }
    }
    if (revision !== selectionRevision || owner !== config.allowedUserId) return;
    await saveGroupCursors(owner, {
        at: now, epoch: settings.epoch, selectionEpoch: settings.selectionEpoch, entries: [...cursors],
    });
    const delivered = await flushGroupEvents(bot, owner, now, async event => {
        if (event.epoch !== settings.epoch || revision !== selectionRevision) return false;
        if (!selected.has(event.id) || (readThrough.get(event.id) ?? 0) >= event.messageId) return false;
        if (!await verifySize(event.id)) return false;
        return await stillSelected(owner, event.id, event.title, event.groupId) && revision === selectionRevision;
    }, () => revision === selectionRevision, live ? selected : undefined);
    if (delivered === 'urgent' && revision === selectionRevision) nextDelivery = now + DELIVERY_INTERVAL_MS;
}

function scheduleNext(): void {
    setTimeout(async () => {
        try {
            await pollTrackedGroups(botRef!);
        } catch {
            console.warn('[chatGroupTracker] Poll unavailable');
        }
        scheduleNext();
    }, POLL_INTERVAL_MS);
}

export function startChatGroupTracker(bot: Bot<BotContext>): void {
    if (botRef) return;
    botRef = bot;
    void pollTrackedGroups(bot).catch(() => console.warn('[chatGroupTracker] Initial poll unavailable'));
    scheduleNext();
}
