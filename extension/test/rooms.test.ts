import { describe, expect, it } from "vitest";
import {
  filterRooms,
  normalizeRoomName,
  orderedRooms,
  OTHER_ROOM,
  rememberRoom,
  RECENT_LIMIT,
  roomForbidden,
  ROOM_EMPTY_HELP,
  ROOM_NAME_ERROR,
  ROOM_TOKEN_REJECTED,
  showUseOption,
  useLabel,
  validateRoomName,
} from "../src/domain/rooms";

describe("room names", () => {
  it("trims, lowercases, and rejects anything outside the allowed set", () => {
    expect(normalizeRoomName("  Product-Room  ")).toBe("product-room");
    expect(validateRoomName("  Studio_chat.1  ")).toBeNull();
    expect(validateRoomName("")).toBe(ROOM_NAME_ERROR);
    expect(validateRoomName("has space")).toBe(ROOM_NAME_ERROR);
    expect(validateRoomName("a".repeat(65))).toBe(ROOM_NAME_ERROR);
    expect(roomForbidden("studio-chat")).toBe("You can't use “studio-chat” with this token. Check the name or ask the room's owner.");
    expect(ROOM_TOKEN_REJECTED).toBe("This token wasn't accepted. Check it or replace it.");
    expect(ROOM_EMPTY_HELP).toBe("Type the name of a room you've been invited to, like product-room.");
  });

  it("orders current, then recent, then the local store, with no invented names", () => {
    const rooms = orderedRooms({
      current: "Studio-Chat",
      recent: ["notes", "studio-chat", "lab"],
      local: ["zeta", "alpha", "notes"],
    });
    expect(rooms).toEqual(["studio-chat", "notes", "lab", "alpha", "zeta"]);
    expect(rooms).not.toContain("product-room");
    expect(filterRooms(rooms, "la")).toEqual(["lab"]);
    expect(showUseOption("alpha", rooms)).toBe(false);
    expect(showUseOption("New-Room", rooms)).toBe(true);
    expect(useLabel("New-Room")).toBe("Use “new-room”");
    expect(OTHER_ROOM).toBe("Other room…");
  });

  it("keeps the ten newest typed rooms", () => {
    let recent: string[] = [];
    for (let i = 0; i < 12; i += 1) recent = rememberRoom(recent, `room-${i}`);
    expect(recent).toHaveLength(RECENT_LIMIT);
    expect(recent[0]).toBe("room-11");
    expect(recent).not.toContain("room-0");
    expect(rememberRoom(recent, "room-5")[0]).toBe("room-5");
    expect(rememberRoom(recent, "room-5").filter((name) => name === "room-5")).toHaveLength(1);
  });
});
