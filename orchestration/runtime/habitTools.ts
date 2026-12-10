import { USER_TIMEZONE } from '../../constants';
import { habitCard } from '../../handlers/habitCards';
import { habitDay, HabitStore, type Habit, type HabitMode } from '../../services/habits';
import { getZonedDateKey } from '../../utils/time';
import { objectSchema, textSchema } from './registry';
import type { ToolDefinition, ToolOutput } from './types';

export type HabitAction = 'show' | 'create' | 'mark' | 'unmark' | 'schedule' | 'unschedule';
const writeActions: HabitAction[] = ['create', 'mark', 'unmark', 'schedule', 'unschedule'];
const date = textSchema('Сегодня = today, вчера = yesterday, иначе YYYY-MM-DD. Используй дату, указанную владельцем.', 10);
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').trim();
const ask = (question: string, data?: unknown): ToolOutput => ({
    status: 'needs_input', summary: question, question, data, result: { responseText: question },
});
const failed = (summary: string): ToolOutput => ({ status: 'failed', summary, result: { responseText: summary } });

export function habitTools(store = new HabitStore()): ToolDefinition[] {
    const selection = { query: textSchema('Название привычки или ID из результатов habits.show. Пропусти, чтобы выбрать из своих привычек.', 120) };
    return [{
        name: 'habits.show', skill: 'habits', ownerOnly: true, privateOnly: true, effect: 'read',
        description: 'Показать счётчик привычки или список привычек владельца.',
        inputSchema: objectSchema(selection, []),
        async execute(args, ctx) {
            const habits = await store.list(ctx.ctx.from!.id);
            if (!habits.length) return failed('Привычек пока нет. Можно написать «отслеживай дни, когда я читаю».');
            const selected = selectHabit(habits, args.query, ctx.clarificationObservation?.data, ctx.continuationAnswer);
            if (!selected) return choose(habits);
            const view = await store.snapshot(ctx.ctx.from!.id, selected.id, new Date());
            if (!view) return failed('Привычка недоступна.');
            const result = habitCard(view);
            return { status: 'ok', summary: result.responseText, data: selected, result };
        },
    }, {
        name: 'habits.change', skill: 'habits', ownerOnly: true, privateOnly: true, effect: 'state',
        description: 'Выполнить явно запрошенное создание, отметку, удаление отметки или настройку ежедневной карточки.',
        inputSchema: objectSchema({
            ...selection, action: { type: 'string', enum: writeActions },
            mode: { type: 'string', enum: ['streak', 'since_event'] }, day: date,
            time: textSchema('Явно указанное локальное время HH:mm.', 5),
        }, ['action']),
        async execute(args, ctx) {
            const action = args.action as HabitAction;
            if (![ctx.classification, ...(ctx.classification.subIntents ?? [])].some(item =>
                item.intent === 'ПРИВЫЧКИ' && item.details?.habitAction === action)) return failed('Для изменения нужна явная просьба владельца.');
            if (ctx.isForwarded || ctx.recurringTaskRun) return failed('Отметку может изменить владелец в личном диалоге.');
            const owner = ctx.ctx.from!.id;
            const now = new Date();
            const prior = ctx.clarificationObservation?.data as { id?: string; field?: string; title?: string } | undefined;
            const answer = ctx.continuationAnswer?.trim();
            const supplied = (field: string) => prior?.field === field && answer ? answer : String(args[field] ?? '');
            if (action === 'create') {
                const title = (prior?.title ?? supplied('query')).trim();
                if (!title || title.length > 120 || /[\r\n\x00]/u.test(title)) return ask('Как назвать привычку?', { field: 'query' });
                const mode = args.mode as HabitMode | undefined;
                if (!mode) return failed('Уточни, нужен счётчик серии или дней с последнего события.');
                const day = habitDay(supplied('day'), getZonedDateKey(now, USER_TIMEZONE));
                if (!day && (mode === 'since_event' || supplied('day')))
                    return ask('Когда было событие? Напиши «сегодня», «вчера» или дату ГГГГ-ММ-ДД.', { field: 'day', title });
                const habit = await store.create(owner, title, mode, USER_TIMEZONE, day);
                const view = await store.snapshot(owner, habit.id, now);
                if (!view) return failed('Не удалось показать сохранённую привычку.');
                return cardOutput(view);
            }
            const habits = await store.list(owner);
            if (!habits.length) return failed('Привычек пока нет.');
            const selected = selectHabit(habits, prior?.id ?? args.query, ctx.clarificationObservation?.data, answer);
            if (!selected) return choose(habits);
            if (action === 'schedule' || action === 'unschedule') {
                const time = supplied('time');
                if (action === 'schedule' && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(time))
                    return ask('Во сколько присылать карточку? Напиши время в формате ЧЧ:ММ.', { id: selected.id, field: 'time' });
                if (!await store.schedule(owner, selected.id, action === 'schedule' ? time : null, now))
                    return failed('Не удалось изменить расписание. Возможно, карточка сейчас отправляется.');
                const summary = action === 'schedule' ? `Карточка «${selected.title}» будет приходить ежедневно в ${time} (${selected.timezone}).`
                    : `Рассылка «${selected.title}» отключена. Отметки сохранены.`;
                return { status: 'ok', summary, result: { responseText: summary } };
            }
            const day = habitDay(supplied('day') || (action === 'mark' ? 'today' : ''), getZonedDateKey(now, selected.timezone));
            if (!day) return ask('За какую дату изменить отметку? Напиши «сегодня», «вчера» или дату ГГГГ-ММ-ДД.', { id: selected.id, field: 'day' });
            const view = await store.snapshot(owner, selected.id, now, { day, remove: action === 'unmark' });
            return view ? cardOutput(view) : failed('Привычка недоступна.');
        },
    }];
}

function cardOutput(view: NonNullable<Awaited<ReturnType<HabitStore['snapshot']>>>): ToolOutput {
    const result = habitCard(view);
    return { status: 'ok', summary: result.responseText, result, data: view.habit };
}

function selectHabit(habits: Habit[], query: unknown, prior: unknown, answer?: string): Habit | undefined {
    const choices = (prior as { choices?: string[] } | undefined)?.choices;
    if (choices && answer) {
        const ordinal = /^\d{1,2}$/u.test(answer.trim()) ? Number(answer.trim()) : 0;
        if (ordinal) return habits.find(item => item.id === choices[ordinal - 1]);
        query = answer;
        habits = habits.filter(item => choices.includes(item.id));
    }
    if (typeof query !== 'string' || !query.trim()) return habits.length === 1 ? habits[0] : undefined;
    const matches = habits.filter(item => item.id === query || normalize(item.title) === normalize(query));
    return matches.length === 1 ? matches[0] : undefined;
}

function choose(habits: Habit[]): ToolOutput {
    const options = habits.slice(0, 10);
    return ask('Какую привычку выбрать? Ответь номером.\n' + options.map((item, index) =>
        `${index + 1}. ${item.title} · ${item.mode === 'streak' ? 'серия' : 'дни с события'}`).join('\n'),
    { choices: options.map(item => item.id) });
}
