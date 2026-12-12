import { randomUUID } from 'node:crypto';

export interface RoomProfile {
  display: {
    first_name: string;
    last_name: string;
    avatar_url: string | null;
    position?: string;
  };
  avatar?: { key: string; source: string; refreshAt: number };
}

// Revalidate credentials on every request. Keep the existing avatar URL briefly
// when the platform confirms the same visible profile for this membership.
export function sameRoomProfile(current?: RoomProfile, next?: RoomProfile): boolean {
  return current?.display.first_name === next?.display.first_name &&
    current?.display.last_name === next?.display.last_name &&
    current?.display.position === next?.display.position &&
    current?.avatar?.source === next?.avatar?.source &&
    (!current?.avatar || current.avatar.refreshAt > Date.now());
}

function allowedAvatar(value: unknown): value is string {
  return typeof value === 'string' && (
    /^https:\/\/bot\.innoprog\.ru\/image\/client\/-?\d{1,20}$/.test(value) ||
    /^https:\/\/api\.innoprog\.ru\/image\/teacher\/(?:[\w.-]|%[A-F\d]{2}){1,255}\.(?:jpe?g|png|webp)$/.test(value)
  );
}

export async function resolveRoomProfile(roomId: string, authorization?: string): Promise<RoomProfile | undefined> {
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) return;
  const base = (process.env.PLATFORM_API_BASE || 'https://api.innoprog.ru').replace(/\/$/, '');
  try {
    const response = await fetch(`${base}/platform/ide/room-profile`, {
      headers: { authorization },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return;
    const { first_name, last_name, avatar_url, position } = await response.json();
    // Only the authenticated platform endpoint supplies a teacher's public title.
    const title = typeof position === 'string' ? position.trim() : '';
    if (typeof first_name !== 'string' || typeof last_name !== 'string') return;
    const avatar = allowedAvatar(avatar_url) ? { key: randomUUID(), source: avatar_url, refreshAt: Date.now() + 60_000 } : undefined;
    return {
      avatar,
      display: {
        first_name: first_name.trim().slice(0, 120),
        last_name: last_name.trim().slice(0, 120),
        ...(title && [...title].length <= 100 ? { position: title } : {}),
        avatar_url: avatar ? `/api/room/${encodeURIComponent(roomId)}/profile/avatar/${avatar.key}` : null,
      },
    };
  } catch {
    return;
  }
}

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

export async function fetchRoomAvatar(source: string) {
  if (!allowedAvatar(source)) return;
  const abort = new AbortController();
  try {
    const response = await fetch(source, {
      redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
    });
    const type = response.headers.get('content-type')?.split(';')[0].trim();
    if (!response.ok || !response.body || !type || !/^image\/(png|jpeg|webp)$/.test(type)) return;
    if (Number(response.headers.get('content-length')) > MAX_AVATAR_BYTES) return;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_AVATAR_BYTES) return;
      chunks.push(value);
    }
    if (size) return { type, bytes: Buffer.concat(chunks, size) };
  } catch {
    return;
  } finally {
    abort.abort();
  }
}
