// The resolve view loads Monaco, which jsdom cannot run; it is not opened
vi.mock("../ui/ConflictResolver", () => ({ ConflictResolver: () => null }));
// The rename dialog reads the app's settings, which a test never boots
vi.mock(
  "../../../views/sidebar/explorer/Component/Modals/RenameWorkspace",
  () => ({
    RenameWorkspace: () => undefined,
  })
);
// What the pass does is `project-restore.test.ts`'s
vi.mock("../model/project-restore", () => ({ reconcile: vi.fn() }));
// The banner binds its onError at render, before a test could spy on it
const report = vi.hoisted(() => vi.fn());
vi.mock("@/shared/lib/report-button-failure", () => ({
  reportButtonFailure: vi.fn(() => report),
}));

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LimitExceeded } from "@/entities/project";
import { reportButtonFailure } from "@/shared/lib/report-button-failure";
import {
  initTelemetry,
  memoryProvider,
  resetTelemetry,
} from "@/shared/lib/telemetry";
import { requireFor } from "@/test-utils/require-for";

import { PgExplorer } from "../../../utils/explorer/explorer";
import { PgRouter } from "../../../utils/router";
import { PgTutorial } from "../../../utils/tutorial";
import { PgView } from "../../../utils/view";
import { RenameWorkspace } from "../../../views/sidebar/explorer/Component/Modals/RenameWorkspace";
import type { FileConflict } from "../model/merge";
import { reconcile } from "../model/project-restore";
import type { Conflict } from "../model/project-sync";
import { PgProjectSync } from "../model/project-sync";
import SyncBanner from "./SyncBanner";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("SyncBanner telemetry", () => {
  let container: HTMLDivElement;
  let root: Root;
  let sent: ReturnType<typeof memoryProvider>;

  beforeEach(async () => {
    sent = memoryProvider();
    initTelemetry({ providers: [sent] });
    vi.spyOn(PgExplorer, "currentWorkspaceId", "get").mockReturnValue("p1");
    vi.spyOn(PgExplorer, "onDidSwitchWorkspace").mockReturnValue({
      dispose: () => undefined,
    });
    vi.spyOn(PgProjectSync, "onDidChangeConflicts").mockReturnValue({
      dispose: () => undefined,
    });
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "p1",
      kind: "divergent",
      paths: ["src/lib.rs"],
    });
    vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(<SyncBanner />));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    resetTelemetry();
  });

  it.each([
    ["Keep this version", "keep-local"],
    ["Take the other version", "take-server"],
  ])("tracks %s from the banner", async (label, answer) => {
    const found = requireFor(`the "${label}" button`)(
      Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === label
      )
    );
    await act(async () => found.click());

    expect(sent.events).toEqual([
      {
        name: "sync_whole_file_answered",
        params: { decision: answer, via: "banner" },
      },
    ]);
    expect(PgProjectSync.resolve).toHaveBeenCalledWith("p1", answer);
  });

  it("reports an answer that fails and leaves the prompt up", async () => {
    const failure = new Error("offline");
    vi.spyOn(PgProjectSync, "resolve").mockRejectedValue(failure);
    const found = requireFor('the "Keep this version" button')(
      Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Keep this version"
      )
    );
    await act(async () => found.click());

    expect(reportButtonFailure).toHaveBeenCalledWith("apply your choice");
    expect(report).toHaveBeenCalledWith(failure);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(found.disabled).toBe(false);
  });
});

