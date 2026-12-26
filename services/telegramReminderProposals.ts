import { randomUUID } from 'node:crypto';
import { acceptsAdvice, bindAdvice, feedbackButtons, openAdvice, voteAdvice, type AdviceReceipt } from './adviceFeedback';
import type { Bot } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { AppDataSource } from '../data-source';
import { BotSettingEntity } from '../entity/BotSettingEntity';
import { config } from '../config';
import type { BotContext } from '../types';
import type { Reminder } from '../reminder';
import { ReminderRepository } from './ReminderRepository';
import { reminderService } from './ReminderService';
import { isBackgroundFeatureEnabled } from './backgroundFeatureService';
import { scopedBotKey } from '../utils/botIdentity';
import { isValidRuntimeOwnerId } from '../utils/runtimeIdentity';
import { getZonedDateKey } from '../utils/time';
import { USER_TIMEZONE } from '../constants';
import { MessageStore } from '../stores/MessageStore';
import { reserveDaytimeObservation } from "./inboxGuardianScheduler";
import { proposalBlocks, secretaryBlocks, formatProposalTime } from "../utils/telegramSecretaryCard";
import { paragraph, esc, sendStructured, editStructured } from '../utils/richMessage';
import { normalizeSecretaryOpinion, type ReminderSourceMessage, type TelegramReminderCandidate, type TelegramReminderReview,
    type TelegramSecretaryOpinion } from '../ai/telegramReminderReview';

