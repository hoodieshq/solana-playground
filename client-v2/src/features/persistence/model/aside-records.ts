import {
  removeConfigFile,
  writeConfigFile,
} from "../../../utils/explorer/config-file";
import { PgFs } from "../../../utils/explorer/fs";
import { isMissing, report } from "./diagnostics";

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
   * The account whose copy the workspace holds, once one was given back. Its
   * mark says so too, but the account before it has a mark as well. Dropped
   * with the workspace (`vacate`).
   */
  occupant?: string;
  /**
   * The account whose copy is on its way back into the workspace: what was
   * there is already in `copies`, so a pass that finds this does not set the
   * half-written workspace aside as well.
   */
  returning?: string;
}

const pathOf = (projectId: string) =>
  `${ROOT}/${encodeURIComponent(projectId)}${SUFFIX}`;

/** @returns the record, an empty one when there is none; other failures throw */
export const readAside = async (projectId: string): Promise<AsideRecord> => {
  let raw: string;
  try {
    raw = await PgFs.readToString(pathOf(projectId));
  } catch (e) {
    if (isMissing(e)) return { copies: {} };
    throw e;
  }
  const parsed = JSON.parse(raw) as AsideRecord | null;
  if (!parsed?.copies || typeof parsed.copies !== "object") {
    throw new Error(`not a record of copies set aside: ${projectId}`);
  }
  return parsed;
};

/** Write a record, or remove its file once it says nothing. Failures throw */
export const writeAside = async (projectId: string, record: AsideRecord) => {
  if (Object.keys(record.copies).length || record.occupant) {
    await writeConfigFile(pathOf(projectId), JSON.stringify(record));
    return;
  }
  try {
    await removeConfigFile(pathOf(projectId));
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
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

/**
 * Whether the workspace holds a copy that is not `userId`'s, as far as the
 * record can say: theirs is still aside, or another account's was given back.
 * A record that cannot be read counts, so nothing is uploaded on a guess.
 */
export const isForeignTo = async (
  userId: string,
  projectId: string
): Promise<boolean> => {
  try {
    const { copies, occupant } = await readAside(projectId);
    return userId in copies || (!!occupant && occupant !== userId);
  } catch (e) {
    report(`read copies set aside of ${projectId}`, e);
    return true;
  }
};

/** Forget whose copy the workspace held, once the workspace is gone */
export const vacate = async (projectId: string) => {
  try {
    const { copies, occupant } = await readAside(projectId);
    if (occupant) await writeAside(projectId, { copies });
  } catch (e) {
    report(`vacate ${projectId}`, e);
  }
};