describe("SyncBanner wording", () => {
  let container: HTMLDivElement;
  let root: Root;

  /** The banner's text for a divergent conflict over `files` */
  const messageFor = async (files: FileConflict[]) => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "p1",
      kind: "divergent",
      paths: files.map(({ path }) => path),
      files,
    });
    // The banner reads the conflict as it mounts, so each question is a mount
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<SyncBanner />));
    return container.querySelector('[role="alert"] p')?.textContent;
  };

  /** A file still in conflict */
  const open = (path: string): FileConflict => ({
    kind: "whole",
    path,
    local: "mine",
    server: "theirs",
    localHash: "l",
    serverHash: "s",
  });
  /** A file a refused answer was about, which now merges on its own */
  const settled = (path: string): FileConflict => ({
    kind: "settled",
    path,
    content: "merged",
  });

  beforeEach(() => {
    vi.spyOn(PgExplorer, "currentWorkspaceId", "get").mockReturnValue("p1");
    vi.spyOn(PgExplorer, "onDidSwitchWorkspace").mockReturnValue({
      dispose: () => undefined,
    });
    vi.spyOn(PgProjectSync, "onDidChangeConflicts").mockReturnValue({
      dispose: () => undefined,
    });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("offers the answers first, then Resolve…, under the text", async () => {
    await messageFor([open("src/lib.rs")]);
    const actions = requireFor("the banner's actions")(
      container.querySelector('[data-slot="callout-actions"]')
    );
    expect(
      Array.from(actions.querySelectorAll("button"), (b) => b.textContent)
    ).toEqual(["Keep this version", "Take the other version", "Resolve…"]);
    expect(actions.closest('[data-slot="callout"]')).not.toBeNull();
  });

  it("offers no Resolve… on a conflict that names no files", async () => {
    await messageFor([]);
    expect(
      Array.from(
        container.querySelectorAll('[data-slot="callout-actions"] button'),
        (b) => b.textContent
      )
    ).toEqual(["Keep this version", "Take the other version"]);
  });

  it("draws the answers under the message, in the banner's own column", async () => {
    await messageFor([open("src/lib.rs")]);
    const description = requireFor("the banner's description")(
      container.querySelector('[data-slot="callout-description"]')
    );
    expect(
      description.parentElement?.querySelector(
        ':scope > [data-slot="callout-actions"]'
      )
    ).not.toBeNull();

    const keep = requireFor("the answer")(
      Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Keep this version"
      )
    );
    expect(keep.className).not.toMatch(/hover:bg-muted|hover:text-foreground/);
  });

  it("names only the files still in conflict as changed in the same place", async () => {
    expect(await messageFor([open("src/lib.rs"), open("Cargo.toml")])).toBe(
      "src/lib.rs and 1 other file changed on another device and on this one, in the same place. Everything else was merged."
    );
    expect(await messageFor([settled("Cargo.toml"), open("src/lib.rs")])).toBe(
      "src/lib.rs changed on another device and on this one, in the same place. Other files changed again while you were resolving; review them before applying."
    );
  });

  it("does not call a refused answer's merged files a same-place change", async () => {
    expect(await messageFor([settled("src/lib.rs")])).toBe(
      "src/lib.rs changed on another device while you were resolving. Review before applying."
    );
  });

  it("names the limit a project too large to sync is over", async () => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "p1",
      kind: "too-large",
    });
    await act(async () => root.render(<SyncBanner />));
    expect(container.querySelector('[role="alert"] p')?.textContent).toBe(
      "This project is over 1 MiB. Remove or shrink its largest files, then try again."
    );
  });

  it("says another project in the account uses the name", async () => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "p1",
      kind: "name-taken",
    });
    await act(async () => root.render(<SyncBanner />));
    expect(container.querySelector('[role="alert"] p')?.textContent).toBe(
      "Another project in your account uses this name. Rename this one, then try again."
    );
  });

  it("offers to keep a copy of a project deleted on another device", async () => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "p1",
      kind: "deleted-elsewhere",
    });
    await act(async () => root.render(<SyncBanner />));
    expect(container.querySelector('[role="alert"] p')?.textContent).toBe(
      "This project was deleted on another device, but this one has unsaved changes."
    );
    const labels = Array.from(container.querySelectorAll("button")).map(
      (b) => b.textContent
    );
    expect(labels).toContain("Keep a copy");
    expect(labels).toContain("Delete anyway");
  });

  it.each([
    ["Keep a copy", "keep-as-new"],
    ["Delete anyway", "delete-local"],
  ])(
    "answers a project deleted elsewhere with %s as %s",
    async (label, resolution) => {
      vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
        projectId: "p1",
        kind: "deleted-elsewhere",
      });
      const resolve = vi
        .spyOn(PgProjectSync, "resolve")
        .mockResolvedValue(true);
      await act(async () => root.render(<SyncBanner />));
      const button = requireFor(`the "${label}" button`)(
        Array.from(container.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === label
        )
      );
      await act(async () => button.click());

      expect(resolve).toHaveBeenCalledWith("p1", resolution);
    }
  );
});