type Status = 'delivering' | 'pending' | 'accepted' | 'rejected' | 'superseded' | 'expired' | 'creating' | 'delivery_unknown';
export interface TelegramReminderProposal {
    id: string;
    chatId: string;
    chatTitle: string;
    anchorMessageId: number;
    text: string;
    remindAt: string;
    timing: TelegramReminderCandidate['timing'];
    sourceEvidence: TelegramReminderCandidate['evidence'];
    reviewedThroughId: number;
    createdAt: number;
    expiresAt: number;
    status: Status;
    ownerId: number;
    messageId?: number;
    manualOffered?: boolean;
}
export interface TelegramReminderProposalState { version: 1; proposals: TelegramReminderProposal[]; sentAt: number[]; advice?: AdviceReceipt[] }
export interface TelegramReminderProposalStore {
    read(): Promise<TelegramReminderProposalState>;
    update<T>(work: (state: TelegramReminderProposalState) => T): Promise<T>;
}
const empty = (): TelegramReminderProposalState => ({ version: 1, proposals: [], sentAt: [] });
const statuses: Status[] = ['delivering', 'pending', 'accepted', 'rejected', 'superseded', 'expired', 'creating', 'delivery_unknown'];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function parse(raw?: string): TelegramReminderProposalState {
    if (raw === undefined) return empty();
    const state = JSON.parse(raw) as TelegramReminderProposalState;
    if (state.version !== 1 || !Array.isArray(state.proposals) || state.proposals.length > 200 || !Array.isArray(state.sentAt)
        || state.sentAt.some(at => !Number.isFinite(at)) || state.proposals.some(p => !uuid.test(p.id) || !statuses.includes(p.status)
            || typeof p.chatId !== 'string' || typeof p.chatTitle !== 'string' || typeof p.text !== 'string' || !p.text.trim()
            || !Number.isFinite(Date.parse(p.remindAt)) || !Number.isSafeInteger(p.anchorMessageId) || !Number.isSafeInteger(p.reviewedThroughId)
            || !Number.isSafeInteger(p.ownerId) || !Number.isFinite(p.createdAt) || !Number.isFinite(p.expiresAt)
            || !Array.isArray(p.sourceEvidence) || !p.sourceEvidence.length || p.sourceEvidence.some(e => !Number.isSafeInteger(e.messageId) || typeof e.quote !== 'string')
            || !['explicit', 'suggested'].includes(p.timing))) throw Error('Invalid Telegram reminder proposal state');
    return state;
}
/** Strict, durable receipt. No default-on-error settings cache and no session overwrite. */
export class BotSettingsTelegramReminderStore implements TelegramReminderProposalStore {
    constructor(private readonly database = AppDataSource, private readonly key = () => scopedBotKey(`telegram-reminder-proposals:v1:${config.allowedUserId}`)) {}
    async read() {
        return parse((await this.database.getRepository(BotSettingEntity).findOneBy({ key: this.key() }))?.value);
    }
    async update<T>(work: (state: TelegramReminderProposalState) => T): Promise<T> {
        return this.database.transaction(async manager => {
            const key = this.key();
            await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
            const repo = manager.getRepository(BotSettingEntity);
            const state = parse((await repo.findOneBy({ key }))?.value);
            const result = work(state);
            await repo.upsert({ key, value: JSON.stringify(state) }, ['key']);
            return result;
        });
    }
}
export interface TelegramReminderProposalDependencies {
    reserveOpinion: typeof reserveDaytimeObservation;
    now(): number;
    enabled(feature: 'reflection' | 'reminderProposals' | 'personalAssistant'): Promise<boolean>;
    newerMessages(chatId: string, throughId: number): boolean;
    verifyFresh(proposal: TelegramReminderProposal): Promise<boolean>;
    create(ctx: BotContext, proposal: TelegramReminderProposal): Promise<Reminder>;
    find(id: string): Promise<Reminder | undefined>;
}
const defaults: TelegramReminderProposalDependencies = {
    reserveOpinion: reserveDaytimeObservation,
    now: Date.now,
    enabled: feature => isBackgroundFeatureEnabled(feature),
    newerMessages: (chat, id) => MessageStore.getInstance().getMessages(chat).some(m => !m.isBot && m.id > id),
    verifyFresh: async p => {
        const { initTelegramClient } = await import('./telegram');
        const client = await initTelegramClient({ preloadContacts: false });
        if (!client || !/^\d+$/.test(p.chatId) || !Number.isSafeInteger(Number(p.chatId))) return false;
        // Read-only Telegram requests; they never mark the conversation as read.
        const [latest, sources] = await Promise.all([client.getMessages(Number(p.chatId), { limit: 1 }),
            client.getMessages(Number(p.chatId), { ids: p.sourceEvidence.map(e => e.messageId) })]);
        return latest.length > 0 && latest[0].id <= p.reviewedThroughId && p.sourceEvidence.every(e =>
            sources.some(m => m.id === e.messageId && !m.fwdFrom && typeof m.message === 'string' && m.message.includes(e.quote)));
    },
    create: (ctx, p) => reminderService.createReminder(ctx, { id: p.id, text: p.text, reminderMessage: p.text, dueDate: new Date(p.remindAt) }),
    find: id => ReminderRepository.findById(id),
};
export type ProposalResolution = { status: 'created' | 'already_created' | 'rejected' | 'expired' | 'changed' | 'unavailable' | 'unknown'; proposal?: TelegramReminderProposal; adviceId?: string };

