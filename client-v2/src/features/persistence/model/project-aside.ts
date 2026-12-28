import { PgExplorer } from "../../../utils/explorer/explorer";
import { PgFs } from "../../../utils/explorer/fs";
import {
  type AsideCopy,
  type AsideRecord,
  readAside,
  unknownOwner,
  updateAside,
} from "./aside-records";
import type { FileHashes } from "./snapshot";
import { hashFiles, sameUserFiles, snapshotOf } from "./snapshot";
import { PgSyncClaim } from "./sync-claim";
import { PgSyncMark } from "./sync-mark";

/**
 * Whose copy a workspace holds, when it is not `userId`'s.
 *
 * The only other account that ever synced or started the project here, or,
 * of several, the only one whose last agreement matches these files. Anything
 * less certain is nobody's: a wrong guess would put one person's work into
 * another's account on its next sign-in. A tutorial started signed out goes to
 * that only account too, as it does when the account signs in on it.
 */
const ownerOf = async ({
  userId,
  projectId,
  hashes,
}: {
  userId: string;
  projectId: string;
  hashes: FileHashes;
}): Promise<string> => {
  const owners = [
    ...new Set([
      ...(await PgSyncMark.ownersOf(projectId)),
      ...(await PgSyncClaim.ownersOf(projectId)),
    ]),
  ].filter((owner) => owner !== userId);
  if (owners.length === 1) return owners[0];

  const matching: string[] = [];
  for (const owner of owners) {
    const agreed = await PgSyncMark.filesOf(owner, projectId);
    if (agreed && sameUserFiles(agreed, hashes)) matching.push(owner);
  }
  return matching.length === 1 ? matching[0] : unknownOwner();
};

/** A workspace's files, with typing the editor has not saved yet */
const copyOf = async (name: string): Promise<AsideCopy> => {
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

const sameCopy = (a: AsideCopy, b: AsideCopy | undefined) =>
  !!b &&
  Object.keys(a.files).length === Object.keys(b.files).length &&
  Object.entries(a.files).every(([path, text]) => b.files[path] === text);

/** The owner to file a workspace's copy under, as `userId` sets it aside */
const ownerToFile = async (
  {
    userId,
    projectId,
    copy,
  }: { userId: string; projectId: string; copy: AsideCopy },
  { copies, occupant, rewriting }: AsideRecord
): Promise<string> => {
  // Written into a workspace half one account's and half another's
  if (rewriting || occupant === userId) return unknownOwner();
  const owner =
    occupant ??
    (await ownerOf({ userId, projectId, hashes: await hashFiles(copy) }));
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
 * workspace with none, which is one read mid-rewrite. Throws when the copy
 * could not be stored
 */
export const setAside =
  ({ userId }: { userId: string }) =>
  async ({
    projectId,
    name,
  }: {
    projectId: string;
    name: string;
  }): Promise<Record<string, string> | undefined> => {
    const copy = await copyOf(name);
    const record = await readAside(projectId);
    // An earlier try got this far: nothing was written here since
    const { occupant, rewriting, copies } = record;
    if (rewriting && isKept(copy, record)) return copy.files;
    if (!Object.keys(copy.files).length) return undefined;
    if (occupant && sameCopy(copy, copies[occupant])) return copy.files;

    const owner = await ownerToFile({ userId, projectId, copy }, record);
    await updateAside((current) => ({
      ...current,
      copies: { ...current.copies, [owner]: copy },
      occupant: owner,
    }))(projectId);
    // The caller removes the only other copy next, so this one has to be on
    // disk: `writeConfigFile` only logs a folder tree that was not saved
    await PgFs.flush();
    if (!sameCopy(copy, (await readAside(projectId)).copies[owner])) {
      throw new Error(`the copy set aside of ${projectId} did not land`);
    }
    return copy.files;
  };
