import { useEffect, useState } from 'react';
import { Alert, Box, Button, Card, CardContent, CircularProgress, Stack, Typography } from '@mui/material';
import { apiFetch, fetchImageGeneration, removeCharacterReference, uploadCharacterReference, referenceUrl, type ReferenceSlot, type ImageGenerationConfig } from '../api';

interface Props {
  onToast: (message: string, severity: 'success' | 'error') => void;
  assistantName: string;
}

export function CharacterReferenceSection({ onToast, assistantName }: Props) {
  const [config, setConfig] = useState<ImageGenerationConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    setError('');
    try { setConfig(await fetchImageGeneration()); }
    catch { setError('Не удалось загрузить образ персонажа.'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  async function act(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError('');
    try {
      await action();
      setConfig(await fetchImageGeneration());
      onToast(message, 'success');
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Не удалось изменить образ персонажа.';
      setError(message);
      onToast(message, 'error');
    } finally { setBusy(false); }
  }

  return <Card id="character-reference"><CardContent>
    <Stack spacing={2}>
      <Typography variant="subtitle1" component="h2" fontWeight={600}>Образ персонажа</Typography>
      {error && <Alert severity="error" action={<Button color="inherit" size="small" disabled={busy || loading} onClick={() => void load()}>Повторить</Button>}>{error}</Alert>}
      <Typography variant="body2" color="text.secondary">
        Загрузите одно или оба фото одного персонажа. Для селфи и сцен с персонажем модель получит все загруженные образцы. Для остальных изображений они не используются.
      </Typography>
      {loading ? <CircularProgress size={20} aria-label="Загрузка образа персонажа" /> : config && (
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 3 }}>
          {(['waist', 'full'] as const).map(slot => (
            <PhotoSlot key={slot} slot={slot} reference={slot === 'waist' ? config.reference : config.fullBody}
              busy={busy} setError={setError}
              onUpload={file => void act(() => uploadCharacterReference(file, slot), 'Фото сохранено')}
              onDelete={() => void act(() => removeCharacterReference(slot), 'Фото удалено')} />
          ))}
        </Box>
      )}
      <Typography variant="caption" color="text.secondary">
        PNG, JPEG или WebP, до 10 MiB каждый. Изменения сохраняются сразу в профиле этого бота.
        {assistantName === 'Кира' && ' Если удалить все свои фото, вернётся стандартный образ.'}
      </Typography>
    </Stack>
  </CardContent></Card>;
}

interface PhotoSlotProps {
  slot: ReferenceSlot;
  reference?: ImageGenerationConfig['reference'];
  busy: boolean;
  setError: (message: string) => void;
  onUpload: (file: File) => void;
  onDelete: () => void;
}

function PhotoSlot({ slot, reference, busy, setError, onUpload, onDelete }: PhotoSlotProps) {
  const waist = slot === 'waist';
  const label = waist ? 'По пояс' : 'В полный рост';
  const [preview, setPreview] = useState('');
  const [previewFailed, setPreviewFailed] = useState(false);
  useEffect(() => {
    setPreview('');
    setPreviewFailed(false);
    if (!reference?.present) return;
    const controller = new AbortController();
    let objectUrl = '';
    void (async () => {
      const response = await apiFetch('/api/image-generation' + referenceUrl(slot), { signal: controller.signal });
      if (!response.ok) throw new Error('Референс недоступен');
      const blob = await response.blob();
      if (!blob.size || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) throw new Error('Некорректный формат изображения');
      if (!controller.signal.aborted) {
        objectUrl = URL.createObjectURL(blob);
        setPreview(objectUrl);
      }
    })().catch(() => { if (!controller.signal.aborted) setPreviewFailed(true); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [reference, slot]);

  return <Stack spacing={1.5} role="group" aria-label={label}>
    <Typography variant="subtitle2" component="h3">{label}</Typography>
    <Box sx={{ height: 280, display: 'grid', placeItems: 'center', bgcolor: 'background.default', borderRadius: 1, overflow: 'hidden' }}>
      {preview ? <Box component="img" src={preview} alt={waist ? 'Текущий эталон внешности персонажа' : 'Персонаж в полный рост'}
        onError={() => { setPreview(''); setPreviewFailed(true); }}
        sx={{ display: 'block', maxHeight: 280, maxWidth: '100%', objectFit: 'contain' }} />
        : <Typography variant="body2" color="text.secondary" sx={{ px: 2, textAlign: 'center' }}>
          {reference?.unavailable && reference.source === 'default' ? 'Стандартный образ недоступен. Загрузите своё фото.'
            : reference?.unavailable ? 'Не удалось прочитать фото. Замените или удалите его.'
            : previewFailed ? 'Не удалось показать фото. Обновите страницу или замените файл.'
            : reference?.present ? 'Загрузка изображения…' : waist ? 'Выберите фото, где хорошо видно лицо' : 'Выберите фото от головы до ступней'}
        </Typography>}
    </Box>
    <Typography variant="body2" color="text.secondary">
      {reference?.unavailable ? 'Фото недоступно' : !reference?.present ? 'Фото не добавлено' : reference.source === 'custom' ? 'Ваш референс' : 'Стандартный образ'}
    </Typography>
    <Stack direction="row" flexWrap="wrap" useFlexGap gap={1}>
      <Button component="label" variant="outlined" disabled={busy}>
        {reference?.present || reference?.unavailable ? 'Заменить фото' : 'Загрузить фото'}
        <input hidden disabled={busy} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          if (file.size > 10 * 1024 * 1024) { setError('Файл должен быть не больше 10 MiB'); return; }
          onUpload(file);
        }} />
      </Button>
      {reference?.source === 'custom' && <Button disabled={busy} onClick={onDelete}>Удалить фото</Button>}
    </Stack>
  </Stack>;
}
