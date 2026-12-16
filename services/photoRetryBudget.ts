import { addAbortListener } from 'node:events';
import { AppDataSource } from '../data-source';
import { scopedBotKey } from '../utils/botIdentity';
import { getZonedDateKey } from '../utils/time';

/** A committed or uncertain reservation is never refunded. Return the usable reservation day. */
export async function reservePhotoRetry(signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted || !AppDataSource.isInitialized) return undefined;
    const timeout = AbortSignal.timeout(1500);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
        const stopped = new Promise<undefined>(resolve => {
            listener = addAbortListener(deadline, () => resolve(undefined));
        });
        const reserved = AppDataSource.transaction(async tx => {
            deadline.throwIfAborted();
            await tx.query("SET LOCAL statement_timeout = '1000ms'");
            deadline.throwIfAborted();
            const day = getZonedDateKey(new Date());
            const rows = await tx.query(`
                INSERT INTO bot_settings (key, value, "updatedAt") VALUES ($1, $2 || ':1', now())
                ON CONFLICT (key) DO UPDATE SET "updatedAt" = now(),
                    value = CASE WHEN bot_settings.value = EXCLUDED.value THEN $2 || ':2' ELSE EXCLUDED.value END
                WHERE bot_settings.value = EXCLUDED.value OR
                    (bot_settings.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}:[12]$' AND left(bot_settings.value, 10) < $2)
                RETURNING key`, [scopedBotKey('photo:retry-budget'), day]);
            deadline.throwIfAborted();
            return rows.length === 1 ? day : undefined;
        });
        const day = await Promise.race([stopped, reserved]);
        return !deadline.aborted && day === getZonedDateKey(new Date()) ? day : undefined;
    } catch {
        return undefined;
    } finally {
        listener?.[Symbol.dispose]();
    }
}
