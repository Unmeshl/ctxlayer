import type { RawPointer, Turn } from "../shared/types";
import { hashBodies } from "./hash";

export async function buildPointer(input: {
  storeId: string;
  deviceId: string;
  thread: string;
  layerId: string;
  turns: Turn[];
  msgIds: string[];
}): Promise<RawPointer> {
  if (input.turns.length === 0 || input.msgIds.length !== input.turns.length) {
    throw new Error("no-turns");
  }
  return {
    v: 1,
    store_id: input.storeId,
    device_id: input.deviceId,
    thread: input.thread,
    msg_id_from: input.msgIds[0],
    msg_id_to: input.msgIds[input.msgIds.length - 1],
    sha256: await hashBodies(input.turns.map((t) => t.text)),
    scope: input.thread,
    layer_id: input.layerId,
  };
}