describe("SyncBanner titles and actions", () => {
  let container: HTMLDivElement;
  let root: Root;

  /** Mount the banner over a conflict of `kind` */
  const mount = async (kind: Exclude<Conflict["kind"], "other-account">) => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "p1",
      kind,
    });
    await act(async () => root.render(<SyncBanner />));
  };
  const buttonLabels = () =>
    Array.from(container.querySelectorAll("button")).map((b) =>
      b.textContent?.trim()
    );

  beforeEach(() => {
    vi.spyOn(PgExplorer, "currentWorkspaceId", "get").mockReturnValue("p1");
    vi.spyOn(PgExplorer, "onDidSwitchWorkspace").mockReturnValue({
      dispose: () => undefined,
    });
    vi.spyOn(PgProjectSync, "onDidChangeConflicts").mockReturnValue({
      dispose: () => undefined,
    });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it.each([
    {
      kind: "divergent",
      title: "Changed on another device",
      variant: "warning",
    },
    {
      kind: "deleted-elsewhere",
      title: "Deleted on another device",
      variant: "warning",
    },
    { kind: "name-taken", title: "Not syncing", variant: "error" },
    { kind: "too-large", title: "Too large to sync", variant: "error" },
  ] as const)(
    "titles a $kind conflict $title in a $variant callout",
    async ({ kind, title, variant }) => {
      await mount(kind);
      const callout = container.querySelector('[data-slot="callout"]');
      expect(callout?.getAttribute("data-variant")).toBe(variant);
      expect(
        callout?.querySelector('[data-slot="callout-title"]')?.textContent
      ).toBe(title);
    }
  );

  it("offers Rename before Try again when the name is taken", async () => {
    await mount("name-taken");
    expect(buttonLabels()).toEqual(["Rename", "Try again"]);
  });

  it("opens the rename dialog for the open project from Rename", async () => {
    const setModal = vi.spyOn(PgView, "setModal").mockResolvedValue(undefined);
    const resolve = vi.spyOn(PgProjectSync, "resolve");
    await mount("name-taken");
    const rename = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Rename"
    );
    if (!rename) throw new Error("the banner offers no Rename");
    await act(async () => rename.click());

    expect(setModal).toHaveBeenCalledWith(RenameWorkspace);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("uploads again from Try again when the name is taken", async () => {
    const resolve = vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
    const setModal = vi.spyOn(PgView, "setModal").mockResolvedValue(undefined);
    await mount("name-taken");
    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Try again"
    );
    if (!retry) throw new Error("the banner offers no Try again");
    await act(async () => retry.click());

    expect(resolve).toHaveBeenCalledWith("p1", "retry");
    expect(setModal).not.toHaveBeenCalled();
  });

  /** Mount the banner over another account's copy of a tutorial */
  const mountOtherAccount = async (hasOwnCopy: boolean) => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue({
      projectId: "tut:hello",
      kind: "other-account",
      hasOwnCopy,
    });
    vi.spyOn(PgExplorer, "workspaceNameOf").mockReturnValue("Renamed");
    // The account has none of its own, unless a test says otherwise
    vi.spyOn(PgProjectSync, "read").mockResolvedValue("gone");
    PgTutorial.all = [{ name: "Hello" }] as typeof PgTutorial.all;
    await act(async () => root.render(<SyncBanner />));
  };
  const press = async () => {
    const button = container.querySelector("button");
    if (!button) throw new Error("the banner offers nothing to press");
    await act(async () => button.click());
  };

  it("says a tutorial another account started is not saved, and offers to start over", async () => {
    await mountOtherAccount(false);
    expect(container.textContent).toContain(
      "Another account started this tutorial in this browser, so your progress here is not saved to your account. The other account's copy stays in this browser."
    );
    expect(buttonLabels()).toEqual(["Start over in my account"]);
  });

  it("offers the account's own copy when it has one", async () => {
    await mountOtherAccount(true);
    expect(buttonLabels()).toEqual(["Open my copy"]);
  });

  it("frees the tutorial, asks the account, then opens it", async () => {
    const order: string[] = [];
    vi.spyOn(PgProjectSync, "resolve").mockImplementation(async (id, how) => {
      order.push(`${id} ${String(how)}`);
      return true;
    });
    vi.mocked(reconcile).mockImplementation(async () => {
      order.push("reconcile");
      return {} as never;
    });
    vi.spyOn(PgTutorial, "open").mockImplementation(async (name) => {
      order.push(`open ${name}`);
    });
    await mountOtherAccount(false);
    vi.mocked(PgExplorer.workspaceNameOf).mockReturnValue(undefined);
    await press();

    expect(order).toEqual(["tut:hello start-over", "reconcile", "open Hello"]);
  });

  it("opens the tutorial only once the page has left the removed one", async () => {
    let current: { name: string } | undefined = { name: "Hello" };
    Object.defineProperty(PgTutorial, "current", {
      configurable: true,
      get: () => current,
    });
    try {
      vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
      const open = vi.spyOn(PgTutorial, "open").mockResolvedValue(undefined);
      await mountOtherAccount(false);
      vi.mocked(PgExplorer.workspaceNameOf).mockReturnValue(undefined);
      await press();
      // `PgTutorial.open` does nothing for the tutorial it takes for open
      expect(open).not.toHaveBeenCalled();

      current = undefined;
      await act(() => vi.waitFor(() => expect(open).toHaveBeenCalled()));
      expect(open).toHaveBeenCalledWith("Hello");
    } finally {
      Reflect.deleteProperty(PgTutorial, "current");
    }
  });

  it("opens the account's copy under the name it came down with", async () => {
    vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
    const open = vi.spyOn(PgTutorial, "open").mockResolvedValue(undefined);
    const go = vi.spyOn(PgRouter, "navigate").mockResolvedValue(undefined);
    const switchTo = vi
      .spyOn(PgExplorer, "switchWorkspace")
      .mockResolvedValue(undefined);
    await mountOtherAccount(true);
    // The tutorial's own name was taken, and no tutorial has this one
    vi.mocked(PgExplorer.workspaceNameOf).mockReturnValue("Hello imported");
    await press();

    expect(switchTo).toHaveBeenCalledWith("Hello imported");
    expect(go).toHaveBeenCalledWith("/");
    expect(open).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "opens nothing when the account's own copy did not come (offered: %s)",
    async (hasOwnCopy) => {
      vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
      const open = vi.spyOn(PgTutorial, "open").mockResolvedValue(undefined);
      await mountOtherAccount(hasOwnCopy);
      // It is on the server, and only the download failed
      vi.mocked(PgProjectSync.read).mockResolvedValue({
        id: "tut:hello",
        name: "Hello",
        kind: "tutorial",
        updatedAt: "t1",
        snapshot: { files: { "src/lib.rs": "mine" } },
      });
      vi.mocked(PgExplorer.workspaceNameOf).mockReturnValue(undefined);
      await press();

      expect(open).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalled();
    }
  );

  it("starts the tutorial over when the account's row holds no files", async () => {
    vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
    const open = vi.spyOn(PgTutorial, "open").mockResolvedValue(undefined);
    await mountOtherAccount(false);
    // Made by a chat before the code ever uploaded
    vi.mocked(PgProjectSync.read).mockResolvedValue({
      id: "tut:hello",
      name: "Hello",
      kind: "tutorial",
      updatedAt: "t1",
      snapshot: { files: {} },
    });
    vi.mocked(PgExplorer.workspaceNameOf).mockReturnValue(undefined);
    await press();

    expect(open).toHaveBeenCalledWith("Hello");
  });

  it("says it failed when the page never leaves the removed tutorial", async () => {
    Object.defineProperty(PgTutorial, "current", {
      configurable: true,
      get: () => ({ name: "Hello" }),
    });
    try {
      vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(true);
      const open = vi.spyOn(PgTutorial, "open").mockResolvedValue(undefined);
      await mountOtherAccount(false);
      vi.mocked(PgExplorer.workspaceNameOf).mockReturnValue(undefined);
      let now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => (now += 6000));
      await press();

      expect(open).not.toHaveBeenCalled();
      expect(report).toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(PgTutorial, "current");
    }
  });

  it("opens nothing when the copy could not be set aside", async () => {
    vi.spyOn(PgProjectSync, "resolve").mockResolvedValue(false);
    const open = vi.spyOn(PgTutorial, "open").mockResolvedValue(undefined);
    await mountOtherAccount(false);
    await press();

    expect(open).not.toHaveBeenCalled();
    expect(buttonLabels()).toEqual(["Start over in my account"]);
  });

  it("offers only Try again when the project is too large", async () => {
    await mount("too-large");
    expect(buttonLabels()).toEqual(["Try again"]);
  });
});

