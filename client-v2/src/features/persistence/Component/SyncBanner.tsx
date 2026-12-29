import { RiAlertFill, RiErrorWarningFill } from "@remixicon/react";
import { Alert } from "@solana/ui/alert";
import { Button } from "@solana/ui/button";
import { useCallback, useEffect, useState } from "react";

import { limitBannerText } from "@/entities/project";
import { AsyncButton } from "@/shared/ds/async-button";
import { reportButtonFailure } from "@/shared/lib/report-button-failure";

import { PgCommon } from "../../../utils/common";
import { PgExplorer } from "../../../utils/explorer/explorer";
import { PgRouter } from "../../../utils/router";
import { PgTutorial } from "../../../utils/tutorial";
import { PgView } from "../../../utils/view";
import { RenameWorkspace } from "../../../views/sidebar/explorer/Component/Modals/RenameWorkspace";
import { report } from "../model/diagnostics";
import { tutorialProjectId } from "../model/project-id";
import { reconcile } from "../model/project-restore";
import type { Conflict, ConflictKind, Resolution } from "../model/project-sync";
import { isUsableSnapshot, PgProjectSync } from "../model/project-sync";
import { MAX_PROJECT_BODY_LABEL } from "../model/project-write.mjs";
import { persistenceTelemetry } from "../model/telemetry";
import { ConflictResolver } from "../ui/ConflictResolver";

/** `src/lib.rs`, or `src/lib.rs and 2 other files` */
const describePaths = (paths: string[]) =>
  paths.length === 1
    ? paths[0]
    : `${paths[0]} and ${paths.length - 1} other file${
        paths.length > 2 ? "s" : ""
      }`;

/**
 * A divergent conflict's files, by whether they still conflict (`open`) or
 * were raised again only because a refused answer was about them, and now
 * merge on their own (`settled`; see `refusedOf` in `project-sync.ts`). A
 * conflict that names no files counts every path as open; any other kind has
 * none.
 */
const splitPaths = (conflict: Conflict) => {
  if (conflict.kind !== "divergent") return { open: [], settled: [] };
  const { paths = [], files } = conflict;
  if (!files) return { open: paths, settled: [] };
  const settled = files.filter((f) => f.kind === "settled").map((f) => f.path);
  const open = files.filter((f) => f.kind !== "settled").map((f) => f.path);
  return { open, settled };
};

/** The path a message names first, set in code style */
const namedPath = (conflict: Conflict) => {
  const { open, settled } = splitPaths(conflict);
  return open[0] ?? settled[0];
};

/**
 * What a divergent conflict says. Everything else has already been merged by
 * the time this shows, so it names what is left rather than offering to
 * replace the whole project -- unless an answer was refused, in which case
 * files it was about wait, unmerged, for the user to look again.
 */
const divergentMessage = (conflict: Conflict) => {
  const { open, settled } = splitPaths(conflict);
  if (open.length) {
    const same = `${describePaths(
      open
    )} changed on another device and on this one, in the same place.`;
    return settled.length
      ? `${same} Other files changed again while you were resolving; review them before applying.`
      : `${same} Everything else was merged.`;
  }
  if (settled.length) {
    return `${describePaths(
      settled
    )} changed on another device while you were resolving. Review before applying.`;
  }
  return "This project changed on another device, and this one has unsaved changes.";
};

/**
 * What a banner button does: give an answer (`resolution`, only the answers a
 * button can give alone, since `resolved` carries content), or open the rename
 * dialog for the open project, which is the project the banner is about, or
 * start a tutorial again in this account (`startOver`)
 */
type Action = { label: string } & (
  | {
      kind: "answer";
      resolution: Exclude<Extract<Resolution, string>, "start-over">;
    }
  | { kind: "rename" }
  | { kind: "start-over" }
  | { kind: "open-own-copy" }
);

/**
 * What the user is shown, and what each answer does. Titles and tones follow
 * the designers' failure-states spec (Spec 08, ACCT-06 to ACCT-09): a question
 * about two copies is a warning, a project that has stopped uploading is an
 * error. The first action is the one the banner expects, after Resolve… where
 * that shows
 */
