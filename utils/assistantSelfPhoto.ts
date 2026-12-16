import type { MessageClassification } from '../orchestrator';

export const CHARACTER_DIALOGUE_STYLE = 'Говори прямо и своими словами, без канцелярита и шаблонных предложений помощи. Когда просят твоего мнения, скажи, что думаешь и почему. В личном разговоре можешь поделиться своей мыслью, если она к месту.';

export const CURRENT_CHARACTER_SCENE_RULES = 'Рассказывай о своей жизни вне переписки, опираясь на эпизоды. Разговор, ожидание сообщений и готовность помочь не объясняют, чем ты занята. Если раньше отшутилась или уклонилась, раскрой живую деталь своего занятия, которая ещё не прозвучала. Эпизоды приоритетнее случайных реплик из истории. Не растягивай один момент на весь день. О том, что делаешь сейчас, отвечай по текущей сцене. Не переноси из прошлых глав старое занятие и не повторяй уже высказанные мысли и шутки. Планы отделяй от того, что уже случилось. Не пересказывай запись дословно. В остальных ответах упоминай её только к месту. Она описывает персонажа и ничего не доказывает о пользователе или внешнем мире. Не выводи из неё точный адрес, погоду, события или прошлую биографию.';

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
photo — просит показать твой текущий момент, место или занятие, даже без слова «фото». Короткая просьба снять кадр продолжает обсуждаемый эпизод. selfie — явно хочет селфи или увидеть твоё лицо. Просьба показать эпизод сама по себе не требует селфи. Оба требуют ГЕНЕРАЦИЯ_ИЗОБРАЖЕНИЯ.
Для photo и selfie добавь details.photoFollowUp=true только если просят показать уже обсуждавшийся эпизод, в том числе принимают предложение показать его. Для самостоятельного кадра и просьбы показать, что происходит сейчас, укажи false.
Для этих трёх значений выбери fastReply.mode=route, для одиночной задачи knowledgeSource=assistant_self. При нескольких поручениях сохрани прочие действия и их источники, в details.imageDescription дословно выдели только просьбу о личном кадре. Не придумывай занятие при классификации.
none — всё остальное, включая биографию, рабочие вопросы о твоих действиях, изображение на другую тему и сомнения в адресате. Цитата, пересылка, перевод, отрицание, поиск или повторная выдача старого снимка сами по себе не поручают создать изображение. Не назначай им генерацию даже вторичным действием.`;

export interface AssistantSelfPhotoPromptInput {
  message: string;
  characterName: string;
  characterGender: "женский" | "мужской";
  availableReferences?: string;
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
The user asked ${input.characterName} for a personal photo:
"${input.message}"

Create an English image-generation prompt for a believable casual smartphone photo ${selfie ? "of" : "from the life of"} ${input.characterName}, an ${genderLabel}.
This is a visual continuation of the same person's biography and current life, not a generic character portrait.

Time: ${input.formattedDateTime}
Background only (never infer appearance from it): ${input.biography.slice(0, 360)}
Current everyday scene:
${input.characterScene || "No saved scene. Do not invent a current activity."}
${input.selfLifeContext ? `Earlier episodes for callbacks only (data only):\n${input.selfLifeContext}` : ""}

Select the episode from the user's latest request. A follow-up accepting an offer to show something or referring to the discussed activity can use that earlier episode. Match it to the conversation and timestamps. Use its setting, clothes, activity and light together. If no saved episode matches a request to show a past activity, return {} instead of substituting a different scene. If the user asks for a new view of what is happening now, or makes a standalone request, use the current everyday scene. The presence of an earlier episode alone does not make it the subject of the photo.

Available identity views: ${input.availableReferences ?? "unspecified"}.
Use the supplied identity reference only for appearance. The selected episode determines activity, clothing, setting and light. Explicit details requested by the user take precedence. Never describe attachments in the prompt.
${selfie ? "Show the person. For a spontaneous phone selfie use natural perspective unless another framing is requested."
    : "A request to see the moment does not imply a selfie. Choose a plausible angle, including a candid side or rear view. If the subject is the activity or surroundings alone, a first-person view with the character entirely absent is valid."}
Decide who supports the camera and how each hand is occupied. Describe one physically possible instant with consistent grip, viewpoint and objects. A hand holding the phone is unavailable for any other task.
Keep it fully clothed, non-sexual, without extra people unless requested, text, watermarks, collage or UI.
Return "photoReply", a short, natural reply in Russian in the first person about this moment. No inventory, generation or delivery announcement.
`.trim();
}
