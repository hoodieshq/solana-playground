export { Buffer } from "buffer"; export const process = { env: {}, browser: true, version: "", nextTick: (f,...a)=>queueMicrotask(()=>f(...a)) };
