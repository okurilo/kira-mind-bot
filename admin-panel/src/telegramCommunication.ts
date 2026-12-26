import { apiFetch } from './api';

const path = '/api/telegram-communication';

export interface CommunicationSettings {
  ownerOnly: boolean;
  notify: boolean;
}

export interface OutboundEntry {
  id: string;
  createdAt: string;
  sender: 'bot' | 'user';
  recipientId: string;
  recipientName: string | null;
  messageId: string | null;
  kind: string;
  body: string | null;
}

export async function communicationSettings(signal: AbortSignal | undefined, patch?: Partial<CommunicationSettings>): Promise<CommunicationSettings> {
  const response = await apiFetch(path, {
    signal, cache: 'no-store',
    ...(patch && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }),
  });
  if (!response.ok) throw Error('Communication settings unavailable');
  const data = await response.json();
  if (typeof data.ownerOnly !== 'boolean' || typeof data.notify !== 'boolean') throw Error('Invalid communication settings');
  return data;
}

export async function outboundPage(before: string | undefined, signal: AbortSignal): Promise<{ entries: OutboundEntry[]; next: string | null }> {
  const response = await apiFetch(path + '/audit' + (before ? '?before=' + encodeURIComponent(before) : ''), { signal, cache: 'no-store' });
  if (!response.ok) throw Error('Audit unavailable');
  return response.json();
}
