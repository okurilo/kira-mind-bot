import { Bot, InlineKeyboard } from 'grammy';
import { config } from '../config';
import type { BotContext } from '../types';
import { getBackgroundFeaturePreference, isBackgroundFeatureEnabled, setBackgroundFeatureEnabled } from '../services/backgroundFeatureService';
import { listTopics, MAX_TOPICS, removeTopic, subscribeTopic } from '../services/topicTracker';
import { esc, heading, paragraph, sendStructured, type RichBlock } from '../utils/richMessage';

function owner(ctx: BotContext) {
    return config.allowedUserId > 0 && ctx.chat?.type === 'private'
        && ctx.chat.id === config.allowedUserId && ctx.from?.id === config.allowedUserId;
}

async function menu(ctx: BotContext, notice = '') {
    const topics = await listTopics(config.allowedUserId);
    const saved = await getBackgroundFeaturePreference('telegramTopics');
    const active = await isBackgroundFeatureEnabled('telegramTopics');
    const keyboard = new InlineKeyboard();
    const status = !saved ? 'выключены' : active ? 'включены' : 'на паузе';
    const blocks: RichBlock[] = [heading(`💬 Сводки тем · ${status}`, 3)];
    if (notice) blocks.push(paragraph(esc(notice)));
    if (saved && !active) blocks.push(paragraph('Проверь личную сессию Telegram, фоновое чтение и режим экономии /budget.'));
    topics.forEach((topic, index) => {
        blocks.push(paragraph(`${index + 1}. ${esc(topic.forum)} · <b>${esc(topic.title)}</b>`));
        keyboard.text(`Удалить №${index + 1}`, `topic:remove:${topic.token}`).row();
    });
    blocks.push(paragraph('Добавить тему по ссылке из Telegram можно командой <code>/topics https://t.me/forumname/123</code>. Подойдёт и ссылка вида <code>https://t.me/c/1234567890/123</code>.'),
        paragraph(`Выбрано тем ${topics.length} из ${MAX_TOPICS}. Раз в 15 минут проверяю до двух тем. Для AI-сводки беру до 20 новых сообщений каждой темы. Пишу только о важном.`),
        paragraph('Команда /topics on разрешает анализ всех выбранных тем, включая добавленные позже. Команда /topics off приостанавливает сводки, сохраняя список.'));
    await sendStructured(ctx.api as any, config.allowedUserId, blocks, topics.length ? { replyMarkup: keyboard } : {});
}

export function registerTopicCommands(bot: Bot<BotContext>) {
    bot.command('topics', async ctx => {
        if (!owner(ctx)) return;
        const arg = ctx.match.trim();
        try {
            if (arg === 'on' || arg === 'off') {
                await setBackgroundFeatureEnabled('telegramTopics', arg === 'on');
                return await menu(ctx, arg === 'on' ? 'Разрешение на AI-сводки сохранено.' : 'Сводки тем выключены.');
            }
            if (!arg) return await menu(ctx);
            const result = await subscribeTopic(config.allowedUserId, arg);
            const notices = {
                added: 'Тема добавлена. Настройки фонового чтения не изменились.',
                duplicate: 'Эта тема уже в списке.',
                full: 'Список заполнен. Удали одну из тем и повтори команду.',
                unavailable: 'Личная сессия Telegram недоступна.',
                invalid: 'Нужна ссылка на отдельную тему форума, кроме общей.',
            };
            await menu(ctx, notices[result]);
        } catch { await ctx.reply('Не удалось открыть список или проверить тему. Проверь доступ к форуму и ссылку через личную сессию Telegram.'); }
    });
    bot.callbackQuery(/^topic:remove:([a-f0-9-]{36})$/, async ctx => {
        if (!owner(ctx)) return;
        const removed = await removeTopic(config.allowedUserId, ctx.match[1]);
        await ctx.answerCallbackQuery(removed ? 'Тема удалена' : 'Тема уже удалена');
        await menu(ctx);
    });
}
