import { PgExplorer } from "../../../utils/explorer/explorer";
import { PgFs } from "../../../utils/explorer/fs";
import {
  type AsideCopy,
  type AsideRecord,
  isForeignTo,
  isUnknownOwner,
  readAside,
  unknownOwner,
  updateAsideWith,
  vacate,
} from "./aside-records";
import { report } from "./diagnostics";
import { sameFiles } from "./merge";
import type { FileHashes } from "./snapshot";
import { hashFiles, sameUserFiles, snapshotOf } from "./snapshot";
import { PgSyncBase } from "./sync-base";
import { PgSyncClaim } from "./sync-claim";
import { markUserId, PgSyncMark } from "./sync-mark";

/**
 * Whose copy a workspace holds, when it is not `userId`'s.
 *
 * The only other account that ever synced or started the project here, or,
 * of several, the only one whose last agreement matches these files. Anything
 * less certain is nobody's: a wrong guess would put one person's work into
 * another's account on its next sign-in. A tutorial started signed out goes to
 * that only account too, as it does when the account signs in on it.
 */
const findOwnerFor =
  (userId: string) =>
  async (projectId: string, hashes: FileHashes): Promise<string> => {
    const owners = [
      ...new Set([
        ...(await PgSyncMark.readOwnersOf(projectId)),
        ...(await PgSyncClaim.readOwnersOf(projectId)),
      ]),
    ].filter((owner) => owner !== userId);
    if (owners.length === 1) return owners[0];

    const matching: string[] = [];
    for (const owner of owners) {
      const agreed = await PgSyncMark.readFilesOf(owner, projectId);
      if (agreed && sameUserFiles(agreed, hashes)) matching.push(owner);
    }
    return matching.length === 1 ? matching[0] : unknownOwner();
  };

/** A workspace's files, with typing the editor has not saved yet */
const readCopyOf = async (name: string): Promise<AsideCopy> => {
  const { files } = await snapshotOf(name);
  const buffers = PgExplorer.editorBuffers;
  return {
    name,
    files: Object.fromEntries(
      Object.entries(files).map(([path, stored]) => [
        path,
        buffers?.read(`/${name}/${path}`) ?? stored,
      ])
    ),
  };
};

/** Whether a copy set aside already has every file, as it is */
const isKept = ({ files }: AsideCopy, { copies }: AsideRecord) =>
  Object.entries(files).every(([path, text]) =>
    Object.values(copies).some((kept) => kept.files[path] === text)
  );

/**
 * Report work filed under nobody: no account gets it back, so only this and
 * the record in the browser say it exists
 */
const reportIfNobodys = (owner: string, projectId: string) => {
  if (!isUnknownOwner(owner)) return;
  report(
    `set aside ${projectId}: whose copy it is cannot be told, kept for nobody`,
    undefined
  );
};

/**
 * The account whose whole copy is back in a workspace while the record, which
 * failed to be written, still says it is being replaced. By project id, and in
 * memory only: writing it down is what failed
 */
const returned = new Map<string, string>();

export const markReturned = (projectId: string, userId: string) =>
  returned.set(projectId, userId);

export const forgetReturn = (projectId: string) => returned.delete(projectId);

/** Put `files` over those of the copy waiting for `userId` */
export const addToCopyFor =
  (userId: string) =>
  async (projectId: string, files: Record<string, string>) => {
    await updateAsideWith((record) => {
      const mine = record.copies[userId];
      if (!mine) return record;
      const copy = { ...mine, files: { ...mine.files, ...files } };
      return { ...record, copies: { ...record.copies, [userId]: copy } };
    })(projectId);
    await PgFs.flush();
  };

/**
 * Take what the workspace holds into the copy of the account it was returned
 * to, so the next try does not file that account's later work under nobody
 */
const keepReturned = async (projectId: string, name: string) => {
  const userId = returned.get(projectId);
  if (!userId) return;
  // Finished in another tab, or the files are on their way to another account
  if ((await readAside(projectId)).rewriting !== userId) {
    forgetReturn(projectId);
    return;
  }
  // Added, not replaced: a file deleted since comes back, but none is lost to a
  // workspace another tab left half written
  await addToCopyFor(userId)(projectId, (await readCopyOf(name)).files);
};

/** The owner to file a workspace's copy under, as `userId` sets it aside */
const pickOwnerFor =
  (userId: string) =>
  ({ copies, occupant, rewriting }: AsideRecord) =>
  async (projectId: string, copy: AsideCopy): Promise<string> => {
    // Written into a workspace half one account's and half another's
    if (rewriting || occupant === userId) return unknownOwner();
    const owner =
      occupant ??
      (await findOwnerFor(userId)(projectId, await hashFiles(copy)));
    // A copy already kept for that account is never written over
    return owner in copies ? unknownOwner() : owner;
  };

