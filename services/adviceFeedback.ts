import { InlineKeyboard } from 'grammy';
import { adviceKinds, type AdviceKind, type TelegramSecretaryOpinion } from '../ai/telegramReminderReview';

const day = 86400_000;
const voteWindow = 7 * day;
const preferenceWindow = 30 * day;
type Vote = 'helpful' | 'irrelevant' | 'mute';
export interface AdviceReceipt {
    id: string;
    owner: number;
    message: number;
    chat: string;
    kind: AdviceKind;
    sent: number;
    vote?: Vote;
    votedAt?: number;
}
interface FeedbackState { advice?: AdviceReceipt[] }

const effects = {
    helpful: 'Сохраняю обычную частоту для таких советов в этой переписке.',
    irrelevant: 'На неделю повышу порог для таких советов в этой переписке.',
    mute: 'На 30 дней отключаю такие советы в этой переписке.',
};
const kinds: Record<AdviceKind, string> = {
    commitment: 'Обещания', obstacle: 'Препятствия', decision: 'Решения', other: 'Прочие советы',
};

export function feedbackButtons(id: string, keyboard = new InlineKeyboard()) {
    if (keyboard.inline_keyboard[0].length) keyboard.row();
    return keyboard.text('Полезно', `tgadv:helpful:${id}`).text('Неактуально', `tgadv:irrelevant:${id}`)
        .row().text('Не предлагать подобное 30 дней', `tgadv:mute:${id}`);
}

// Keep optional feedback isolated from reminder consent, including damaged feedback state.
function valid(state: FeedbackState) {
    return state.advice === undefined || (Array.isArray(state.advice) && state.advice.length <= 100
        && state.advice.every(r => r && typeof r.id === 'string' && Number.isSafeInteger(r.owner)
            && Number.isSafeInteger(r.message) && typeof r.chat === 'string' && adviceKinds.includes(r.kind)
            && Number.isFinite(r.sent) && (r.vote === undefined || (Object.prototype.hasOwnProperty.call(effects, r.vote) && Number.isFinite(r.votedAt)))));
}

export function acceptsAdvice(state: FeedbackState, owner: number, chat: string, advice: TelegramSecretaryOpinion, now: number) {
    if (!valid(state)) return false;
    const latest = state.advice?.find(r => r.owner === owner && r.chat === chat && r.kind === (advice.kind ?? 'other') && r.vote);
    const age = latest ? now - latest.votedAt! : Infinity;
    if (latest?.vote === 'mute' && age < preferenceWindow) return false;
    const threshold = latest?.vote === 'irrelevant' && age < voteWindow ? .98 : .90;
    return advice.confidence >= threshold;
}

export function bindAdvice(state: FeedbackState, receipt: AdviceReceipt) {
    if (!valid(state) || !Number.isSafeInteger(receipt.message) || receipt.message <= 0) return;
    // A vote on another card can commit while Telegram is delivering this one.
    // Do not reopen feedback for a muted pair or for an older card.
    if (state.advice?.some(r => r.owner === receipt.owner && r.chat === receipt.chat && r.kind === receipt.kind
        && r.vote && (r.message >= receipt.message || (r.vote === 'mute' && receipt.sent - r.votedAt! < preferenceWindow)))) return;
    state.advice = [...(state.advice ?? []).filter(r => receipt.sent - (r.votedAt ?? r.sent) <
        (r.vote ? preferenceWindow : voteWindow)), receipt].slice(-100);
}

export function openAdvice(state: FeedbackState, owner: number, message: number, now: number) {
    if (!valid(state)) return;
    return state.advice?.find(r => r.owner === owner && r.message === message && !r.vote && now >= r.sent && now - r.sent < voteWindow);
}

export function voteAdvice(state: FeedbackState, owner: number, message: number, id: string, vote: Vote, now: number) {
    const receipt = openAdvice(state, owner, message, now);
    if (!receipt || receipt.id !== id) return 'Совет уже оценён или недоступен.';
    receipt.vote = vote;
    receipt.votedAt = now;
    // A previous card must not undo a newer rating or bypass an explicit mute.
    state.advice = state.advice?.filter(r => r === receipt || r.owner !== owner
        || r.chat !== receipt.chat || r.kind !== receipt.kind
        || (!r.vote && vote !== 'mute' && r.message > message));
    return `${kinds[receipt.kind]}. ${effects[vote]} Сброс — /advice_reset`;
}
