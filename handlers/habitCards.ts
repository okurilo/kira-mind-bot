import AbortController from 'abort-controller';
import { InlineKeyboard, type Api, type Bot } from 'grammy';
import { config } from '../config';
import type { BotContext } from '../types';
import type { ProcessingResult } from '../orchestrator';
import { HabitStore, habitIdPattern, type HabitSnapshot } from '../services/habits';
import { telegramWidgetsEnabled, type WidgetApi } from '../generative-ui/telegram';
import { esc } from '../utils/richMessage';

const mark = new RegExp('^habit:(' + habitIdPattern + '):(\\d{4}-\\d{2}-\\d{2})$', 'u');

export function habitCard(view: HabitSnapshot): ProcessingResult {
    const { habit, count, marked, last, today } = view;
    const value = habit.mode === 'streak'
        ? `Дней подряд: ${count}. ${marked ? 'Сегодня отмечено.' : 'Сегодня пока без отметки.'}`
        : count === null ? 'Пока нет отметок.' : `Дней с последней отметки: ${count}.`;
    const button = habit.mode === 'since_event' ? 'Отметить событие сегодня' : 'Отметить выполнение сегодня';
    return {
        responseText: `${habit.title}\n${value}\nПоследняя отметка: ${last ?? 'нет'}.\nМожно написать «отметь сегодня: ${habit.title}».`,
        keyboard: new InlineKeyboard().text(button, `habit:${habit.id}:${today}`),
        operationStatus: 'ok', skipOptionalFollowups: true,
    };
}

export function isHabitCard(result: ProcessingResult): boolean {
    const button = result.keyboard?.inline_keyboard[0]?.[0];
    return !!button && 'callback_data' in button && mark.test(button.callback_data);
}

/** Static HTML and ordinary Telegram callbacks work even without widget queries. */
export async function sendHabitCard(api: Api, owner: number, result: ProcessingResult, thread?: number) {
    const options = { reply_markup: result.keyboard, ...(thread ? { message_thread_id: thread } : {}) };
    if (telegramWidgetsEnabled() && result.responseText.length <= 1024) {
        const [title, ...lines] = result.responseText.split('\n');
        const html = '<!doctype html><html><body><main><strong>' + esc(title) + '</strong>' +
            lines.map(line => '<p>' + esc(line) + '</p>').join('') + '</main></body></html>';
        try {
            return await (api.raw as unknown as WidgetApi).sendWidget({
                ...options, chat_id: owner, html, caption: result.responseText,
                allow_queries: false, protect_content: true, chat_data: '{}',
            }, AbortSignal.timeout(8000));
        } catch (error) {
            const code = (error as { error_code?: number })?.error_code;
            if (!Number.isInteger(code) || code! < 400 || code! >= 500) throw error;
        }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        return await api.sendMessage(owner, result.responseText, { ...options, protect_content: true }, controller.signal);
    } finally {
        clearTimeout(timer);
    }
}

export function registerHabitCallbacks(bot: Bot<BotContext>, store = new HabitStore()): void {
    bot.callbackQuery(mark, async ctx => {
        const owner = ctx.from.id;
        if (ctx.chat?.type !== 'private' || owner !== config.allowedUserId || ctx.chat.id !== owner) {
            await ctx.answerCallbackQuery('Карточка недоступна.');
            return;
        }
        const view = await store.snapshot(owner, ctx.match[1], new Date(), { day: ctx.match[2], fromCard: true });
        if (!view || view.stale || view.invalid) {
            await ctx.answerCallbackQuery({ text: view?.stale ? 'Дата карточки прошла. Напиши, за какой день поставить отметку.' : 'Карточка недоступна.', show_alert: true });
            return;
        }
        await ctx.answerCallbackQuery(view.changed ? 'Отметка сохранена.' : 'Отметка уже есть.');
        if (!view.changed) return;
        await sendHabitCard(ctx.api, owner, habitCard(view), ctx.msg && 'message_thread_id' in ctx.msg ? ctx.msg.message_thread_id : undefined);
    });
}
