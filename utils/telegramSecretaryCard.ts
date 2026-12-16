import type { TelegramSecretaryOpinion } from '../ai/telegramReminderReview';
import { USER_TIMEZONE } from '../constants';
import type { TelegramReminderProposal } from '../services/telegramReminderProposals';
import { blockquote, esc, heading, paragraph, type RichBlock } from './richMessage';

export function formatProposalTime(iso: string): string {
    return new Date(iso).toLocaleString('ru-RU', {
        timeZone: USER_TIMEZONE, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
    });
}

function conversationTitle(chatTitle: string): string {
    const title = chatTitle.replace(/\s+/gu, ' ').trim();
    return title ? `Переписка · ${esc(title)}` : 'Личная переписка';
}

function adviceBlocks(opinion: TelegramSecretaryOpinion, hasReminder = false): RichBlock[] {
    const blocks: RichBlock[] = opinion.evidence.map(({ role, quote }) =>
        blockquote(esc(quote), role === 'owner' ? 'Ты написал(а)' : 'Собеседник написал(а)'));
    blocks.push(paragraph(esc(opinion.view)));
    if (!hasReminder && opinion.nextStep === 'set_reminder') {
        blocks.push(paragraph('Если хочешь, я могу напомнить. Напиши, о чём и когда.'));
    } else if (!hasReminder && opinion.kind === 'decision') {
        blocks.push(paragraph('Хочешь, соберу в одну карточку, что уже известно о каждом варианте? Только факты из переписки.'));
    }
    return blocks;
}

export function secretaryBlocks(chatTitle: string, opinion: TelegramSecretaryOpinion): RichBlock[] {
    return [heading(`💬 ${conversationTitle(chatTitle)}`, 3), ...adviceBlocks(opinion)];
}

export function proposalBlocks(p: TelegramReminderProposal, opinion?: TelegramSecretaryOpinion): RichBlock[] {
    const timing = p.timing === 'suggested' ? 'Предлагаю напомнить' : 'Напомнить';
    const blocks: RichBlock[] = [heading(`⏰ ${conversationTitle(p.chatTitle)}`, 3)];
    if (opinion) blocks.push(...adviceBlocks(opinion, true));
    blocks.push(
        paragraph(`<b>${esc(p.text)}</b>`),
        paragraph(`${timing}: <b>${esc(formatProposalTime(p.remindAt))}</b> (${esc(USER_TIMEZONE)}).`),
        paragraph('Создать это напоминание?'),
    );
    return blocks;
}
