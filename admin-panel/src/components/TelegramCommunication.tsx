import { useEffect, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  Divider, FormControlLabel, IconButton, Paper, Stack, Switch, Tooltip, Typography,
} from '@mui/material';
import RefreshIcon from '@mui/icons-material/Refresh';
import { useAccountDraft } from '../accountEdits';
import {
  communicationSettings, outboundPage, type CommunicationSettings, type OutboundEntry,
} from '../telegramCommunication';

export function TelegramCommunicationDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [values, setValues] = useState<CommunicationSettings>();
  const [patch, setPatch] = useState<Partial<CommunicationSettings>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const dirty = Object.keys(patch).length > 0;
  useAccountDraft(dirty);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    communicationSettings(controller.signal)
      .then(data => { if (!controller.signal.aborted) setValues(data); })
      .catch(() => { if (!controller.signal.aborted) setError('Не удалось проверить настройки общения.'); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [revision]);

  function update(key: keyof CommunicationSettings, checked: boolean) {
    const next = { ...patch };
    if (checked === values?.[key]) delete next[key];
    else next[key] = checked;
    setPatch(next);
  }
  async function save() {
    setBusy(true);
    try {
      await communicationSettings(undefined, patch);
      onSaved();
    } catch {
      setValues(undefined);
      setPatch({});
      setError('Не удалось подтвердить сохранение. Загрузите настройки заново.');
    } finally { setBusy(false); }
  }

  return (
    <Dialog open fullWidth maxWidth="sm" onClose={busy && values ? undefined : onClose} aria-labelledby="communication-title">
      <DialogTitle id="communication-title">Общение в Telegram</DialogTitle>
      <DialogContent>
        {busy && !values && <CircularProgress size={24} aria-label="Загрузка настроек" />}
        {error && <Alert severity="warning" action={<Button color="inherit" onClick={() => setRevision(r => r + 1)}>Обновить</Button>}>{error}</Alert>}
        {values && <Stack spacing={2} divider={<Divider />}>
          <Box>
            <FormControlLabel control={<Switch disabled={busy} checked={patch.ownerOnly ?? values.ownerOnly}
              onChange={(_, checked) => update('ownerOnly', checked)} />} label="Общаться только со мной" />
            <Typography variant="body2" color="text.secondary">
              Бот будет писать и отвечать только в вашем личном чате. Он не отправит сообщения другим людям и в группы даже по вашему поручению или в публичном режиме.
            </Typography>
          </Box>
          <Box>
            <FormControlLabel control={<Switch disabled={busy} checked={patch.notify ?? values.notify}
              onChange={(_, checked) => update('notify', checked)} />} label="Присылать отчёты об отправках" />
            <Typography variant="body2" color="text.secondary">
              После отправки в другой чат бот покажет в вашем личном чате, кому и от чьего имени он написал, и приложит фрагмент текста.
              В разделе «Чаты» журнал отправок за 30 дней доступен и без уведомлений.
            </Typography>
          </Box>
          <Typography variant="caption" color="text.secondary">Изменения вступят в силу после сохранения. Перезапуск не нужен.</Typography>
        </Stack>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy && !!values}>Закрыть</Button>
        <Button variant="contained" disabled={busy || !dirty} onClick={save}>Сохранить</Button>
      </DialogActions>
    </Dialog>
  );
}

const kinds: Record<string, string> = {
  text: 'Текст', voice: 'Голосовое', photo: 'Фото', video: 'Видео', audio: 'Аудио',
  document: 'Документ', sticker: 'Стикер', animation: 'Анимация', edit: 'Изменение',
  forward: 'Пересылка', copy: 'Копия', poll: 'Опрос', location: 'Геопозиция',
  contact: 'Контакт', reaction: 'Реакция', media: 'Медиа', other: 'Другое',
};

