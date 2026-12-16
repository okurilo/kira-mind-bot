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
    clarify: 'Мне кажется, стоит уточнить детали, если вопрос ещё открыт.',
    confirm: 'Можно заглянуть в переписку и сверить детали.',
    plan: 'Мне кажется, с этим проще разобраться, если выбрать один ближайший шаг.',
    set_reminder: 'Если хочешь, я могу напомнить. Напиши, о чём и когда.',
};

const decisionViews: Record<NonNullable<TelegramSecretaryOpinion['decisionApproach']>, string> = {
    compare_facts: 'Я за то, чтобы сначала понять, без чего точно не обойтись. Если вариант в этом не подходит, остальные плюсы уже мало что меняют.',
    compare_cost: 'По мне, лучше сравнить, сколько в итоге уйдёт за один и тот же срок. Из-за разовых платежей самый дешёвый вариант может оказаться дороже.',
    compare_route: 'Мне кажется, тут важно, как добираться. По километрам не всегда понятно, сколько времени займёт дорога.',
    visit_options: 'Я за то, чтобы съездить и посмотреть вживую, если туда пускают. По описанию сложно понять, где тебе будет спокойнее и удобнее.',
};

function adviceBlocks(opinion: TelegramSecretaryOpinion, hasReminder = false): RichBlock[] {
    const blocks: RichBlock[] = opinion.evidence.map(({ role, quote }) =>
        blockquote(esc(quote), role === 'owner' ? 'Ты написал(а)' : 'Собеседник написал(а)'));
    if (!opinion.decisionApproach) {
        if (!hasReminder || opinion.nextStep !== 'set_reminder') blocks.push(paragraph(nextSteps[opinion.nextStep]));
        return blocks;
    }

    blocks.push(paragraph(decisionViews[opinion.decisionApproach]));
    if (!hasReminder) {
        const offer = opinion.decisionApproach === 'visit_options' && opinion.nextStep === 'set_reminder'
            ? 'Хочешь, напомню съездить и посмотреть варианты? Напиши, когда тебе удобно.'
            : 'Хочешь, соберу в одну карточку, что уже известно о каждом варианте? Только факты из переписки.';
        blocks.push(paragraph(offer));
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
