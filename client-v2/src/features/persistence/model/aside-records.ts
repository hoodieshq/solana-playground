import { createLogger } from "@/shared/lib/logger";

import {
  removeConfigFile,
  renameConfigFile,
  writeConfigFile,
} from "../../../utils/explorer/config-file";
import { PgFs } from "../../../utils/explorer/fs";
import { isMissing, report } from "./diagnostics";

const log = createLogger("persistence:aside");

/**
 * Where another account's copy of a project waits, and how it is read.
 *
 * A module of its own because `PgSyncMark` asks it whose copy a workspace
 * holds, while `project-aside` needs the marks to tell whose copy it is.
 *
 * Next to the marks, not inside their directory, for the reason the claims
 * are: `PgSyncMark.projectIds()` takes every `.json` there for a mark.
 */
const ROOT = "/.config/projects-aside";

const SUFFIX = ".json";

const UNKNOWN_PREFIX = "~unknown:";

/** A project's files as they were set aside, and the workspace's name */
export interface AsideCopy {
  name: string;
  files: Record<string, string>;
}

/**
 * One project's copies, all in one file so that no two of them can disagree
 * after a page that died between two writes.
 */
export interface AsideRecord {
  /** Account id -> its copy. An owner nobody can name has a key of its own */
  copies: Record<string, AsideCopy>;
  /**
   * Whose files the workspace holds: an account id, or an owner nobody can
   * name. Marks cannot say it, since several accounts can have one for the
   * id. Dropped with the workspace (`vacate`).
   */
  occupant?: string;
  /**
   * The account whose copy, one of `copies`, is replacing the workspace. What
   * the workspace held is there too. Until that is done its files are
   * nobody's, and any of them that `copies` does not have was written since.
   */
  rewriting?: string;
}

/**
 * An owner for a copy no account here can be shown to own. Not an id an
 * account can have, so the copy is never handed to anyone; it stays on the
 * device, where a person can still recover it by hand.
 */
export const unknownOwner = () => `${UNKNOWN_PREFIX}${Date.now()}`;

export const isUnknownOwner = (owner: string) =>
  owner.startsWith(UNKNOWN_PREFIX);

const pathOf = (projectId: string) =>
  `${ROOT}/${encodeURIComponent(projectId)}${SUFFIX}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && !!value;

const isRecord = (value: unknown): value is AsideRecord =>
  isObject(value) &&
  isObject(value.copies) &&
  Object.values(value.copies).every(
    (copy) =>
      isObject(copy) &&
      typeof copy.name === "string" &&
      isObject(copy.files) &&
      Object.values(copy.files).every((text) => typeof text === "string")
  ) &&
  ["string", "undefined"].includes(typeof value.occupant) &&
  ["string", "undefined"].includes(typeof value.rewriting);

/** @returns the parsed record, `undefined` for text that is not one */
const parse = (raw: string): AsideRecord | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch (e) {
    // `readAside` reports it. The error's text quotes the file, which holds
    // the user's code, so only its name is logged
    log.warn("a record of copies set aside is not JSON", {
      context: { name: (e as { name?: unknown }).name, length: raw.length },
    });
    return undefined;
  }
};

/**
 * @returns the record, an empty one when there is none; other failures throw.
 *
 * A file that is not a record is moved out of the way, still there to recover
 * by hand, and the workspace counts as nobody's from then on: nothing uploads
 * it on a guess, and starting over still works.
 */
export const readAside = async (projectId: string): Promise<AsideRecord> => {
  const path = pathOf(projectId);
  let raw: string | undefined;
  try {
    raw = await PgFs.readToString(path);
  } catch (e) {
    if (isMissing(e)) return { copies: {} };
    throw e;
  }
  // The ghost of a removed file (`removeConfigFile`)
  if (raw === undefined) return { copies: {} };

  const record = parse(raw);
  if (record) return record;

  report(
    `copies set aside of ${projectId}: not a record, moved away`,
    new Error("unreadable record")
  );
  await renameConfigFile(path, `${path}.broken-${Date.now()}`);
  const nobodys: AsideRecord = { copies: {}, occupant: unknownOwner() };
  await writeAside(projectId, nobodys);
  return nobodys;
};

/** Write a record, or remove its file once it says nothing. Failures throw */
const writeAside = async (projectId: string, record: AsideRecord) => {
  if (
    Object.keys(record.copies).length ||
    record.occupant ||
    record.rewriting
  ) {
    await writeConfigFile(pathOf(projectId), JSON.stringify(record));
    return;
  }
  try {
    await removeConfigFile(pathOf(projectId));
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
};

/** The last change queued, so that two never read the same record */
let tail: Promise<unknown> = Promise.resolve();

/**
 * Change a project's record. One at a time in this tab; the caller's sync
 * lock keeps other tabs out. Failures throw, and leave the record as it was.
 */
export const updateAsideWith =
  (change: (record: AsideRecord) => AsideRecord) =>
  (projectId: string): Promise<void> => {
    const run = tail.then(async () => {
      const record = await readAside(projectId);
      const changed = change(record);
      if (changed !== record) await writeAside(projectId, changed);
    });
    tail = run.catch(() => {
      // The caller has it, through `run`; the next change goes ahead
      log.debug("a change to copies set aside failed", {
        context: { projectId },
      });
    });
    return run;
  };

/** Every project with a record. Failures throw */
export const asideProjectIds = async (): Promise<string[]> => {
  try {
    return (await PgFs.readDir(ROOT))
      .filter((name) => name.endsWith(SUFFIX))
      .map((name) => decodeURIComponent(name.slice(0, -SUFFIX.length)));
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
};

/** Projects whose unreadable record was reported; again only after a read works */
const unreadable = new Set<string>();

/**
 * Whether the workspace holds a copy that is not `userId`'s, as far as the
 * record can say: theirs is still aside, another account's is in it, or it is
 * being replaced. A record that cannot be read counts, so nothing is uploaded
 * on a guess.
 */
export const isForeignTo = async (
  userId: string,
  projectId: string
): Promise<boolean> => {
  try {
    const { copies, occupant, rewriting } = await readAside(projectId);
    unreadable.delete(projectId);
    return (
      userId in copies || !!rewriting || (!!occupant && occupant !== userId)
    );
  } catch (e) {
    // Asked by every pass and every push
    if (!unreadable.has(projectId)) {
      unreadable.add(projectId);
      report(`read copies set aside of ${projectId}`, e);
    }
    return true;
  }
};

/**
 * Record that the workspace just made under a project's id is `userId`'s, so
 * that no other account with a mark for the id takes it for its own. Only
 * where a copy was set aside: elsewhere marks and claims tell.
 */
export const occupy = async (userId: string, projectId: string) => {
  try {
    await updateAsideWith((record) =>
      Object.keys(record.copies).length ||
      (record.occupant && record.occupant !== userId)
        ? { copies: record.copies, occupant: userId }
        : record
    )(projectId);
  } catch (e) {
    report(`occupy ${projectId}`, e);
  }
};

/**
 * Forget whose copy the workspace held, once the workspace is gone. One that
 * fails is made good by the next pass (`giveBackCopies`).
 */
export const vacate = async (projectId: string) => {
  try {
    await updateAsideWith((record) =>
      record.occupant || record.rewriting ? { copies: record.copies } : record
    )(projectId);
  } catch (e) {
    report(`vacate ${projectId}`, e);
  }
};
