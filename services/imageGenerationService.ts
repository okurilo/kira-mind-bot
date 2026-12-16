import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppDataSource } from '../data-source';
import { RUNTIME_DATA_DIR } from '../utils/runtimeData';
import { SETTING_KEY, defaultImageSettings, parseImageSettings, readReference, defaultReferenceForName, requestImage, type CharacterReference, type ImageSettings, type ReferenceSlot } from '../ai/imageGeneration';
import { getZonedDateKey } from '../utils/time';
import { PhotoDecoderUnavailableError, validatePhotoReference } from './photoPreview';
import { config } from '../config';
import { accountPolicyFetch,withAccountImageOperation } from '../ai/accountPolicy';

let cached: ImageSettings | undefined;
let refreshedAt = 0;
let settingsRead: Promise<ImageSettings> | undefined;
export async function getImageSettings(fresh = false): Promise<ImageSettings> {
    if (!AppDataSource.isInitialized) return defaultImageSettings();
    if (!fresh && cached && Date.now() - refreshedAt < 5000) return cached;
    if (settingsRead) return settingsRead;
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            deadline.abort(new Error('Image settings timeout'));
            reject(deadline.signal.reason);
        }, 3000);
    });
    const read = AppDataSource.transaction(async tx => {
        deadline.signal.throwIfAborted();
        await tx.query("SET LOCAL statement_timeout = '1000ms'");
        deadline.signal.throwIfAborted();
        const [row] = await tx.query('SELECT value FROM bot_settings WHERE key = $1', [SETTING_KEY]);
        return row ? parseImageSettings(row.value) : defaultImageSettings();
    }).then(settings => {
        deadline.signal.throwIfAborted();
        cached = settings;
        refreshedAt = Date.now();
        return settings;
    }).finally(() => {
        // Keep all callers on this read until the transaction has returned its connection.
        clearTimeout(timer);
        settingsRead = undefined;
    });
    settingsRead = Promise.race([read, timeout]);
    return settingsRead;
}

export class CharacterReferenceRequiredError extends Error {}
export type ReferenceFraming = ReferenceSlot | 'both';

export async function loadPhotoReferences(signal?: AbortSignal) {
    let damaged = false;
    let decoderUnavailable = false;
    const load = async (slot: ReferenceSlot, fallback: string | null = null) => {
        signal?.throwIfAborted();
        try {
            const photo = await readReference(RUNTIME_DATA_DIR, fallback, slot);
            if (photo) await validatePhotoReference(photo.data, signal);
            return photo;
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof PhotoDecoderUnavailableError) decoderUnavailable = true;
            else damaged = true;
            return null;
        }
    };
    let [waist, full, side, back] = await Promise.all([load('waist'), load('full'), load('side'), load('back')]);
    const fallback = defaultReferenceForName(config.characterName);
    if (!waist && !full && !side && !back && !damaged && !decoderUnavailable && fallback) waist = await load('waist', fallback);
    return { waist, full, side, back, damaged, ...(decoderUnavailable ? { decoderUnavailable } : {}) };
}
type PhotoReferences = Awaited<ReturnType<typeof loadPhotoReferences>>;

export function referenceNotice(damaged: boolean, decoderUnavailable = false) {
    if (decoderUnavailable) return 'Сейчас не удалось проверить образец внешности. Попробуй запросить фото ещё раз.';
    return damaged
        ? 'Образцы внешности не читаются. Замени их в настройках ассистента → Личность → Внешность.'
        : 'В настройках ассистента нет образца внешности. Добавь его в разделе «Личность → Внешность».';
}

async function assertPhotoReferenceCurrent(photo: CharacterReference, slot: ReferenceSlot) {
    try {
        const fallback = photo.source === 'default' ? defaultReferenceForName(config.characterName) : null;
        const custom = fallback && (await Promise.all(
            (['full', 'side', 'back'] as const).map(view => readReference(RUNTIME_DATA_DIR, null, view))
        )).some(Boolean);
        const current = custom ? null : await readReference(RUNTIME_DATA_DIR, fallback, slot);
        if (current && current.sha256 === photo.sha256 && current.source === photo.source) return;
    } catch { /* a missing or unreadable replacement also invalidates the plan */ }
    throw new CharacterReferenceRequiredError('Образцы внешности изменились. Запроси фото ещё раз.');
}