type Prompt<K extends ConflictKind> = {
  title: string;
  variant: "warning" | "error";
  message: (conflict: Extract<Conflict, { kind: K }>) => string;
  actions: Action[] | ((conflict: Extract<Conflict, { kind: K }>) => Action[]);
};

const PROMPTS: { [K in ConflictKind]: Prompt<K> } = {
  divergent: {
    title: "Changed on another device",
    variant: "warning",
    message: divergentMessage,
    actions: [
      { label: "Keep this version", kind: "answer", resolution: "keep-local" },
      {
        label: "Take the other version",
        kind: "answer",
        resolution: "take-server",
      },
    ],
  },
  "deleted-elsewhere": {
    title: "Deleted on another device",
    variant: "warning",
    message: () =>
      "This project was deleted on another device, but this one has unsaved changes.",
    actions: [
      { label: "Keep a copy", kind: "answer", resolution: "keep-as-new" },
      { label: "Delete anyway", kind: "answer", resolution: "delete-local" },
    ],
  },
  // Another account's copy of a tutorial holds the id this account needs. The
  // copy is kept on this device, so the answer asks for no confirmation
  "other-account": {
    title: "Not saved to your account",
    variant: "warning",
    message: ({ hasOwnCopy }) =>
      hasOwnCopy
        ? "Another account started this tutorial in this browser, so your changes here are not saved to your account. Your account has its own copy, and the other one stays in this browser."
        : "Another account started this tutorial in this browser, so your progress here is not saved to your account. The other account's copy stays in this browser.",
    actions: ({ hasOwnCopy }) =>
      hasOwnCopy
        ? [{ label: "Open my copy", kind: "open-own-copy" }]
        : [{ label: "Start over in my account", kind: "start-over" }],
  },
  // The two below are refusals rather than questions, so they name the thing
  // the user has to go and change and then offer a retry. The retry is not a
  // convenience: a project with a question outstanding is not pushed again, so
  // without something to press, renaming the project or deleting the file
  // that made it too big would fix the cause and leave it stuck anyway. A
  // taken name also offers the rename itself; renaming still uploads nothing
  // while the question stands, so the retry stays a press of its own
  "name-taken": {
    title: "Not syncing",
    variant: "error",
    message: () =>
      "Another project in your account uses this name. Rename this one, then try again.",
    actions: [
      { label: "Rename", kind: "rename" },
      { label: "Try again", kind: "answer", resolution: "retry" },
    ],
  },
  // A limit names itself and what is over it; the body cap names no limit
  "too-large": {
    title: "Too large to sync",
    variant: "error",
    message: ({ limit }) =>
      limit
        ? limitBannerText(limit)
        : `This project is over ${MAX_PROJECT_BODY_LABEL}. Remove or shrink its largest files, then try again.`,
    actions: [{ label: "Try again", kind: "answer", resolution: "retry" }],
  },
};

/**
 * `conflict`'s prompt, typed for any conflict. TypeScript cannot tie
 * `PROMPTS[conflict.kind]` to `conflict`'s own kind, so the one widening is
 * here: the mapped type above has already checked each entry against its kind.
 */
const promptFor = (conflict: Conflict) =>
  PROMPTS[conflict.kind] as Prompt<ConflictKind> & {
    message: (conflict: Conflict) => string;
    actions: Action[] | ((conflict: Conflict) => Action[]);
  };

/** How long `hasLeftTutorial` waits for the page to move */
const LEAVE_TIMEOUT_MS = 5000;

/**
 * Wait until the page has left tutorial `name`, whose workspace was removed.
 * The removal navigates away without being awaited, and until the router
 * hears of it `PgTutorial.open` takes the tutorial for open and does nothing,
 * which left the user on Home.
 *
 * @returns whether the page left in time
 */
const hasLeftTutorial = async (name: string): Promise<boolean> => {
  const deadline = Date.now() + LEAVE_TIMEOUT_MS;
  while (PgTutorial.current?.name === name) {
    if (Date.now() >= deadline) return false;
    await PgCommon.sleep(20);
  }
  return true;
};

