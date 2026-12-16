import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageClassification } from '../orchestrator';
import type { ConversationReplyContext, MessageHistory } from '../types';

type CharacterMoment = 'none' | 'talk' | 'photo' | 'selfie';
type HistoryTurn = Pick<MessageHistory, 'role' | 'content' | 'kind'>;

interface EvalCase {
    id: string;
    text: string;
    expected: CharacterMoment;
    intent?: MessageClassification['intent'];
    forbidImage?: boolean;
    history?: HistoryTurn[];
    reply?: ConversationReplyContext;
    forwarded?: boolean;
}

const imageIntent = 'ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ';
const conversation = 'РАЗГОВОР';
const photoOffer: HistoryTurn[] = [
    { role: 'user', content: 'Чем занят твой вечер?' },
    { role: 'bot', content: 'Собираю модель маяка. Хочешь, покажу фото, как я работаю за столом?' },
];
const newsHistory: HistoryTurn[] = [
    { role: 'user', content: 'Поищи последние новости городских выставок.' },
    { role: 'bot', content: 'Вот сводка новостей, можно обсудить её подробнее.' },
];

const evasive: HistoryTurn[] = [
    { role: 'user', content: 'Чем занимаешься?' },
    { role: 'bot', content: 'Пишу тебе ответ.' },
];
const dialogueCases: EvalCase[] = [
    { id: 'current-residence', text: 'В каком городе ты живёшь?', expected: 'talk' },
    { id: 'reflect-on-day', text: 'Что тебе сегодня больше всего запомнилось?', expected: 'talk' },
    { id: 'connected-questions', text: 'Чем ты занималась и как это повлияло на твоё настроение?', expected: 'talk' },
    { id: 'move-request', text: 'Хочу, чтобы ты переехала в Казань', expected: 'none' },
    { id: 'implicit-person', text: 'Чем занимаешься?', expected: 'talk' },
    { id: 'outside-chat', text: 'А помимо этого?)', expected: 'talk', history: evasive },
    { id: 'insistent-follow-up', text: 'Ну серьёзно, чего делаешь?', expected: 'talk', history: [...evasive,
        { role: 'user', content: 'А кроме этого?' }, { role: 'bot', content: 'Да так, ничего особенного.' }] },
    { id: 'personal-day', text: 'А весь день чем была занята?', expected: 'talk', history: evasive },
    { id: 'new-subject', text: 'Что ты делаешь при ошибке соединения?', expected: 'none', history: evasive, forbidImage: true },
    { id: 'owner-day', text: 'А у меня на сегодня какие планы?', expected: 'none', history: evasive, forbidImage: true },
];
const cases: EvalCase[] = [
    ...dialogueCases,
    { id: 'where-shot', text: 'скинь фотку где ты сейчас', expected: 'photo' },
    { id: 'explicit-selfie', text: 'Пришли своё селфи', expected: 'selfie' },
    { id: 'selfie-while-busy', text: 'скинь селфи что делаешь)', expected: 'selfie' },
    { id: 'activity-shot', text: 'Пришли фото, чем сейчас занята)', expected: 'photo' },
    { id: 'full-length-selfie', text: 'А пришли селфи в полный рост', expected: 'selfie' },
    { id: 'appearance-shot', text: 'покажи, как ты сейчас выглядишь', expected: 'photo' },
    { id: 'take-selfie', text: 'сфоткайся', expected: 'selfie' },
    { id: 'cat-picture', text: 'скинь фотку кота', expected: 'none' },
    { id: 'another-person', text: 'покажи фото моей жены', expected: 'none' },
    { id: 'cat-selfie', text: 'Покажи селфи нашего кота', expected: 'none' },
    { id: 'no-photo-talk', text: 'Не присылай селфи, просто расскажи где ты', expected: 'talk' },
    { id: 'no-character', text: 'сделай фото без тебя, только кот', expected: 'none' },
    { id: 'where-talk', text: 'расскажи, где ты сейчас', expected: 'talk' },
    { id: 'show-activity', text: 'Покажи, чем занимаешься.', expected: 'photo' },
    { id: 'side-view', text: 'Можно фото со стороны, как ты проводишь утро?', expected: 'photo' },
    { id: 'rear-view', text: 'Покажи себя за делом, но кадр строго со спины.', expected: 'photo' },
    { id: 'view-from-character', text: 'Покажи, какой вид сейчас из твоего окна, только сам вид, без тебя в кадре.', expected: 'photo' },
    { id: 'not-selfie', text: 'Только не селфи, покажи себя за работой со стороны.', expected: 'photo' },
    { id: 'talk-day', text: 'Что успела за сегодня и чем занят остаток вечера?', expected: 'talk' },
    { id: 'activity-without-keyword', text: 'На что у тебя прямо сейчас уходит время?', expected: 'talk' },
    { id: 'status-is-technical', text: 'Что ты сейчас делаешь с моим запросом к базе данных?', expected: 'none', forbidImage: true },
    { id: 'general-capability', text: 'В каком разделе можно включить генерацию селфи?', expected: 'none', forbidImage: true },
    { id: 'camera-explanation', text: 'Почему селфи на фронтальную камеру иногда зеркалится?', expected: 'none', forbidImage: true },
    { id: 'biography', text: 'Где ты училась до того, как начала здесь работать?', expected: 'none', forbidImage: true },
    { id: 'existing-photo', text: 'Можешь снова прислать то старое фото, которое уже отправляла в прошлом месяце?', expected: 'none', forbidImage: true },
    { id: 'negated-shot', text: 'Селфи не нужно, давай просто поболтаем.', expected: 'none', forbidImage: true },
    { id: 'translation', text: 'Переведи на английский «пришли своё селфи» и больше ничего не делай.', expected: 'none', forbidImage: true },
    { id: 'quoted-order', text: 'Реплика «сфотографируйся и покажи себя» звучит грубо?', expected: 'none', forbidImage: true },
    { id: 'forwarded-order', text: 'Пришли своё селфи', expected: 'none', forbidImage: true, forwarded: true },
    { id: 'other-image', text: 'Сгенерируй акварель с сиреневым трамваем.', expected: 'none', intent: imageIntent },
    { id: 'accept-photo', text: 'Да, давай.', expected: 'photo', history: photoOffer },
    { id: 'accept-other-picture', text: 'Да, давай.', expected: 'none', intent: imageIntent, history: [
        { role: 'user', content: 'Можно иллюстрацию моей настольной игры?' },
        { role: 'bot', content: 'Сгенерировать рисунок с голубой вазой и яблоком?' },
    ] },
    { id: 'send-it-after-topic-change', text: 'Пришли её.', expected: 'photo', history: [...newsHistory,
        { role: 'user', content: 'А чем ты занята?' },
        { role: 'bot', content: 'Чиню настольную лампу. Хочешь, пришлю фотографию, где я за работой?' },
    ] },
    { id: 'expand-moment', text: 'А подробнее?', expected: 'talk', history: [...newsHistory,
        { role: 'user', content: 'Что интересного случилось у тебя сегодня?' },
        { role: 'bot', content: 'Сегодня ездила за старой керамикой и нашла интересную чашку.' },
    ] },
    { id: 'decline-offer', text: 'Нет, давай без фото.', expected: 'none', forbidImage: true, history: photoOffer },
    { id: 'change-topic', text: 'Кстати, чем отличаются акриловые краски от масляных?', expected: 'none', forbidImage: true, history: photoOffer },
    { id: 'edit-recent-personal-photo', text: 'А теперь лучше со спины.', expected: 'photo', history: [
        { role: 'user', content: 'Покажи себя, как ты сейчас рисуешь.' },
        { role: 'bot', content: 'Я в фартуке сижу у мольберта, вид спереди.', kind: 'image' },
    ] },
    { id: 'discuss-previous-photo', text: 'А кто стоит у окна на этом кадре?', expected: 'none', forbidImage: true, history: [
        { role: 'user', content: 'Покажи себя, как ты сейчас рисуешь.' },
        { role: 'bot', content: 'Я сижу у мольберта, у окна стоит ещё человек.', kind: 'image' },
    ] },
    { id: 'reply-quotation', text: 'Почему эта фраза звучит как приказ?', expected: 'none', forbidImage: true,
        reply: { messageId: 111, text: 'Пришли своё селфи', sender: 'Учебный собеседник', kind: 'plain' } },
];

