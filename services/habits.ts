import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { AppDataSource } from '../data-source';
import { RecurringTaskEntity } from '../entity/RecurringTaskEntity';
import type { RecurringTaskSchedule } from '../types/recurringTaskTypes';
import { getActiveBotProfile } from '../utils/botIdentity';
import { computeNextRecurringRun } from '../utils/recurringTaskSchedule';
import { getZonedDateKey } from '../utils/time';

export type HabitMode = 'streak' | 'since_event';
export interface Habit {
    id: string;
    title: string;
    mode: HabitMode;
    timezone: string;
}

export const habitIdPattern = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
export const habitId = new RegExp('^' + habitIdPattern + '$', 'u');
const dayMs = 86_400_000;

export async function ensureHabitSchema(db: Pick<EntityManager, 'query'>): Promise<void> {
    await db.query(`CREATE TABLE IF NOT EXISTS habits (
        id uuid PRIMARY KEY, profile text NOT NULL, owner bigint NOT NULL, title text NOT NULL,
        timezone text NOT NULL, mode text NOT NULL CHECK (mode IN ('streak', 'since_event'))
    )`);
    await db.query('CREATE INDEX IF NOT EXISTS habits_owner ON habits (profile, owner)');
    await db.query(`CREATE TABLE IF NOT EXISTS habit_marks (
        habit_id uuid NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
        day date NOT NULL, PRIMARY KEY (habit_id, day)
    )`);
}

export function habitDay(value: string, today: string): string | undefined {
    value = value.trim().toLowerCase().replace(/[.!]$/u, '');
    if (value === 'today' || value === 'сегодня') return today;
    if (value === 'yesterday' || value === 'вчера') return previousDay(today);
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || value < '0001-01-01' || value > today) return;
    const time = Date.parse(value);
    if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value) return value;
}

function previousDay(day: string): string {
    return new Date(Date.parse(day) - dayMs).toISOString().slice(0, 10);
}

export function habitCount(mode: HabitMode, dates: readonly string[], today: string) {
    const days = new Set(dates.filter(day => day <= today));
    const last = [...days].sort().at(-1);
    const marked = days.has(today);
    if (mode === 'since_event') return { marked, last, count: last ? (Date.parse(today) - Date.parse(last)) / dayMs : null };
    let count = 0;
    for (let cursor = marked ? today : previousDay(today); days.has(cursor); cursor = previousDay(cursor)) count++;
    return { marked, last, count };
}

export class HabitStore {
    constructor(private db = AppDataSource, private profile = getActiveBotProfile()) {}

    async list(owner: number): Promise<Habit[]> {
        return this.db.query('SELECT id,title,mode,timezone FROM habits WHERE profile=$1 AND owner=$2 ORDER BY title,id', [this.profile, owner]);
    }

    async create(owner: number, title: string, mode: HabitMode, timezone: string, day?: string): Promise<Habit> {
        return this.db.transaction(async db => {
            const id = randomUUID();
            await db.query('INSERT INTO habits (id,profile,owner,title,mode,timezone) VALUES ($1,$2,$3,$4,$5,$6)',
                [id, this.profile, owner, title, mode, timezone]);
            if (day) await db.query('INSERT INTO habit_marks (habit_id,day) VALUES ($1,$2)', [id, day]);
            return { id, title, mode, timezone };
        });
    }

    private async owned(db: EntityManager, owner: number, id: string, lock = false): Promise<Habit | undefined> {
        const [habit] = await db.query('SELECT id,title,mode,timezone FROM habits WHERE profile=$1 AND owner=$2 AND id=$3' +
            (lock ? ' FOR UPDATE' : ''), [this.profile, owner, id]);
        return habit;
    }

    async snapshot(owner: number, id: string, now: Date, edit?: { day: string; remove?: boolean; fromCard?: boolean }) {
        return this.db.transaction(async db => {
            const habit = await this.owned(db, owner, id, Boolean(edit));
            if (!habit) return;
            const today = getZonedDateKey(now, habit.timezone);
            const day = edit && habitDay(edit.day, today);
            const stale = Boolean(edit?.fromCard && edit.day !== today);
            let changed = false;
            if (edit && day && !stale) {
                if (edit.remove) await db.query('DELETE FROM habit_marks WHERE habit_id=$1 AND day=$2', [id, day]);
                else changed = (await db.query('INSERT INTO habit_marks (habit_id,day) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING day', [id, day])).length > 0;
            }
            const dates: Array<{ day: string }> = await db.query('SELECT day::text AS day FROM habit_marks WHERE habit_id=$1', [id]);
            return { habit, today, ...habitCount(habit.mode, dates.map(row => row.day), today), changed, stale, invalid: Boolean(edit && !day) };
        });
    }

    async schedule(owner: number, id: string, time: string | null, now: Date): Promise<boolean> {
        return this.db.transaction(async db => {
            const habit = await this.owned(db, owner, id, true);
            if (!habit) return false;
            const tasks = db.getRepository(RecurringTaskEntity);
            const key = { id, userId: owner, chatId: owner, profile: this.profile };
            const task = await tasks.findOne({ where: key, lock: { mode: 'pessimistic_write' } });
            if (task?.lockedAt && Date.now() - new Date(task.lockedAt).getTime() < 30 * 60_000) return false;
            if (time === null) {
                await tasks.delete(key);
                return true;
            }
            const [hour, minute] = time.split(':').map(Number);
            const schedule: RecurringTaskSchedule = { type: 'daily', hour, minute, anchorDate: getZonedDateKey(now, habit.timezone) };
            await tasks.save({
                ...task, ...key, title: habit.title, chatType: 'private', prompt: habitSchedulePrompt(id),
                timezone: habit.timezone, schedule, status: 'active', lockedAt: null as never,
                nextRunAt: computeNextRecurringRun(schedule, now, habit.timezone),
                runCount: task?.runCount ?? 0, consecutiveFailures: 0,
            });
            return true;
        });
    }
}
export const habitSchedulePrompt = (id: string) => 'habits:show:' + id;
export type HabitSnapshot = NonNullable<Awaited<ReturnType<HabitStore['snapshot']>>>;