export class TelegramReminderProposals {
    private readonly deps: TelegramReminderProposalDependencies;
    constructor(private readonly store: TelegramReminderProposalStore = new BotSettingsTelegramReminderStore(), deps: Partial<TelegramReminderProposalDependencies> = {}) {
        this.deps = { ...defaults, ...deps };
    }
    async context(chatId: string) {
        const state = await this.store.read();
        return state.proposals.filter(p => p.chatId === chatId && p.createdAt > this.deps.now() - 86400_000).slice(-5)
            .map(({ anchorMessageId, text, remindAt, status }) => ({ anchorMessageId, text, remindAt, status }));
    }
    /** Called with grounded output of the existing reflection prescreen, never a per-message model call. */
    async applyReview(bot: Bot<BotContext>, chatId: string, chatTitle: string, reviewedThroughId: number, review: TelegramReminderReview,
        stillAllowed: () => Promise<boolean> = async () => true, attemptedSources?: Set<number>,
        opinionSources?: { messages: ReminderSourceMessage[]; newIds: Set<number> }): Promise<boolean> {
        if (!await this.deps.enabled('reflection') || !isValidRuntimeOwnerId(config.allowedUserId)) return false;
        const proposals = (review.candidates.length > 0 || review.invalidated.length > 0) && await this.deps.enabled('reminderProposals');
        const verifiedOpinion = opinionSources && review.opinion && await this.deps.enabled('personalAssistant')
            ? normalizeSecretaryOpinion(review.opinion, opinionSources.messages, opinionSources.newIds) : undefined;
        if ((!proposals && !verifiedOpinion) || !await stillAllowed()) return false;
        const now = this.deps.now();
        const { deliver, opinion: eligibleOpinion } = await this.store.update(state => {
            state.proposals = state.proposals.filter(p => now - p.createdAt < 95 * 86400_000);
            state.sentAt = state.sentAt.filter(at => now - at < 86400_000);
            for (const p of state.proposals) {
                if (p.status === 'pending' && p.expiresAt <= now) p.status = 'expired';
                if (p.chatId === chatId && p.status === 'pending' && proposals && review.invalidated.some(item => item.anchorMessageId === p.anchorMessageId)) p.status = 'superseded';
            }
            const fresh: TelegramReminderProposal[] = [];
            for (const c of proposals ? review.candidates : []) {
                const previous = state.proposals.filter(p => p.chatId === chatId && p.anchorMessageId === c.anchorMessageId);
                if (previous.some(p => ['accepted', 'rejected', 'creating', 'delivery_unknown', 'delivering'].includes(p.status))) continue;
                const pending = previous.find(p => p.status === 'pending');
                if (pending) {
                    if (pending.text === c.text && pending.remindAt === c.remindAt) pending.reviewedThroughId = reviewedThroughId;
                    // A changed candidate needs an explicit invalidation; never silently rewrite consent.
                    continue;
                }
                const duplicate = state.proposals.some(p => p.chatId === chatId && p.text.toLocaleLowerCase() === c.text.toLocaleLowerCase()
                    && p.remindAt === c.remindAt && !['superseded', 'expired'].includes(p.status));
                if (duplicate || state.proposals.length >= 200) continue;
                const sentToday = state.sentAt.filter(at => getZonedDateKey(new Date(at)) === getZonedDateKey(new Date(now))).length;
                const replacement = previous.some(p => p.status === 'superseded');
                if (sentToday >= 3 || !replacement && state.sentAt.some(at => now - at < 15 * 60_000)) continue;
                const expiresAt = Math.min(Date.parse(c.remindAt) - 60_000, now + 86400_000);
                if (expiresAt <= now) continue;
                const p: TelegramReminderProposal = { id: randomUUID(), ownerId: config.allowedUserId, chatId, chatTitle: chatTitle.slice(0, 120),
                    anchorMessageId: c.anchorMessageId, text: c.text, remindAt: c.remindAt, timing: c.timing, reviewedThroughId,
                    sourceEvidence: c.evidence,
                    createdAt: now, expiresAt, status: 'delivering' };
                state.proposals.push(p); state.sentAt.push(now); fresh.push({ ...p });
            }
            const advice = verifiedOpinion && acceptsAdvice(state, config.allowedUserId, chatId, verifiedOpinion, now)
                ? verifiedOpinion : undefined;
            const blocked = advice && state.proposals.some(p => p.chatId === chatId
                && ['rejected', 'accepted', 'creating'].includes(p.status)
                && advice.evidence.some(e => e.messageId === p.anchorMessageId));
            return { deliver: fresh, opinion: blocked ? undefined : advice };
        });
        const opinion = eligibleOpinion && await this.withAllowedNextStep(eligibleOpinion);
        // A suppressed or declined proposal must not reappear as unsolicited advice.
        const matching = deliver.find(p => p.anchorMessageId === opinion?.anchorMessageId);
        const reservation = opinion && (!review.candidates.length || matching)
            && await stillAllowed().catch(() => false) && !this.deps.newerMessages(chatId, reviewedThroughId)
            && await this.deps.reserveOpinion(chatId, opinion.evidence.map(e => e.messageId), new Date(now), 'personalAssistant').catch(() => false);
        const feedback = reservation ? { id: randomUUID(), owner: config.allowedUserId, chat: chatId, kind: opinion.kind ?? 'other', sent: now } : undefined;
        const canSend = async () => await stillAllowed().catch(() => false) && !this.deps.newerMessages(chatId, reviewedThroughId);
        let adviceAttempted = false;
        const standalone = feedback && opinion && !deliver.length && await this.deps.enabled('personalAssistant').catch(() => false)
            ? await this.withAllowedNextStep(opinion) : undefined;
        if (feedback && standalone && await canSend()) {
            try {
                attemptedSources?.add(standalone.anchorMessageId);
                const sent = await sendStructured(bot.api as any, config.allowedUserId, secretaryBlocks(chatTitle, standalone),
                    { fallbackOnlyOnRejection: true, replyMarkup: feedbackButtons(feedback.id),
                        preferText: standalone.kind === 'decision' && standalone.nextStep !== 'set_reminder' }) as { message_id: number };
                await this.store.update(state => bindAdvice(state, { ...feedback, message: sent.message_id }));
            } catch {
                // Transport or receipt failure is ambiguous. Keep the durable daytime reservation.
                console.warn('[telegram-reminders] Advice delivery unconfirmed');
            }
            return true;
        }
        let attempted = false;
        for (const p of deliver) {
            let sending = false;
            try {
                const keyboard = new InlineKeyboard().text('⏰ Да, создать', `tgrem:y:${p.id}`).text('Не нужно', `tgrem:n:${p.id}`);
                const advice = p === matching && await this.deps.enabled('personalAssistant') ? feedback : undefined;
                if (!await this.deps.enabled('reminderProposals') || !await canSend()) continue;
                attemptedSources?.add(p.anchorMessageId);
                sending = attempted = true;
                if (advice) adviceAttempted = true;
                const sent = await sendStructured(bot.api as any, p.ownerId, proposalBlocks(p, advice ? opinion : undefined),
                    { fallbackOnlyOnRejection: true, replyMarkup: advice ? feedbackButtons(advice.id, keyboard) : keyboard }) as any;
                if (!Number.isSafeInteger(sent?.message_id)) throw Error('Missing proposal delivery receipt');
                await this.store.update(state => {
                    const current = state.proposals.find(item => item.id === p.id)!;
                    current.status = 'pending'; current.messageId = sent.message_id;
                    if (advice) bindAdvice(state, { ...advice, message: sent.message_id });
                });
            } catch {
                // Unknown delivery must not cause duplicate notifications on the next batch/restart.
                if (sending) await this.mark(p.id, 'delivery_unknown').catch(() => {});
            } finally {
                if (!sending) await this.cancelUnsent(p).catch(() => console.warn('[telegram-reminders] Cannot release reservation'));
            }
        }
        if (!adviceAttempted && typeof reservation === 'function') {
            await reservation().catch(() => console.warn('[telegram-reminders] Cannot release advice reservation'));
        }
        return attempted;
    }
    private async withAllowedNextStep(opinion: TelegramSecretaryOpinion): Promise<TelegramSecretaryOpinion> {
        if (opinion.nextStep === 'set_reminder' && !await this.deps.enabled('reminderProposals').catch(() => false)) {
            return { ...opinion, nextStep: 'clarify' };
        }
        return opinion;
    }
    private async cancelUnsent(p: TelegramReminderProposal) {
        await this.store.update(state => {
            const index = state.proposals.findIndex(item => item.id === p.id && item.status === 'delivering');
            if (index < 0) return;
            state.proposals.splice(index, 1);
            const slot = state.sentAt.indexOf(p.createdAt);
            if (slot >= 0) state.sentAt.splice(slot, 1);
        });
    }
    async feedback(ctx: BotContext, data: string): Promise<string> {
        const owner = config.allowedUserId;
        const message = ctx.callbackQuery?.message?.message_id;
        const match = /^tgadv:(helpful|irrelevant|mute):([a-f0-9-]{36})$/.exec(data);
        if (!match || !uuid.test(match[2]) || !message || ctx.chat?.type !== 'private'
            || ctx.from?.id !== owner || ctx.chat.id !== owner) return 'Совет недоступен.';
        return this.store.update(state => voteAdvice(state, owner, message, match[2],
            match[1] as NonNullable<AdviceReceipt['vote']>, this.deps.now()));
    }
    async resetFeedback(ctx: BotContext) {
        if (ctx.chat?.type !== 'private' || ctx.chat.id !== config.allowedUserId || ctx.from?.id !== config.allowedUserId) return false;
        await this.store.update(state => { delete state.advice; });
        return true;
    }
    async unvotedAdvice(message: number) {
        return openAdvice(await this.store.read(), config.allowedUserId, message, this.deps.now())?.id;
    }
    private async mark(id: string, status: Status) {
        await this.store.update(state => { const p = state.proposals.find(item => item.id === id); if (p) p.status = status; });
    }
    async respond(ctx: BotContext, id: string, accept: boolean | 'manual'): Promise<ProposalResolution> {
        const snapshot = (await this.store.read()).proposals.find(p => p.id === id);
        if (!snapshot || ctx.from?.id !== snapshot.ownerId || ctx.chat?.id !== snapshot.ownerId || ctx.chat.type !== 'private'
            || snapshot.ownerId !== config.allowedUserId || ctx.callbackQuery?.message?.message_id !== snapshot.messageId) return { status: 'unavailable' };
        // Verify edits/deletions and missed updates after a restart before accepting.
        const fresh = accept !== true || snapshot.status !== 'pending' || await this.deps.verifyFresh(snapshot).catch(() => false);
        const claim = await this.store.update(state => {
            const p = state.proposals.find(item => item.id === id);
            if (!p || ctx.from?.id !== p.ownerId || ctx.chat?.id !== p.ownerId || ctx.chat.type !== 'private'
                || p.ownerId !== config.allowedUserId || ctx.callbackQuery?.message?.message_id !== p.messageId) return { status: 'unavailable' as const };
            if (p.status === 'accepted') return { status: 'already_created' as const, proposal: { ...p } };
            if (p.status === 'creating') return { status: 'recover' as const, proposal: { ...p } };
            if (p.status === 'rejected') return { status: 'rejected' as const, proposal: { ...p } };
            if (p.status !== 'pending' || this.deps.now() >= p.expiresAt || Date.parse(p.remindAt) <= this.deps.now()) {
                if (p.status === 'pending') p.status = 'expired';
                return { status: 'expired' as const, proposal: { ...p } };
            }
            if (!accept) { p.status = 'rejected'; return { status: 'rejected' as const, proposal: { ...p } }; }
            // Manual consent applies only to the immutable task and time on this card.
            if (accept === 'manual' && p.manualOffered !== true) return { status: 'unavailable' as const };
            if (accept === true && (!fresh || this.deps.newerMessages(p.chatId, p.reviewedThroughId))) {
                p.manualOffered = true;
                // Keep voting buttons from the same receipt, even if a subsequent DB read fails.
                const adviceId = openAdvice(state, p.ownerId, p.messageId!, this.deps.now())?.id;
                return { status: 'changed' as const, proposal: { ...p }, adviceId };
            }
            p.status = 'creating';
            return { status: 'create' as const, proposal: { ...p } };
        });
        if (claim.status !== 'create' && claim.status !== 'recover') return claim;
        const p = claim.proposal;
        try {
            const existing = await this.deps.find(p.id);
            if (claim.status === 'recover' && !existing) return { status: 'unknown', proposal: p };
            if (existing && (existing.chatId !== p.ownerId || existing.text !== p.text || new Date(existing.dueDate).getTime() !== Date.parse(p.remindAt))) return { status: 'unknown', proposal: p };
            if (!existing) await this.deps.create(ctx, p);
            await this.mark(p.id, 'accepted');
            return { status: existing ? 'already_created' : 'created', proposal: p };
        } catch { return { status: 'unknown', proposal: p }; }
    }
}
export const telegramReminderProposals = new TelegramReminderProposals();

