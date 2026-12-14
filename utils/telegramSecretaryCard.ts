import { USER_TIMEZONE } from '../constants';
import type { TelegramReminderProposal } from '../services/telegramReminderProposals';
import { esc, heading, paragraph, type RichBlock } from './richMessage';

export function formatProposalTime(iso: string): string {
    return new Date(iso).toLocaleString('ru-RU', {
        timeZone: USER_TIMEZONE, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
    });
}

function conversationTitle(chatTitle: string): string {
    const title = chatTitle.replace(/\s+/gu, ' ').trim();
    return title ? `Переписка · ${esc(title)}` : 'Личная переписка';
}

export function secretaryBlocks(chatTitle: string, opinion: string): RichBlock[] {
    return [heading(`💬 ${conversationTitle(chatTitle)}`, 3), paragraph(esc(opinion.trim()))];
}

export function proposalBlocks(p: TelegramReminderProposal, opinion?: string): RichBlock[] {
    const timing = p.timing === 'suggested' ? 'Предлагаю напомнить' : 'Напомнить';
    const blocks: RichBlock[] = [heading(`⏰ ${conversationTitle(p.chatTitle)}`, 3)];
    if (opinion?.trim()) blocks.push(paragraph(esc(opinion.trim())));
    blocks.push(
        paragraph(`<b>${esc(p.text)}</b>`),
        paragraph(`${timing}: <b>${esc(formatProposalTime(p.remindAt))}</b> (${esc(USER_TIMEZONE)}).`),
        paragraph('Создать это напоминание?'),
    );
    return blocks;
}