export async function generateOpenAiImage(prompt: string, includesCharacter: boolean, framing: ReferenceFraming = 'both',
    signal?: AbortSignal, snapshot?: PhotoReferences, plannedSettings?: ImageSettings, retryDay?: string): Promise<string> {
    signal?.throwIfAborted();
    const settings = plannedSettings ?? await getImageSettings();
    const photos = includesCharacter ? snapshot ?? await loadPhotoReferences(signal) : undefined;
    signal?.throwIfAborted();
    let angleReference: { slot: 'side' | 'back'; photo: CharacterReference } | undefined;
    if (photos) {
        const angle = framing === 'side' || framing === 'back' ? framing : undefined;
        if (angle && photos[angle]) angleReference = { slot: angle, photo: photos[angle] };
        else if (!photos.waist && !photos.full) {
            if (photos.side) angleReference = { slot: 'side', photo: photos.side };
            else if (photos.back) angleReference = { slot: 'back', photo: photos.back };
        }
    }
    const reference = angleReference || framing === 'full' && photos?.full ? null : photos?.waist;
    const fullBody = angleReference || framing === 'waist' && reference ? null : photos?.full;
    if (includesCharacter && !angleReference && !reference && !fullBody) {
        throw new CharacterReferenceRequiredError(referenceNotice(!!photos?.damaged, photos?.decoderUnavailable));
    }
    return withAccountImageOperation(`image:${randomUUID()}`, () => generateImage(prompt, settings, reference, fullBody, signal, retryDay, angleReference));
}
async function generateImage(prompt: string, settings: ImageSettings, reference?: CharacterReference | null,
    fullBody?: CharacterReference | null, signal?: AbortSignal, retryDay?: string,
    angleReference?: { slot: 'side' | 'back'; photo: CharacterReference }): Promise<string> {
    signal?.throwIfAborted();
    const assertCurrent = async () => {
        signal?.throwIfAborted();
        if (angleReference) await assertPhotoReferenceCurrent(angleReference.photo, angleReference.slot);
        if (reference || fullBody) {
            await Promise.all([
                reference && assertPhotoReferenceCurrent(reference, 'waist'),
                fullBody && assertPhotoReferenceCurrent(fullBody, 'full'),
            ]);
        }
        signal?.throwIfAborted();
        if (retryDay && retryDay !== getZonedDateKey(new Date())) throw new Error('Photo retry expired');
    };
    const send = accountPolicyFetch<typeof fetch>('openai', (input, init) => fetch(input, init),
        reference || fullBody || angleReference || retryDay ? assertCurrent : undefined);
    const image = await requestImage({ settings, prompt, reference, fullBody, angleReference,
        fetchImpl: signal ? (input, init) => send(input, {
            ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }) : send,
    }).catch(error => {
        signal?.throwIfAborted();
        const cause = (error as { cause?: unknown })?.cause;
        if (cause instanceof CharacterReferenceRequiredError) throw cause;
        throw error;
    });
    signal?.throwIfAborted();
    const directory = path.join(RUNTIME_DATA_DIR, 'image-generation', 'generated');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    // Generated photos are transient. The canonical reference is kept separately.
    for (const name of await fs.readdir(directory)) {
        signal?.throwIfAborted();
        if (!/^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(name)) continue;
        const file = path.join(directory, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > 24 * 60 * 60_000) await fs.unlink(file).catch(() => {});
    }
    signal?.throwIfAborted();
    const filename = path.join(directory, `${randomUUID()}.${image.mime === 'image/jpeg' ? 'jpg' : image.mime === 'image/png' ? 'png' : 'webp'}`);
    const file = await fs.open(filename, 'wx', 0o600);
    try {
        await file.writeFile(image.data, { signal }).finally(() => file.close());
        signal?.throwIfAborted();
    } catch (error) {
        await fs.unlink(filename).catch(() => {});
        signal?.throwIfAborted();
        throw error;
    }
    return filename;
}
