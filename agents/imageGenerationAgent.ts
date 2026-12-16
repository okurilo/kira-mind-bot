import { BotContext, MessageHistory } from "../types";
import { ProcessingResult } from "../orchestrator";
import { getBotPersona, getCommunicationStyle, getBotBiography } from "../persona";
import { createChatCompletionForTask } from "../ai/chatCompletion";
import { accountPolicyError } from "../ai/accountPolicy";
import { isAiContentSafetyError } from "../ai/contentSafety";
import { generateOpenAiImage, getImageSettings, CharacterReferenceRequiredError } from "../services/imageGenerationService";
import { parseImagePromptPlan, characterImagePlanningInstruction } from "../utils/imagePromptPlan";
import { formatPromptDateTime } from "../utils/time";
import { config } from "../config";
import { promises as fs } from 'node:fs';
import { describeOutgoingImage } from '../services/outgoingImageDescription';
import { getCurrentCharacterScene } from "../services/kiraLifeScheduler";
import { getRecentKiraSelfEvents } from "../utils/kiraSelfMemory";
import {
    asksAboutCurrentLife,
    buildAssistantSelfPhotoPromptBrief,
    isAssistantSelfPhotoRequest,
} from "../utils/assistantSelfPhoto";

/**
 * Агент для генерации изображений на основе запроса пользователя
 * @param message Текст сообщения с запросом на генерацию изображения
 * @param isForwarded Признак пересланного сообщения
 * @param forwardFrom Информация об отправителе пересланного сообщения
 * @param messageHistory История сообщений для контекста
 * @returns Результат обработки с URL сгенерированного изображения
 */