/**
 * Keep the copy in workspace `name` for the account it belongs to, so that
 * `userId` can have the project's id. Removes nothing: the caller does, once
 * this has returned. Until then the record says whose the workspace is, so a
 * page that dies in between leaves nothing `userId` could upload.
 *
 * @returns the files the workspace held, all of them kept; `undefined` for a
 * workspace with none, which is one read mid-rewrite. A return cut short right
 * after the folder was cleared also reads as none, but the record has every
 * file then, so that gives an empty map and the return goes on. Throws when
 * the copy could not be stored
 */
export const setAsideFor =
  (userId: string) =>
  async (
    projectId: string,
    name: string
  ): Promise<Record<string, string> | undefined> => {
    await keepReturned(projectId, name);
    const copy = await readCopyOf(name);
    const record = await readAside(projectId);
    const { occupant, rewriting, copies } = record;
    const kept = occupant && copies[occupant];
    if (
      (rewriting && isKept(copy, record)) ||
      (kept && sameFiles(copy.files, kept.files))
    ) {
      // An earlier try got this far, and nothing was written here since. Its
      // own save of the folder tree may be what failed
      await PgFs.flush();
      return copy.files;
    }
    if (!Object.keys(copy.files).length) return undefined;

    const owner = await pickOwnerFor(userId)(record)(projectId, copy);
    reportIfNobodys(owner, projectId);
    await updateAsideWith((current) => ({
      ...current,
      copies: { ...current.copies, [owner]: copy },
      occupant: owner,
    }))(projectId);
    // The caller removes the only other copy next, so this one has to be
    // stored first: `writeConfigFile` only logs a folder tree that was not
    // saved. On a full disk both happen in memory, and the disk keeps the
    // workspace as it was
    await PgFs.flush();
    const landed = (await readAside(projectId)).copies[owner];
    if (!landed || !sameFiles(copy.files, landed.files)) {
      throw new Error(`the copy set aside of ${projectId} did not land`);
    }
    return copy.files;
  };

/** What the editor holds for workspace `name` that is not in `kept` */
export const readTypedWith =
  (kept: Record<string, string>) => (name: string) => {
    const buffers = PgExplorer.editorBuffers;
    return Object.fromEntries(
      Object.entries(kept).flatMap(([path, text]) => {
        const typed = buffers?.read(`/${name}/${path}`);
        return typed === undefined || typed === text ? [] : [[path, typed]];
      })
    );
  };

/**
 * Keep what was typed into workspace `name` since `kept`, its copy, was set
 * aside. The editor takes typing all the while, so this returns only once
 * the last look found nothing new, with nothing awaited after that look.
 *
 * @returns the files as kept, the typing included
 */
export const keepTypedWith =
  (kept: Record<string, string>) =>
  async (projectId: string, name: string): Promise<Record<string, string>> => {
    const typed = readTypedWith(kept)(name);
    if (!Object.keys(typed).length) return kept;

    const files = { ...kept, ...typed };
    await updateAsideWith((record) => {
      const { copies, occupant } = record;
      const held = occupant && copies[occupant];
      // Another copy than the one just kept is never written over
      const owner =
        held && sameFiles(held.files, kept) ? occupant : unknownOwner();
      reportIfNobodys(owner, projectId);
      return { ...record, copies: { ...copies, [owner]: { name, files } } };
    })(projectId);
    await PgFs.flush();
    return keepTypedWith(files)(projectId, name);
  };

/**
 * Remove the signed-in account's mark and base of a project whose workspace is
 * not its own. Throws while the mark is still there: with no workspace, the
 * next delete event would read it as this account's project deleted here, and
 * delete it from the account.
 */
export const dropMark = async (projectId: string) => {
  await PgSyncMark.remove(projectId);
  if (await PgSyncMark.exists(projectId)) {
    throw new Error(`the mark of ${projectId} was not removed`);
  }
  await PgSyncBase.clear(projectId);
};

/**
 * Forget whose files a workspace held, now that it is gone.
 *
 * Where they were another account's, the mark of the one signed in goes
 * first. It is about a copy that was not in the workspace, and with nothing
 * left to say so, the next delete event would read it as this account's
 * project deleted here, and delete it from the account. Kept where this
 * account's copy waits aside: it needs its mark when it returns.
 */
export const settleGoneWorkspace = async (projectId: string) => {
  // An ended session's too: its mark is still here
  const userId = markUserId();
  const { copies } = await readAside(projectId);
  if (userId && !(userId in copies) && (await isForeignTo(userId, projectId))) {
    await dropMark(projectId);
  }
  await vacate(projectId);
  forgetReturn(projectId);
};
