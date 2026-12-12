import { LessThanOrEqual } from "typeorm";
import { AppDataSource } from "../data-source";
import { RecurringTaskEntity } from "../entity/RecurringTaskEntity";
import type { RecurringTask, RecurringTaskStatus } from "../types/recurringTaskTypes";
import { getActiveBotProfile } from "../utils/botIdentity";
import { computeNextRecurringRun } from "../utils/recurringTaskSchedule";

export const RECURRING_TASK_STALE_LOCK_MS = 30 * 60 * 1000;

function repo() {
    return AppDataSource.getRepository(RecurringTaskEntity);
}

// A worker can only renew or finish its own live claim. A stale claim may already have been replaced.
function claimedUpdate(id: string, lockedAt: Date | null) {
    return repo().createQueryBuilder().update(RecurringTaskEntity)
        .where({ id, profile: getActiveBotProfile(), status: 'active' })
        .andWhere('"lockedAt" = :claim AND "lockedAt" > :staleBefore', {
            claim: lockedAt, staleBefore: new Date(Date.now() - RECURRING_TASK_STALE_LOCK_MS),
        });
}

function normalize(entity: RecurringTaskEntity): RecurringTask {
    return {
        ...entity,
        chatId: Number(entity.chatId),
        userId: Number(entity.userId),
        nextRunAt: new Date(entity.nextRunAt),
        lastRunAt: entity.lastRunAt ? new Date(entity.lastRunAt) : undefined,
        lastCompletedAt: entity.lastCompletedAt ? new Date(entity.lastCompletedAt) : undefined,
        lockedAt: entity.lockedAt ? new Date(entity.lockedAt) : undefined,
        createdAt: new Date(entity.createdAt),
        updatedAt: new Date(entity.updatedAt),
    };
}