describe("SyncBanner limit wording", () => {
  let container: HTMLDivElement;
  let root: Root;

  /** The banner's text, and its one button, for a `too-large` conflict */
  const bannerFor = async (limit?: LimitExceeded) => {
    vi.spyOn(PgProjectSync, "conflictFor").mockReturnValue(
      limit
        ? { projectId: "p1", kind: "too-large", limit }
        : { projectId: "p1", kind: "too-large" }
    );
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<SyncBanner />));
    const banner = requireFor("the sync banner")(
      container.querySelector('[data-testid="sync-banner"]')
    );
    expect(banner.getAttribute("role")).toBe("alert");
    return {
      text: banner.querySelector("p")?.textContent,
      buttons: Array.from(banner.querySelectorAll("button")).map((b) =>
        b.textContent?.trim()
      ),
    };
  };

  beforeEach(() => {
    vi.spyOn(PgExplorer, "currentWorkspaceId", "get").mockReturnValue("p1");
    vi.spyOn(PgExplorer, "onDidSwitchWorkspace").mockReturnValue({
      dispose: () => undefined,
    });
    vi.spyOn(PgProjectSync, "onDidChangeConflicts").mockReturnValue({
      dispose: () => undefined,
    });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("names one file over the file size limit", async () => {
    expect(
      await bannerFor({
        reason: "file-too-large",
        limit: 131_072,
        paths: ["src/lib.rs"],
        sizes: { "src/lib.rs": 143_360 },
      })
    ).toEqual({
      text: "src/lib.rs is 140 KB. A file can be at most 128 KB. Shrink or remove it, then try again.",
      buttons: ["Try again"],
    });
  });

  it("names the body cap when the refusal names no limit", async () => {
    expect((await bannerFor()).text).toBe(
      "This project is over 1 MiB. Remove or shrink its largest files, then try again."
    );
  });
});
