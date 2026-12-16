import type { MessageClassification } from '../orchestrator';

export const CHARACTER_DIALOGUE_STYLE = 'Говори прямо и своими словами, без канцелярита и шаблонных предложений помощи. Когда просят твоего мнения, скажи, что думаешь и почему. В личном разговоре можешь поделиться своей мыслью, если она к месту.';

export const CURRENT_CHARACTER_SCENE_RULES = 'Рассказывай о своей жизни вне переписки, опираясь на эпизоды. Разговор, ожидание сообщений и готовность помочь не объясняют, чем ты занята. Если раньше отшутилась или уклонилась, раскрой живую деталь своего занятия, которая ещё не прозвучала. Эпизоды приоритетнее случайных реплик из истории. Не растягивай один момент на весь день. Продолжай историю с учётом прошедшего времени. Планы отделяй от того, что уже случилось. Не пересказывай запись дословно. В остальных ответах упоминай её только к месту. Она описывает персонажа и ничего не доказывает о пользователе или внешнем мире. Не выводи из неё точный адрес, погоду, события или прошлую биографию.';

export type CharacterMoment = 'talk' | 'photo' | 'selfie' | 'none';

export function isPersonalTalk({ intent, confidenceLevel, subIntents, details }: MessageClassification): boolean {
  const profileSelection = details.telegramProfileSelection;
  return intent === 'РАЗГОВОР' && confidenceLevel === 'ВЫСОКИЙ' && details.characterMoment === 'talk' &&
    !subIntents?.length && (!details.knowledgeSource || details.knowledgeSource === 'assistant_self') &&
    !details.telegramProfile && (!profileSelection || profileSelection.action === 'new_request') &&
    !details.messagesCheckType && !details.telegramOverviewFollowup && !details.saveFactsAboutUser &&
    details.mcpAccess !== 'read' && details.mcpAccess !== 'write' && !details.mcpServers?.length && !details.mcpAllowWeb &&
    !details.externalVerification && details.workoutAccess !== 'read' && details.workoutAccess !== 'write' &&
    !details.browserTaskControl && details.browserWorkspace?.relation !== 'continue' && !details.commerceProvider &&
    !details.reminderAction && !details.imageDescription && !details.locationQuery && !details.messageContent &&
    !details.behavioralFeedback;
}

export const CHARACTER_MOMENT_RULES = `Определи details.characterMoment по смыслу новой просьбы владельца, с учётом предыдущих реплик и адресата.
talk — собеседник интересуется твоей жизнью вне чата: занятием, обстановкой, внешним видом, планами или тем, как прошёл твой день. В диалоге вопрос во втором лице обращён к тебе и без местоимения. Отличай этот интерес от приветствия, проверки связи, статуса рабочей задачи и вопросов о самом владельце.
Вопрос о том, где ты сейчас живёшь, относится к talk. Явное поручение сменить место жительства относится к none и сохраняет самостоятельное действие.
Короткое уточнение, просьба раскрыть подробности или настойчивый повтор продолжают тему последнего обмена, даже если ты ответила уклончиво. Если тема — твой день, сохрани talk. При смене темы определи намерение заново. Для самостоятельного talk верни РАЗГОВОР, memoryNeed=none, memoryTask=none и не отвечай из роли классификатора.
photo — просит показать твой текущий момент, место или занятие, даже без слова «фото». Короткая просьба снять кадр продолжает обсуждаемый эпизод. selfie — прямо хочет автопортрет с руки. Оба требуют ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ.
Для этих трёх значений выбери fastReply.mode=route, для одиночной задачи knowledgeSource=assistant_self. При нескольких поручениях сохрани прочие действия и их источники, в details.imageDescription дословно выдели только просьбу о личном кадре. Не придумывай занятие при классификации.
none — всё остальное, включая биографию, рабочие вопросы о твоих действиях, изображение на другую тему и сомнения в адресате. Цитата, пересылка, перевод, отрицание, поиск или повторная выдача старого снимка сами по себе не поручают создать изображение. Не назначай им генерацию даже вторичным действием.`;

export interface AssistantSelfPhotoPromptInput {
  message: string;
  characterName: string;
  characterGender: "женский" | "мужской";
  persona: string;
  biography: string;
  characterScene?: string;
  selfLifeContext?: string;
  formattedDateTime: string;
}

export function buildAssistantSelfPhotoPromptBrief(
  input: AssistantSelfPhotoPromptInput,
  selfie = true,
): string {
  const genderLabel = input.characterGender === "мужской" ? "adult man" : "adult woman";
  return `
The user asked ${input.characterName} to send a current personal photo:
"${input.message}"

Create an English image-generation prompt for a believable casual smartphone photo ${selfie ? "of" : "from the current life of"} ${input.characterName}, an ${genderLabel}.
This is a visual continuation of the same person's biography and current life, not a generic character portrait.

Current date and time:
${input.formattedDateTime}

Stable persona:
${input.persona}

Stable biography and physical appearance:
${input.biography}

Current everyday scene:
${input.characterScene || "No saved scene is available. Do not invent a current activity or claim one in the reply."}
${input.selfLifeContext ? `Earlier events, for explicit references to the past only:\n${input.selfLifeContext}` : ""}

Requirements:
- Use the supplied identity reference for physical traits. Use the everyday scene for the setting, activity, clothes and lighting by default. Explicit details requested by the user take precedence over the background scene. Continue a specific earlier scene only when the user asks for an edit.
- ${selfie ? "For a spontaneous phone selfie use a natural perspective, simple framing and plausible skin texture. Follow a different framing or photographic style when the user requests it."
    : "Choose the camera position from the request and action. A candid side or rear view can show movement. Do not copy the pose or angle of the references or force eye contact. For surroundings alone use her point of view, includesCharacter=false and omit her entirely."}
- Keep the person fully clothed and the scene non-sexual.
- When visible, depict the same adult character from the supplied identity reference; preserve apparent age, face and body proportions. Other people may appear only when explicitly requested. No collage, split screen, captions, UI, logos, watermarks or written text.
- Do not depict an AI, robot, avatar, virtual interface, fantasy setting or professional studio shoot.
- In the same JSON return "photoReply", a short, natural reply in Russian in the first person. Answer what you are doing in the scene actually requested. As appropriate, respond to other words from the user. Do not repeat the visual inventory, mention generation, or announce sending a photo.

Return the final scene plan in the JSON format required by the system, without markdown or explanation.
`.trim();
}
