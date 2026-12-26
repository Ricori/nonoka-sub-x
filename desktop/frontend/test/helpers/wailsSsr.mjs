export * from "../stubs/wails-runtime.mjs";

let transport;

export function setTransport(next) {
  transport = next;
}

export const Call = {
  async ByID(methodID, ...args) {
    if (!transport) throw new Error(`Unexpected Wails call ${methodID}`);
    return transport.call(null, null, null, { methodID, args });
  },
};
