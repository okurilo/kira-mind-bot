import { createHash } from 'crypto';
import { config } from '../../config';
import type { MessageClassification } from '../../orchestrator';
import { telegramPrivateOverviewSource, type TelegramPrivateOverview, type TelegramPrivateOverviewSource } from '../../services/telegramConversationHistory';
import type { BotContext, ConversationReplyContext, MessageHistory } from '../../types';
import { isValidRuntimeOwnerId } from '../../utils/runtimeIdentity';

const FOLLOWUP_TTL_MS = 15 * 60_000;

export interface TelegramOverviewFollowup {
    ownerId: number;
    chatId: number;
    channel: string;
    createdAt: number;
    expiresAt: number;
    responseHash: string;
    latestResponseHash?: string;
    splitDelivery?: { partIds: number[]; fullMessageId: number };
    source: TelegramPrivateOverviewSource;
}

function responseHash(text: string): string {
    return createHash('sha256').update(text.trim()).digest('hex');
}

function isOwnerChat(ctx: BotContext): boolean {
    return isValidRuntimeOwnerId(config.allowedUserId) && ctx.from?.id === config.allowedUserId && ctx.chat?.type === 'private';
}

export function rememberTelegramOverview(ctx: BotContext, answer: string, overview: TelegramPrivateOverview, now = Date.now()): void {
    if (!isOwnerChat(ctx) || !answer.trim() || !overview.pages.some(page => page.items.length)) return;
    ctx.session.telegramOverviewFollowup = {
        ownerId: ctx.from!.id,
        chatId: ctx.chat!.id,
        channel: ctx.sessionStorageKey ?? String(ctx.chat!.id),
        createdAt: now,
        expiresAt: now + FOLLOWUP_TTL_MS,
        responseHash: responseHash(answer),
        source: telegramPrivateOverviewSource(overview),
    };
}

function activeTelegramOverviewFollowup(ctx: BotContext, now: number): TelegramOverviewFollowup | undefined {
    const marker = ctx.session.telegramOverviewFollowup;
    if (!marker || !isOwnerChat(ctx) || marker.ownerId !== ctx.from!.id || marker.chatId !== ctx.chat!.id ||
        marker.channel !== (ctx.sessionStorageKey ?? String(ctx.chat!.id)) ||
        !(marker.createdAt <= now && now < marker.expiresAt)) return;
    return marker;
}

export function bindTelegramOverviewSplitDelivery(ctx: BotContext, answer: string, messageIds: number[], now = Date.now()): void {
    const marker = activeTelegramOverviewFollowup(ctx, now);
    const fullMessageId = messageIds.at(-1);
    if (!marker || marker.channel !== String(marker.chatId) || marker.splitDelivery || messageIds.length < 2 ||
        fullMessageId === undefined || responseHash(answer) !== marker.responseHash) return;
    ctx.session.telegramOverviewFollowup = { ...marker, splitDelivery: { partIds: messageIds.slice(0, -1), fullMessageId } };
}

export function findTelegramOverviewFollowup(
    ctx: BotContext,
    history: MessageHistory[],
    reply?: ConversationReplyContext,
    now = Date.now(),
): { marker: TelegramOverviewFollowup; answer: string } | undefined {
    const marker = activeTelegramOverviewFollowup(ctx, now);
    if (!marker) return;

    // A reply supplied by a transport must resolve to an actual sent message.
    const delivery = marker.splitDelivery;
    const sentId = reply && (delivery?.partIds.includes(reply.messageId) ? delivery.fullMessageId : reply.messageId);
    const sent = sentId !== undefined ? ctx.session.sentMessageContexts?.[sentId] : undefined;
    const latest = reply ? undefined : history.filter(item => item.role === 'bot' || item.role === 'assistant').at(-1);
    const answer = sent?.text ?? latest?.content;
    const sentAt = sent?.createdAt ?? (latest ? new Date(latest.timestamp).getTime() : 0);
    if (!answer || !(sentAt >= marker.createdAt && sentAt < marker.expiresAt)) return;
    const hash = responseHash(answer);
    if (hash === (marker.latestResponseHash ?? marker.responseHash) || sent && hash === marker.responseHash) return { marker, answer };
}

export function rebindTelegramOverviewFollowup(ctx: BotContext, marker: TelegramOverviewFollowup, answer: string, now = Date.now()): void {
    if (ctx.session.telegramOverviewFollowup === marker && now < marker.expiresAt && answer.trim()) {
        ctx.session.telegramOverviewFollowup = { ...marker, latestResponseHash: responseHash(answer) };
    }
}

export function requestsTelegramOverviewFollowup(classification: MessageClassification): boolean {
    const details = classification.details;
    return details.telegramOverviewFollowup === true && !classification.subIntents?.length &&
        classification.intent === 'ПРОВЕРКА_СООБЩЕНИЙ' && details.messagesCheckType === 'ANALYZE_CONVERSATION' &&
        !details.saveFactsAboutUser && !details.telegramProfile && !details.mcpAccess;
}
