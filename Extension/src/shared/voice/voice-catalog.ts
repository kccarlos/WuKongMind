// Complete 30-voice catalog shared by Gemini Live (default Sulafat) and Gemini TTS (default Kore).
// Layer: shared (pure data & helpers).

import type { VoiceCatalogEntry } from '../types/voice';

export const DEFAULT_LIVE_VOICE = 'Sulafat';
export const DEFAULT_TTS_VOICE = 'Kore';

export const VOICE_CATALOG: readonly VoiceCatalogEntry[] = Object.freeze([
  { name: 'Achernar', style: 'Soft' },
  { name: 'Achird', style: 'Friendly' },
  { name: 'Algenib', style: 'Gravelly' },
  { name: 'Algieba', style: 'Smooth' },
  { name: 'Alnilam', style: 'Firm' },
  { name: 'Aoede', style: 'Breezy' },
  { name: 'Autonoe', style: 'Bright' },
  { name: 'Callirrhoe', style: 'Easy-going' },
  { name: 'Charon', style: 'Informative' },
  { name: 'Despina', style: 'Smooth' },
  { name: 'Enceladus', style: 'Breathy' },
  { name: 'Erinome', style: 'Clear' },
  { name: 'Fenrir', style: 'Excitable' },
  { name: 'Gacrux', style: 'Mature' },
  { name: 'Iapetus', style: 'Clear' },
  { name: 'Kore', style: 'Firm' },
  { name: 'Laomedeia', style: 'Upbeat' },
  { name: 'Leda', style: 'Youthful' },
  { name: 'Orus', style: 'Firm' },
  { name: 'Puck', style: 'Upbeat' },
  { name: 'Pulcherrima', style: 'Forward' },
  { name: 'Rasalgethi', style: 'Informative' },
  { name: 'Sadachbia', style: 'Lively' },
  { name: 'Sadaltager', style: 'Knowledgeable' },
  { name: 'Schedar', style: 'Even' },
  { name: 'Sulafat', style: 'Warm' },
  { name: 'Umbriel', style: 'Easy-going' },
  { name: 'Vindemiatrix', style: 'Gentle' },
  { name: 'Zephyr', style: 'Bright' },
  { name: 'Zubenelgenubi', style: 'Casual' }
]);

const VOICE_BY_LOWER_NAME = new Map<string, VoiceCatalogEntry>(VOICE_CATALOG.map(entry => [entry.name.toLowerCase(), entry]));

export function isValidVoiceName(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') {
    return false;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 && VOICE_BY_LOWER_NAME.has(trimmed.toLowerCase());
}

export function findVoiceEntry(raw: string | null | undefined): VoiceCatalogEntry | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  return VOICE_BY_LOWER_NAME.get(trimmed.toLowerCase());
}

export function resolveLiveVoiceName(raw: string | null | undefined): string {
  return findVoiceEntry(raw)?.name ?? DEFAULT_LIVE_VOICE;
}

export function resolveTtsVoiceName(raw: string | null | undefined): string {
  return findVoiceEntry(raw)?.name ?? DEFAULT_TTS_VOICE;
}

export function formatVoiceLabel(entry: VoiceCatalogEntry): string {
  return `${entry.name} · ${entry.style}`;
}