function OutboundRow({ entry, assistantName }: { entry: OutboundEntry; assistantName: string }) {
  const [expanded, setExpanded] = useState(false);
  const body = entry.body || '';
  const long = body.length > 280 || body.split('\n').length > 6;
  return (
    <Box component="li" sx={{ p: { xs: 2, sm: 2.5 }, display: 'grid', gap: 1.5, overflowWrap: 'anywhere',
      gridTemplateColumns: { xs: '1fr', md: 'minmax(160px, 24%) minmax(0, 1fr)' }, '& + li': { borderTop: 1, borderColor: 'divider' } }}>
      <Box>
        <Typography variant="body2" fontWeight={600}>
          <bdi>{entry.recipientName || entry.recipientId}</bdi>
        </Typography>
        {entry.recipientName && <Typography variant="caption" color="text.secondary" display="block">ID {entry.recipientId}</Typography>}
        <Typography component="time" dateTime={entry.createdAt} variant="caption" color="text.secondary">
          {new Date(entry.createdAt).toLocaleString('ru-RU')}
        </Typography>
      </Box>
      <Box>
        <Stack direction="row" flexWrap="wrap" alignItems="center" gap={1} mb={1}>
          <Chip label={entry.sender === 'bot' ? (assistantName === 'Бот' ? 'Бот' : `Бот · ${assistantName}`) : 'Ваш аккаунт Telegram'}
            color={entry.sender === 'bot' ? 'default' : 'primary'} variant="outlined" size="small" />
          <Typography variant="caption" color="text.secondary">{Object.prototype.hasOwnProperty.call(kinds, entry.kind) ? kinds[entry.kind] : entry.kind}</Typography>
          {entry.messageId && <Typography variant="caption" color="text.secondary">Сообщение № {entry.messageId}</Typography>}
        </Stack>
        <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', unicodeBidi: 'plaintext' }}>
          {!body ? 'Без текста' : long && !expanded ? body.split('\n').slice(0, 6).join('\n').slice(0, 280) + '…' : body}
        </Typography>
        {long && <Button size="small" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Свернуть' : 'Показать полностью'}
        </Button>}
      </Box>
    </Box>
  );
}

export function OutboundAudit({ assistantName }: { assistantName: string }) {
  // One page of private content in memory. Previous pages are represented by cursors only.
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<Awaited<ReturnType<typeof outboundPage>>>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setPage(undefined);
    setError(false);
    outboundPage(cursors[cursors.length - 1], controller.signal)
      .then(data => { if (!controller.signal.aborted) setPage(data); })
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [cursors]);
  const next = page?.next;
  return (
    <Box component="section" aria-label="Журнал отправок">
      <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} mb={2}>
        <Typography variant="body2" color="text.secondary">
          Здесь видны успешные отправки в другие чаты за последние 30 дней. Сообщения до запуска журнала не отображаются.
          Ваш личный чат с ботом исключён. Время указано по вашему устройству.
        </Typography>
        <Tooltip title="Обновить журнал"><span>
          <IconButton aria-label="Обновить журнал" disabled={loading} onClick={() => setCursors([])}><RefreshIcon /></IconButton>
        </span></Tooltip>
      </Stack>
      {loading && <CircularProgress size={26} aria-label="Загрузка отправок" />}
      {error && <Alert severity="error">Не удалось загрузить журнал отправок. Обновите журнал через несколько секунд.</Alert>}
      {page && (page.entries.length ? (
        <Paper component="ul" variant="outlined" sx={{ listStyle: 'none', p: 0, m: 0 }}>
          {page.entries.map(entry => <OutboundRow key={entry.id} entry={entry} assistantName={assistantName} />)}
        </Paper>
      ) : <Alert severity="info">{cursors.length ? 'Более ранних записей нет.' : 'В журнале пока нет записей.'}</Alert>)}
      {!loading && (!!cursors.length || next) && <Stack direction="row" justifyContent="space-between" alignItems="center" mt={2}>
        <Button disabled={!cursors.length} onClick={() => setCursors(cursors.slice(0, -1))}>Новее</Button>
        <Typography variant="caption">Страница {cursors.length + 1}</Typography>
        <Button disabled={!next} onClick={() => next && setCursors([...cursors, next])}>Старее</Button>
      </Stack>}
    </Box>
  );
}