export async function imageGenerationAgent(
    message: string,
    isForwarded: boolean = false,
    forwardFrom: string = "",
    messageHistory: MessageHistory[] = [],
    memoryContext: string = "",
    ctx?: BotContext,
): Promise<ProcessingResult> {
    const isSelfPhotoRequest = isAssistantSelfPhotoRequest(message);
    const currentDate = new Date();
    let activityReply = '';
    try {
        const enabled = (await getImageSettings()).enabled;
        const personal = isSelfPhotoRequest && !isForwarded && ctx?.chat?.type === 'private' &&
            ctx.from?.id === config.allowedUserId && !ctx.arRoom;
        const asksActivity = personal && asksAboutCurrentLife(message);
        const scene = personal && (enabled || asksActivity)
            ? await getCurrentCharacterScene(currentDate, true) : undefined;
        if (scene && asksActivity) activityReply = scene;
        if (!enabled) {
            return { responseText: isSelfPhotoRequest
                ? `${activityReply} Фото отключены в настройках.`.trim()
                : 'Генерация изображений выключена. Включи её в админке: «Настройки → Генерация изображений».',
            imageGenerated: false, operationStatus: 'failed' };
        }

        // Подготовка истории сообщений для контекста
        let historyContext = "";
        if (messageHistory.length > 0) {
            historyContext = "\nИстория переписки (от старых к новым):\n";
            messageHistory.forEach((item, index) => {
                historyContext += `${index + 1}. ${item.role === 'user' ? 'Пользователь' : 'Бот'}: ${item.content}\n`;
            });
        }

        // Текущая дата и время для контекста
        const formattedDateTime = formatPromptDateTime(currentDate);

        const selfLifeContext = scene && messageHistory.length
            ? await getRecentKiraSelfEvents(3).then(events => events
                .map(event => `${event.date}: ${event.description.slice(0, 320)}`).join('\n')).catch(() => undefined)
            : undefined;

        // Используем conversational LLM для улучшения и уточнения промпта генерации.
        const promptOptimizationQuery = isSelfPhotoRequest
            ? buildAssistantSelfPhotoPromptBrief({
                message,
                characterName: config.characterName,
                characterGender: config.eventDescriptionGender === "мужской" ? "мужской" : "женский",
                persona: getBotPersona(),
                biography: getBotBiography(),
                characterScene: scene,
                selfLifeContext,
                formattedDateTime,
            }) + historyContext
            : `
        Текущая дата и время: ${formattedDateTime}
        
        Пользователь прислал следующий запрос на генерацию изображения${isForwarded ? `, пересланный от ${forwardFrom}` : ""}:

        "${message}"
        ${historyContext}
        ${memoryContext ? `Контекст из долговременной памяти (используй для персонализации изображения):\n${memoryContext}` : ''}

        Создай оптимальный промпт для генерации изображения с помощью OpenAI GPT Image на основе запроса пользователя.
        Промпт должен:
        1. Быть детальным и красочным
        2. Содержать стилистические указания
        3. Описывать композицию
        4. Включать ключевые элементы из запроса пользователя
        5. Быть на английском языке для лучших результатов генерации

        Верни промпт и признак присутствия персонажа в JSON по указанной системной схеме.
        `;

        const response = await createChatCompletionForTask('lightweightText', {
            messages: [
                {
                    role: "system",
                    content: (isSelfPhotoRequest
                        ? `${getBotPersona()}\nСтиль общения: ${getCommunicationStyle()}\nПодготовь описание кадра и короткую реплику ${config.characterName} как две части одной сцены. Внешность задаёт референс, кадр и реплику — пожелания пользователя и текущая сцена.`
                        : `${getBotPersona()} Стиль общения: ${getCommunicationStyle()} Ты - эксперт по составлению промптов для генерации изображений. Твоя задача - создать оптимальный промпт для OpenAI GPT Image, который точно отразит запрос пользователя и даст наилучший результат. Ты превращаешь простые запросы в детальные описания на английском языке.`) + '\n' + characterImagePlanningInstruction(config.characterName)
                },
                {
                    role: "user",
                    content: promptOptimizationQuery + '\nЕсли пользователь просит изменить прежнюю картинку, сохрани её сюжет и все детали из последнего описания в истории, кроме явно запрошенных изменений. Меняй только указанные элементы, не заменяя персонажей, предметы, одежду или их действия без просьбы.',
                }
            ],
            temperature: 0.3,
            max_tokens: 1200,
            response_format: { type: "json_object" },
        });

        const plan = parseImagePromptPlan(response.choices[0]?.message?.content);
        // A direct self-photo request cannot silently lose the canonical identity.
        const includesCharacter = isSelfPhotoRequest || plan.includesCharacter;
        const defaultFraming = isSelfPhotoRequest ? 'waist' : 'both';
        const fullLength = /\b(?:head[- ]to[- ]toe|full[- ](?:body|length))\b/iu.test(plan.prompt);
        const imagePath = await generateOpenAiImage(plan.prompt, includesCharacter, plan.referenceFraming ?? (fullLength ? 'full' : defaultFraming));
        // A failed read/vision pass must never discard a successful generation.
        const generatedImageDescription = await fs.readFile(imagePath)
            .then(data => describeOutgoingImage(data, imagePath.endsWith('.png') ? 'image/png' : imagePath.endsWith('.webp') ? 'image/webp' : 'image/jpeg', isSelfPhotoRequest))
            .catch(() => undefined);

        // Успешно сгенерировали изображение
        return {
            responseText: (scene && plan.photoReply) || activityReply || "Держи 🙂",
            imageGenerated: true,
            generatedImagePath: imagePath,
            generatedImageDescription,
            generatedImageRequest: message,
        };

    } catch (error) {
        if (accountPolicyError(error) || isAiContentSafetyError(error)) throw error;
        if (error instanceof CharacterReferenceRequiredError) {
            return { responseText: error.message, imageGenerated: false, operationStatus: 'failed' };
        }
        // Provider errors may contain request bodies or credentials; never log them.
        console.error("[imageGeneration] generation failed");

        // В случае ошибки возвращаем сообщение об ошибке
        return {
            responseText: isSelfPhotoRequest
                ? activityReply ? `${activityReply} А с фото не вышло.` : "С фото сейчас не вышло."
                : "С картинкой сейчас не вышло.",
            imageGenerated: false,
            operationStatus: 'failed',
        };
    }
}