/**
 * Open a tutorial's workspace. One whose name is not the tutorial's own, as
 * when that name was taken as it came down, opens as any other project
 */
const openWorkspace = async (name: string) => {
  if (PgTutorial.isWorkspaceTutorial(name)) return PgTutorial.open(name);
  if (name !== PgExplorer.currentWorkspaceName) {
    await PgExplorer.switchWorkspace(name);
  }
  await PgRouter.navigate("/");
};

/** Report `message` and throw it, for the button to say that it failed */
const fail = (message: string): never => {
  const error = new Error(message);
  report(message, error);
  throw error;
};

/**
 * Free a tutorial's id from the other account's copy, run a pass, which brings
 * down the account's own copy where it has one, and open what the account has:
 * that copy, or the tutorial from its beginning. Whether it has one is asked
 * now, not taken from the question, which a refused push raises without
 * knowing.
 */
const takeOver = async (projectId: string) => {
  // By the id: the other account may have renamed its workspace
  const tutorial = PgTutorial.all.find(
    ({ name }) => tutorialProjectId(name) === projectId
  );
  if (!tutorial) throw new Error(`start over ${projectId}: no such tutorial`);

  const shown = PgTutorial.current?.name;
  if (!(await PgProjectSync.resolve(projectId, "start-over"))) {
    throw new Error(`start over ${projectId}: the tutorial was not freed`);
  }
  // Still there when the leftover had gone back to its owner already
  const isRemoved = !PgExplorer.workspaceNameOf(projectId);
  const hasLeft = !shown || !isRemoved || (await hasLeftTutorial(shown));
  await reconcile();
  if (!hasLeft) fail(`start over ${projectId}: the page did not leave`);

  const local = PgExplorer.workspaceNameOf(projectId);
  if (local) return openWorkspace(local);
  // Opened from its beginning, the tutorial would look as if this account
  // never started it. A row with no files is one a chat made, with no code
  const own = await PgProjectSync.read(projectId);
  if (!own || (own !== "gone" && isUsableSnapshot(own.snapshot))) {
    fail(`start over ${projectId}: the account's copy did not come`);
  }
  await PgTutorial.open(tutorial.name);
};

/**
 * Say why a project has stopped syncing, and offer the way out.
 *
 * Mostly that means asking which copy to keep, because the failure this
 * prevents is "I opened the project on my phone and lost an afternoon on my
 * laptop". Asked only about what a merge could not settle -- lines both
 * devices changed. Anything that overlaps, or merely touches, is a question
 * rather than a guess, because a bad merge is worse than a question.
 *
 * It is the *only* place the user is asked anything. Every other outcome --
 * taking the server's copy, pushing this device's, finishing a delete -- is
 * decided by `reconcile` without involving them, because in those cases only
 * one side has work in it.
 *
 * The refusals (`name-taken`, `too-large`) are here for a different reason:
 * not because there is a choice to make, but because a project that has
 * stopped uploading is otherwise indistinguishable from one that is up to
 * date. Silence is the wrong answer to "your work is no longer being saved".
 *
 * Shown for the current workspace only, and re-read on every change to the
 * outstanding set. It used to subscribe to a raise-only event and so stayed on
 * screen for the rest of the session once triggered, including over unrelated
 * projects.
 */
