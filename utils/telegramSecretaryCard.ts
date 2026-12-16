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

const nextSteps: Record<TelegramSecretaryOpinion['nextStep'], string> = {
    clarify: 'Уточни детали, если вопрос ещё открыт.',
    confirm: 'Сверь детали в переписке.',
    plan: 'Если нужно, наметь следующий шаг.',
    set_reminder: 'Если нужно напоминание, напиши, о чём и когда напомнить.',
};

function adviceBlocks(opinion: TelegramSecretaryOpinion): RichBlock[] {
    return [
        ...opinion.evidence.map(({ role, quote }) => blockquote(esc(quote), role === 'owner' ? 'Ты написал(а)' : 'Собеседник написал(а)')),
        paragraph(nextSteps[opinion.nextStep]),
    ];
}

export function secretaryBlocks(chatTitle: string, opinion: TelegramSecretaryOpinion): RichBlock[] {
    return [heading(`💬 ${conversationTitle(chatTitle)}`, 3), ...adviceBlocks(opinion)];
}

export function proposalBlocks(p: TelegramReminderProposal, opinion?: TelegramSecretaryOpinion): RichBlock[] {
    const timing = p.timing === 'suggested' ? 'Предлагаю напомнить' : 'Напомнить';
    const blocks: RichBlock[] = [heading(`⏰ ${conversationTitle(p.chatTitle)}`, 3)];
    if (opinion) blocks.push(...adviceBlocks(opinion));
    blocks.push(
        paragraph(`<b>${esc(p.text)}</b>`),
        paragraph(`${timing}: <b>${esc(formatProposalTime(p.remindAt))}</b> (${esc(USER_TIMEZONE)}).`),
        paragraph('Создать это напоминание?'),
    );
    return blocks;
}
