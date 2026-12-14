/** Room names from spec v1.2. Nothing here is a seeded room. */

export const ROOM_NAME_ERROR = "Room names use letters, numbers, - _ or . only.";
export const ROOM_EMPTY_HELP = "Type the name of a room you've been invited to, like product-room.";
export const ROOM_TOKEN_REJECTED = "This token wasn't accepted. Check it or replace it.";
export const RECENT_LIMIT = 10;
export const OTHER_ROOM = "Other room…";
export const OTHER_ROOM_VALUE = "\u0000other";

const NAME = /^[a-z0-9._-]{1,64}$/;

export function normalizeRoomName(value: string): string {
  return value.trim().toLowerCase();
}

export function validateRoomName(value: string): string | null {
  const name = normalizeRoomName(value);
  if (!NAME.test(name)) return ROOM_NAME_ERROR;
  return null;
}

export function orderedRooms(input: { current: string; recent: string[]; local: string[] }): string[] {
  const out: string[] = [];
  const push = (value: string) => {
    const name = normalizeRoomName(value);
    if (validateRoomName(name) || out.includes(name)) return;
    out.push(name);
  };
  push(input.current);
  for (const name of input.recent) push(name);
  for (const name of [...input.local].sort((a, b) => a.localeCompare(b))) push(name);
  return out;
}

export function filterRooms(rooms: string[], typed: string): string[] {
  const query = normalizeRoomName(typed);
  if (!query) return rooms;
  return rooms.filter((room) => room.includes(query));
}

export function showUseOption(typed: string, rooms: string[]): boolean {
  const name = normalizeRoomName(typed);
  if (!name) return false;
  return !rooms.includes(name);
}

export function useLabel(typed: string): string {
  return `Use “${normalizeRoomName(typed)}”`;
}

export function roomForbidden(name: string): string {
  return `You can't use “${name}” with this token. Check the name or ask the room's owner.`;
}

export function rememberRoom(recent: string[], name: string): string[] {
  const next = normalizeRoomName(name);
  if (validateRoomName(next)) return recent.slice(0, RECENT_LIMIT);
  return [next, ...recent.map(normalizeRoomName).filter((item) => item !== next && !validateRoomName(item))].slice(0, RECENT_LIMIT);
}

export function checkingLabel(name: string): string {
  return `Checking ${name}…`;
}
