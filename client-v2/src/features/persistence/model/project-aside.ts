import { PgExplorer } from "../../../utils/explorer/explorer";
import { type AsideCopy, readAside, writeAside } from "./aside-records";
import type { FileHashes } from "./snapshot";
import { hashFiles, sameUserFiles, snapshotOf } from "./snapshot";
import { PgSyncClaim } from "./sync-claim";
import { PgSyncMark } from "./sync-mark";

/**
 * An owner for a copy no account here can be shown to own. Not an id an
 * account can have, so the copy is never handed to anyone; it stays on the
 * device, where a person can still recover it by hand.
 */
const unknownOwner = () => `~unknown:${Date.now()}`;

/**
 * Whose copy a workspace holds, when it is not `userId`'s.
 *
 * The only other account that ever synced or started the project here, or,
 * of several, the only one whose last agreement matches these files. Anything
 * less certain is nobody's: a wrong guess would put one person's work into
 * another's account on its next sign-in.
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

/**
 * Keep the copy in workspace `name` for the account it belongs to, so that
 * `userId` can have the project's id. Removes nothing: the caller does, once
 * this has returned.
 *
 * @param opts.returning `userId` when its own copy is about to replace this one
 * @returns the files kept; `undefined` for a workspace with none, which is
 * one read mid-rewrite. Throws when the copy could not be stored
 */
export const setAside =
  ({ userId, returning }: { userId: string; returning?: boolean }) =>
  async ({
    projectId,
    name,
  }: {
    projectId: string;
    name: string;
  }): Promise<Record<string, string> | undefined> => {
    const copy = await copyOf(name);
    if (!Object.keys(copy.files).length) return undefined;

    const { copies, occupant } = await readAside(projectId);
    const owner =
      occupant && occupant !== userId
        ? occupant
        : await ownerOf({ userId, projectId, hashes: await hashFiles(copy) });
    // A copy already kept for that account is never written over
    const key = owner in copies ? unknownOwner() : owner;

    await writeAside(projectId, {
      copies: { ...copies, [key]: copy },
      ...(returning ? { returning: userId } : {}),
    });
    // Read back before the caller removes the only other copy
    if (!(await readAside(projectId)).copies[key]) {
      throw new Error(`the copy set aside of ${projectId} did not land`);
    }
    return copy.files;
  };