export const RecurringTaskRepository = {
    async create(task: RecurringTask): Promise<RecurringTask> {
        return normalize(await repo().save(task));
    },

    async findById(id: string, chatId?: number): Promise<RecurringTask | undefined> {
        const entity = await repo().findOne({
            where: {
                id,
                profile: getActiveBotProfile(),
                ...(chatId == null ? {} : { chatId }),
            },
        });
        return entity ? normalize(entity) : undefined;
    },

    async listByChatId(chatId: number): Promise<RecurringTask[]> {
        const entities = await repo().find({
            where: { profile: getActiveBotProfile(), chatId },
            order: { createdAt: "DESC" },
        });
        return entities.map(normalize);
    },

    async update(
        id: string,
        patch: Partial<Pick<
            RecurringTask,
            "title" | "prompt" | "contextHistory" | "schedule" | "timezone" | "status" | "nextRunAt" |
            "lastRunAt" | "lastCompletedAt" | "lockedAt" | "lastResult" | "lastError" |
            "consecutiveFailures" | "runCount"
        >>,
        chatId?: number,
        claim?: Date | null,
    ): Promise<RecurringTask | undefined> {
        const staleBefore = new Date(Date.now() - RECURRING_TASK_STALE_LOCK_MS);
        const builder = claim !== undefined ? claimedUpdate(id, claim) : repo().createQueryBuilder()
            .update(RecurringTaskEntity)
            .where({ id, profile: getActiveBotProfile() })
            .andWhere('("lockedAt" IS NULL OR "lockedAt" <= :staleBefore)', { staleBefore });
        builder.set({ ...patch, lockedAt: null as never });
        if (chatId != null) {
            builder.andWhere('"chatId" = :chatId', { chatId });
        }
        const result = await builder.execute();
        return result.affected ? this.findById(id, chatId) : undefined;
    },

    // Keep the worker lock until completion, but consume the slot before contacting Telegram.
    async advanceSlot(id: string, scheduledFor: Date, nextRunAt: Date, claim: Date | null): Promise<boolean> {
        const result = await claimedUpdate(id, claim)
            .set({ nextRunAt, lastRunAt: scheduledFor })
            // PostgreSQL NOW() from "run now" can have sub-millisecond precision.
            .andWhere(`date_trunc('milliseconds', "nextRunAt") = :scheduledFor`, { scheduledFor }).execute();
        return result.affected === 1;
    },

    async completeRun(id: string, values: {
        claim: Date | null;
        scheduledFor: Date;
        completedAt: Date;
        nextRunAt: Date;
        lastResult: string;
        runCount: number;
    }): Promise<boolean> {
        const result = await claimedUpdate(id, values.claim)
            .set({
                lastRunAt: values.scheduledFor,
                lastCompletedAt: values.completedAt,
                nextRunAt: values.nextRunAt,
                lastResult: values.lastResult,
                lastError: null as any,
                consecutiveFailures: 0,
                runCount: values.runCount,
                lockedAt: null as any,
            })
            .execute();
        return result.affected === 1;
    },

    async failRun(id: string, values: {
        claim: Date | null;
        scheduledFor: Date;
        nextRunAt: Date;
        error: string;
        consecutiveFailures: number;
        pauseAfterFailure: boolean;
    }): Promise<RecurringTask | undefined> {
        const result = await claimedUpdate(id, values.claim)
            .set({
                lastRunAt: values.scheduledFor,
                nextRunAt: values.nextRunAt,
                lastError: values.error,
                consecutiveFailures: values.consecutiveFailures,
                ...(values.pauseAfterFailure ? { status: "paused" as RecurringTaskStatus } : {}),
                lockedAt: null as any,
            })
            .execute();
        return result.affected ? this.findById(id) : undefined;
    },

    async refreshLock(id: string, claim: Date, now = new Date()): Promise<Date | null> {
        const result = await claimedUpdate(id, claim).set({ lockedAt: now }).execute();
        return result.affected ? now : null;
    },

    async setStatus(id: string, status: RecurringTaskStatus, chatId?: number): Promise<RecurringTask | undefined> {
        const task = await this.findById(id, chatId);
        if (!task) return undefined;
        const nextRunAt = status === "active" && task.nextRunAt.getTime() <= Date.now()
            ? computeNextRecurringRun(task.schedule, new Date(), task.timezone)
            : task.nextRunAt;
        return this.update(id, { status, nextRunAt }, chatId);
    },

    async delete(id: string, chatId?: number): Promise<boolean> {
        const staleBefore = new Date(Date.now() - RECURRING_TASK_STALE_LOCK_MS);
        const builder = repo().createQueryBuilder()
            .delete()
            .from(RecurringTaskEntity)
            .where('"id" = :id AND "profile" = :profile', {
                id,
                profile: getActiveBotProfile(),
            })
            .andWhere('("lockedAt" IS NULL OR "lockedAt" <= :staleBefore)', { staleBefore });
        if (chatId != null) {
            builder.andWhere('"chatId" = :chatId', { chatId });
        }
        const result = await builder.execute();
        return Boolean(result.affected);
    },

    async requestRunNow(id: string, chatId?: number): Promise<RecurringTask | undefined> {
        const staleBefore = new Date(Date.now() - RECURRING_TASK_STALE_LOCK_MS);
        const builder = repo().createQueryBuilder()
            .update(RecurringTaskEntity)
            .set({ status: "active", nextRunAt: new Date(), lockedAt: null as any })
            .where('"id" = :id AND "profile" = :profile', {
                id,
                profile: getActiveBotProfile(),
            })
            .andWhere('("lockedAt" IS NULL OR "lockedAt" <= :staleBefore)', { staleBefore });
        if (chatId != null) {
            builder.andWhere('"chatId" = :chatId', { chatId });
        }
        const result = await builder.execute();
        return result.affected ? this.findById(id, chatId) : undefined;
    },

    async claimDue(now = new Date(), limit = 3): Promise<RecurringTask[]> {
        return AppDataSource.transaction(async (manager) => {
            const repository = manager.getRepository(RecurringTaskEntity);
            const staleBefore = new Date(now.getTime() - RECURRING_TASK_STALE_LOCK_MS);
            const tasks = await repository.createQueryBuilder("task")
                .setLock("pessimistic_write")
                .setOnLocked("skip_locked")
                .where("task.profile = :profile", { profile: getActiveBotProfile() })
                .andWhere("task.status = :status", { status: "active" })
                .andWhere("task.nextRunAt <= :now", { now })
                .andWhere("(task.lockedAt IS NULL OR task.lockedAt <= :staleBefore)", { staleBefore })
                .orderBy("task.nextRunAt", "ASC")
                .limit(limit)
                .getMany();

            if (tasks.length === 0) return [];
            for (const task of tasks) task.lockedAt = now;
            await repository.save(tasks);
            return tasks.map(normalize);
        });
    },

    async loadDueWithoutLock(now = new Date()): Promise<RecurringTask[]> {
        const entities = await repo().find({
            where: {
                profile: getActiveBotProfile(),
                status: "active",
                nextRunAt: LessThanOrEqual(now),
            },
        });
        return entities.map(normalize);
    },
};