export async function resetAdviceFeedback(ctx: BotContext): Promise<void> {
    const cleared = await telegramReminderProposals.resetFeedback(ctx).catch(() => undefined);
    await ctx.reply(cleared === undefined ? 'Не удалось сбросить оценки. Попробуй позже.'
        : cleared ? 'Оценки советов сброшены. Старые кнопки оценок больше не действуют.'
        : 'Сброс доступен только владельцу в личном чате.');
}

export async function handleTelegramReminderProposalCallback(ctx: BotContext, data: string, service = telegramReminderProposals): Promise<boolean> {
    if (data.startsWith('tgadv:')) {
        const text = await service.feedback(ctx, data).catch(() => 'Не удалось сохранить оценку. Попробуй позже.');
        await ctx.answerCallbackQuery({ text, show_alert: true });
        return true;
    }
    if (!data.startsWith('tgrem:')) return false;
    if (ctx.from?.id !== config.allowedUserId || ctx.chat?.id !== config.allowedUserId || ctx.chat.type !== 'private') {
        await ctx.answerCallbackQuery({ text: 'Предложение доступно только владельцу в личном чате.' }); return true;
    }
    const match = data.match(/^tgrem:([ynm]):([a-f0-9-]{36})$/);
    if (!match || !uuid.test(match[2])) { await ctx.answerCallbackQuery({ text: 'Предложение недоступно.' }); return true; }
    const action = match[1] === 'm' ? 'manual' : match[1] === 'y';
    if (action !== true) await ctx.answerCallbackQuery();
    let result: ProposalResolution;
    try { result = await service.respond(ctx, match[2], action); }
    catch {
        if (action === true) await ctx.answerCallbackQuery().catch(() => {});
        await ctx.reply('Не удалось проверить предложение. Попробуй ещё раз позже.');
        return true;
    }
    if (result.status === 'changed') {
        const p = result.proposal!;
        const keyboard = new InlineKeyboard()
            .text('⏰ Создать по данным карточки', `tgrem:m:${p.id}`).row()
            .text('Не нужно', `tgrem:n:${p.id}`);
        const advice = result.adviceId;
        let notice = 'Не удалось подтвердить, что договорённость в силе. Напоминание не создано. Если задача и время подходят, нажми «Создать по данным карточки».';
        try {
            await ctx.api.editMessageReplyMarkup(p.ownerId, p.messageId!, {
                reply_markup: advice ? feedbackButtons(advice, keyboard) : keyboard,
            });
        } catch (error) {
            if (!(error instanceof Error && error.message.includes('message is not modified'))) {
                notice = 'Напоминание не создано. Не удалось обновить кнопки. Попробуй ещё раз или напиши мне задачу и время.';
            }
        }
        await ctx.answerCallbackQuery({ text: notice, show_alert: true }).catch(() => {});
        return true;
    }
    if (action === true) await ctx.answerCallbackQuery().catch(() => {});
    if (result.status === 'unknown' || result.status === 'unavailable') {
        await ctx.reply(result.status === 'unknown' ? 'Не удалось подтвердить создание напоминания. Проверь список напоминаний: автоматически повторять создание не буду.' : 'Это предложение недоступно.');
        return true;
    }
    const p = result.proposal;
    const text = result.status === 'expired' ? 'Предложение устарело. Напоминание по этой кнопке не создаётся.'
        : result.status === 'rejected' ? 'Хорошо, напоминание не создаю.'
        : `✅ Напоминание ${result.status === 'already_created' ? 'уже создано' : 'создано'}: <b>${esc(p!.text)}</b><br/>${esc(formatProposalTime(p!.remindAt))} (${esc(USER_TIMEZONE)}).`;
    const message = ctx.callbackQuery!.message!.message_id;
    const unvoted = await service.unvotedAdvice(message).catch(() => null);
    if (unvoted === null) {
        // An unavailable receipt does not mean the owner has already rated this card.
        await ctx.reply(text.replace('<br/>', '\n'), { parse_mode: 'HTML' });
        return true;
    }
    if (unvoted) {
        // Leave the original advice visible while removing only consent controls.
        await ctx.api.editMessageReplyMarkup(ctx.chat.id, message, { reply_markup: feedbackButtons(unvoted) }).catch(() => {});
        await ctx.reply(text.replace('<br/>', '\n'), { parse_mode: 'HTML' });
    } else {
        await editStructured(ctx.api as any, ctx.chat.id, message, [paragraph(text)], { replyMarkup: new InlineKeyboard() }).catch(() => {});
    }
    return true;
}