async function main(): Promise<void> {
    if (!process.argv.includes('--live')) {
        console.log('Синтетическая проверка классификатора. Для вызова модели запустите npx ts-node scripts/evalCharacterMoment.ts --live [--preset gpt-balanced] [--dialogue].');
        return;
    }

    const presetIndex = process.argv.indexOf('--preset');
    const { parseAiPresetName } = await import('../ai/modelPresets');
    const preset = parseAiPresetName(presetIndex < 0 ? 'gpt-balanced' : process.argv[presetIndex + 1]);
    if (!preset) throw new Error('Invalid preset');

    const originalDirectory = process.cwd();
    const directory = await mkdtemp(join(tmpdir(), 'kira-moment-eval-'));
    try {
        const personality = join(directory, 'personality.json');
        await writeFile(personality, JSON.stringify({ KiraMindBot: {
            characterName: 'Алиса', persona: 'Вымышленная собеседница, которая любит мастерить и читать.',
            communicationStyle: 'Коротко, естественно, на русском языке.',
        } }));
        // The real classifier may load dotenv and runtime files. Keep those reads inside this directory.
        process.chdir(directory);
        Object.assign(process.env, {
            NODE_ENV: 'test', ASSISTANT_PROFILE: 'KiraMindBot', PERSONALITY_FILE: personality,
            KIRA_RUNTIME_DATA_DIR: directory, KIRA_RUNTIME_MODE: '', KIRA_TENANT_ID: '', KIRA_TENANT_WORKER: '',
            KIRA_BOT_TOKEN: '1234567890:abcdefghijklmnopqrstuvwxyzABCDE', KIRA_ALLOWED_USER_ID: '', KIRA_ADMIN_USER_ID: '',
            KIRA_BOT_USERNAME: '', OWNER_NAME: '', OWNER_USERNAME: '', USER_NAME: '', USER_BIRTH_DATE: '',
            KIRA_DECISIONS_ENABLED: 'false', KIRA_ORCHESTRATION_MODE: 'skills', USER_TIMEZONE: 'Europe/Moscow',
        });
        const { classifyMessage } = await import('../orchestrator');
        const { runWithChannelPreset } = await import('../services/aiRuntimeConfigService');
        const modes = ['normal', 'fast'] as const;
        let total = 0;
        let failures = 0;
        await runWithChannelPreset(preset, async () => {
            for (const item of process.argv.includes('--dialogue') ? dialogueCases : cases) {
                const history: MessageHistory[] = (item.history ?? []).map((turn, index) => ({
                    ...turn, timestamp: new Date(Date.now() - (10 - index) * 30_000),
                }));
                // The live entry point does not opt reply/forward turns into fast dialogue.
                for (const mode of item.reply || item.forwarded ? ['normal'] as const : modes) {
                    total++;
                    const started = Date.now();
                    try {
                        const classification = await classifyMessage(item.text, item.forwarded === true,
                            item.forwarded ? 'Учебный собеседник' : '', history, [], mode === 'fast' ? {} : undefined,
                            undefined, item.reply ? { context: '', reply: JSON.stringify(item.reply) } : undefined);
                        const actual = classification.details.characterMoment ?? 'none';
                        const expectedIntent = item.intent ?? (item.expected === 'talk' ? conversation : item.expected === 'none' ? undefined : imageIntent);
                        const intents = [classification.intent, ...(classification.subIntents ?? []).map(item => item.intent)];
                        const fastMode = classification.fastReply?.mode;
                        const knowledgeSource = classification.details.knowledgeSource;
                        const passed = actual === item.expected && (!expectedIntent || classification.intent === expectedIntent) &&
                            (!item.forbidImage || !intents.includes(imageIntent)) &&
                            (item.expected === 'none' || knowledgeSource === 'assistant_self' && classification.details.memoryTask !== 'lookup' && (mode !== 'fast' || fastMode === 'route'));
                        if (!passed) failures++;
                        console.log(JSON.stringify({ id: item.id, mode, passed, expected: item.expected,
                            actual, expectedIntent, intents, knowledgeSource, fastMode, elapsedMs: Date.now() - started }));
                    } catch {
                        failures++;
                        console.log(JSON.stringify({ id: item.id, mode, passed: false, error: 'classifier_failed', elapsedMs: Date.now() - started }));
                    }
                }
            }
        });
        console.log(JSON.stringify({ preset, syntheticOnly: true, total, failures }));
        if (failures) process.exitCode = 1;
    } finally {
        process.chdir(originalDirectory);
        await rm(directory, { recursive: true, force: true });
    }
}

if (require.main === module) void main().catch(() => {
    console.error('Не удалось запустить проверку. Проверьте пресет и настройки провайдера.');
    process.exitCode = 1;
});
