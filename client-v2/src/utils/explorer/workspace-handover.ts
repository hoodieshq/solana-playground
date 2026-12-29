import type { Disposable } from "../types";

/**
 * What keeps a workspace's saved state in memory and writes it back, told
 * when sync puts another account's files into the workspace under the same
 * name. A re-open alone looks like the same project opened again, so what is
 * in memory would be saved over the arriving account's file (HOO-3157).
 */
export interface HandOverListener {
  /**
   * The files are about to change hands: drop what is in memory, and settle
   * once no save of it is under way
   */
  leave?(name: string): Promise<void> | void;
  /**
   * It is over: the workspace holds the arriving account's files, or, when
   * that failed, the ones it held. Read them again
   */
  settle?(name: string): Promise<void> | void;
}

const listeners = new Set<HandOverListener>();

export const onHandOver = (listener: HandOverListener): Disposable => {
  listeners.add(listener);
  return { dispose: () => listeners.delete(listener) };
};

/** Tell every listener. Settles once all have; the first failure throws */
export const tellHandOver = async (
  moment: keyof HandOverListener,
  name: string
) => {
  await Promise.all([...listeners].map((listener) => listener[moment]?.(name)));
};