const SyncBanner = () => {
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [busy, setBusy] = useState(false);
  // The project whose resolve view is open. Kept apart from `conflict`: an
  // answer clears the question before it uploads, and the view decides for
  // itself whether that means it is done
  const [resolving, setResolving] = useState<string | null>(null);
  const closeResolver = useCallback(() => setResolving(null), []);

  const refresh = useCallback(() => {
    // TODO(HOO-2602): a project refused while not open (reconcile,
    // `pushNeverSynced`) shows nothing until it is opened. The account cap
    // (HOO-2538) meets this most: a device signing in with more unsynced
    // projects than the account can take learns of each only on opening it.
    setConflict(PgProjectSync.conflictFor(PgExplorer.currentWorkspaceId));
  }, []);

  useEffect(() => {
    refresh();
    const subscriptions = [
      PgProjectSync.onDidChangeConflicts(refresh),
      // A conflict belongs to a project, so switching away from it has to take
      // the banner with it
      PgExplorer.onDidSwitchWorkspace(refresh),
    ];
    return () => {
      for (const sub of subscriptions) sub.dispose();
    };
  }, [refresh]);

  const answer = async (resolution: Resolution) => {
    if (!conflict) return;
    if (resolution === "keep-local" || resolution === "take-server") {
      persistenceTelemetry.track("sync_whole_file_answered", {
        decision: resolution,
        via: "banner",
      });
    }
    setBusy(true);
    try {
      // A resolution that failed -- offline, or the server refused again --
      // leaves the prompt up. Clearing it here would strand the project with
      // nothing on screen to say so.
      await PgProjectSync.resolve(conflict.projectId, resolution);
    } finally {
      setBusy(false);
      refresh();
    }
  };

  /** What pressing `action` does, and what a failure says did not happen */
  const pressOf = (action: Action, { projectId }: Conflict) => {
    switch (action.kind) {
      case "rename":
        return {
          run: () => PgView.setModal(RenameWorkspace),
          failure: "rename the project",
        };
      case "start-over":
        return {
          run: () => takeOver(projectId),
          failure: "start the tutorial over",
        };
      case "open-own-copy":
        return {
          run: () => takeOver(projectId),
          failure: "open your copy",
        };
      case "answer":
        return {
          run: () => answer(action.resolution),
          failure: "apply your choice",
        };
    }
  };

  const renderBanner = (shown: Conflict) => {
    const prompt = promptFor(shown);
    // Line by line needs the lines: a divergence the merge never got as far as
    // naming files keeps the two whole-project answers only
    const resolvable = shown.kind === "divergent" && !!shown.files?.length;
    const message = prompt.message(shown);
    const actions =
      typeof prompt.actions === "function"
        ? prompt.actions(shown)
        : prompt.actions;

    const named = namedPath(shown);
    const at = named ? message.indexOf(named) : -1;
    const isError = prompt.variant === "error";

    // The icon, then a column of the title, the message and the answers, as
    // the design system lays out an alert with actions: `sm` buttons, raised
    // for the one the banner expects, ghost for the rest
    return (
      <Alert.Root
        data-ds
        tone={isError ? "danger" : "warning"}
        role="alert"
        data-testid="sync-banner"
        // The slots and variant the old Callout drew: the tests and the
        // browser suite find the banner by them
        data-slot="callout"
        data-variant={prompt.variant}
      >
        {isError ? (
          <RiErrorWarningFill aria-hidden="true" />
        ) : (
          <RiAlertFill aria-hidden="true" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Alert.Title render={<div />} data-slot="callout-title">
            {prompt.title}
          </Alert.Title>
          <Alert.Description render={<div />} data-slot="callout-description">
            <p className="m-0 wrap-anywhere">
              {named && at >= 0 ? (
                <>
                  {message.slice(0, at)}
                  <code className="rounded-item bg-emphasized px-2xs py-px type-mono-inline">
                    {named}
                  </code>
                  {message.slice(at + named.length)}
                </>
              ) : (
                message
              )}
            </p>
          </Alert.Description>
          <div
            data-slot="callout-actions"
            className="mt-xs flex flex-wrap items-center gap-2xs"
          >
            {actions.map((action) => {
              const { run, failure } = pressOf(action, shown);
              return (
                <AsyncButton
                  key={action.label}
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={run}
                  onError={reportButtonFailure(failure)}
                >
                  {action.label}
                </AsyncButton>
              );
            })}
            {resolvable && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy || !!resolving}
                onClick={() => setResolving(shown.projectId)}
              >
                Resolve…
              </Button>
            )}
          </div>
        </div>
      </Alert.Root>
    );
  };

  // Beside the banner rather than in it, so the view stays mounted, choices
  // and all, while an answer briefly clears the question
  return (
    <>
      {conflict && renderBanner(conflict)}
      {resolving && (
        <ConflictResolver projectId={resolving} onClose={closeResolver} />
      )}
    </>
  );
};

export default SyncBanner;
