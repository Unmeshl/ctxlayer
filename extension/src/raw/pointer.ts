import type { RawPointer } from "../shared/types";
import { hashBodies } from "./hash";

/** Local stand-in for ctx-local make_pointer. The live path asks the store. */
export async function buildPointer(input: {
  storeId: string;
  deviceId: string;
  thread: string;
  layerId: string;
  scope: RawPointer["scope"];
  bodies: string[];
  msgIdFrom: number;
  msgIdTo: number;
}): Promise<RawPointer> {
  return {
    v: 1,
    store_id: input.storeId,
    device_id: input.deviceId,
    thread: input.thread,
    msg_id_from: input.msgIdFrom,
    msg_id_to: input.msgIdTo,
    sha256: await hashBodies(input.bodies),
    scope: input.scope,
    layer_id: input.layerId,
  };
}
