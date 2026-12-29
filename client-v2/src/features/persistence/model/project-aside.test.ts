import type { MockInstance } from "vitest";

import { PgExplorer } from "../../../utils/explorer/explorer";
import { PgFs } from "../../../utils/explorer/fs";
import { PgWorkspace } from "../../../utils/explorer/workspace";
import { onHandOver } from "../../../utils/explorer/workspace-handover";
import { isForeignTo, occupy, readAside, vacate } from "./aside-records";
import { clearFailures, getFailures } from "./diagnostics";
import { settleGoneWorkspace } from "./project-aside";
import { reconcile, releaseLocalProjects } from "./project-restore";
import type { ServerProject } from "./project-sync";
import { PgProjectSync } from "./project-sync";
import { hashFiles } from "./snapshot";
import { PgSyncClaim } from "./sync-claim";
import { PgSyncMark } from "./sync-mark";
import { PgThreadIndex } from "./thread-index";

/** Who is signed in, stood in for: the auth slice is not under test */
const session = vi.hoisted(() => ({ id: "" }));
vi.mock("@/features/auth", () => ({
  PgSession: { get: () => session, expiredUser: undefined, isEnding: false },
}));

vi.mock("./editor-models", () => ({
  PgEditorModels: {
    valueOf: vi.fn(async () => undefined),
    drop: vi.fn(async () => {}),
    dropUnder: vi.fn(async () => {}),
    anyEditedUnder: vi.fn(async () => false),
  },
}));

const TUT = "tut:hello";
const NAME = "Hello";
const LIB = "src/lib.rs";

const store = () =>
  (PgFs as unknown as { __files: Map<string, string> }).__files;

const signIn = (id: string) => {
  session.id = id;
};

/** The explorer's list, name -> id, over the real store */
let list: Record<string, string>;

const stubExplorer = () => {
  vi.spyOn(PgExplorer, "allWorkspaceNames", "get").mockImplementation(() =>
    Object.keys(list)
  );
  vi.spyOn(PgExplorer, "currentWorkspaceName", "get").mockReturnValue(
    undefined
  );
  vi.spyOn(PgExplorer, "workspaceIdOf").mockImplementation((n) => list[n]);
  vi.spyOn(PgExplorer, "workspaceNameOf").mockImplementation((id) =>
    Object.keys(list).find((n) => list[n] === id)
  );
  const clear = (name: string) => {
    for (const path of Array.from(store().keys())) {
      if (path.startsWith(`/${name}/`)) store().delete(path);
    }
  };
  const write = (name: string, files: Record<string, string>) => {
    clear(name);
    for (const [path, text] of Object.entries(files)) {
      store().set(`/${name}/${path}`, text);
    }
  };
  vi.spyOn(PgExplorer, "importWorkspace").mockImplementation(
    async (name, { id, files }) => {
      write(name, files);
      list[name] = id;
    }
  );
  vi.spyOn(PgExplorer, "replaceWorkspaceFiles").mockImplementation(
    async (name, files) => write(name, files)
  );
  vi.spyOn(PgExplorer, "deleteWorkspace").mockImplementation(
    async (name = NAME) => {
      clear(name);
      delete list[name];
    }
  );
};

/** The registry as the store has it: what `list` says */
const register = () =>
  store().set(
    PgWorkspace.WORKSPACES_CONFIG_PATH,
    JSON.stringify({
      workspaces: Object.entries(list).map(([name, id]) => ({ id, name })),
    })
  );

const RECORD = `/.config/projects-aside/${encodeURIComponent(TUT)}.json`;

const here = () => store().get(`/${NAME}/${LIB}`);

/** A workspace under the tutorial's id, holding `text` */
const workspace = (text: string) => {
  list[NAME] = TUT;
  store().set(`/${NAME}/${LIB}`, text);
};

/** The signed-in account last agreed with the server on `text` */
const agreedOn = async (text: string) =>
  PgSyncMark.write(TUT, {
    files: await hashFiles({ files: { [LIB]: text } }),
    name: NAME,
    updatedAt: "t1",
    dirty: false,
  });

/** What the signed-in account holds, each project with `text` */
const account = (projects: ServerProject[], text: string) => {
  vi.spyOn(PgProjectSync, "list").mockResolvedValue(projects);
  vi.spyOn(PgProjectSync, "read").mockImplementation(async () =>
    projects.length
      ? {
          id: TUT,
          name: NAME,
          kind: "tutorial",
          updatedAt: "t1",
          snapshot: { files: { [LIB]: text } },
        }
      : "gone"
  );
};

const row: ServerProject = {
  id: TUT,
  name: NAME,
  kind: "tutorial",
  updatedAt: "t1",
};

let push: MockInstance<typeof PgProjectSync.push>;

beforeEach(async () => {
  PgProjectSync.reset();
  store().clear();
  clearFailures();
  list = {};
  stubExplorer();
  vi.spyOn(PgProjectSync, "isAvailable").mockResolvedValue(true);
  push = vi.spyOn(PgProjectSync, "push").mockResolvedValue("ok");
  account([], "");
});

afterEach(() => vi.restoreAllMocks());

/** `ada` synced "ada 1", typed "ada 2" that never uploaded, and `bob` came */
const leftByAda = async () => {
  signIn("ada");
  workspace("ada 1");
  await agreedOn("ada 1");
  store().set(`/${NAME}/${LIB}`, "ada 2");
  signIn("bob");
};

/** Record `owner` as the one whose files the workspace holds */
const occupyAfterRecord = async (owner: string) => {
  store().set(RECORD, JSON.stringify({ copies: {}, occupant: "nobody yet" }));
  await occupy(owner, TUT);
};

const startOver = () => PgProjectSync.resolve(TUT, "start-over");

/** Every text sent up while `run` ran */
const uploaded = () =>
  push.mock.calls.map(([, snapshot]) => snapshot.files[LIB]);

describe("a tutorial another account left here", () => {
  it("asks on the first pass, before any edit", async () => {
    await leftByAda();
    await reconcile();

    expect(PgProjectSync.conflictFor(TUT)).toEqual({
      projectId: TUT,
      kind: "other-account",
      hasOwnCopy: false,
    });
    expect(push).not.toHaveBeenCalled();
  });

  it("asks nothing about a project that is not a tutorial", async () => {
    await leftByAda();
    PgProjectSync.disown("p1", "not-uploaded");

    expect(PgProjectSync.conflictFor("p1")).toBeNull();
  });

  it("is set aside with its unsent work, and frees the id", async () => {
    await leftByAda();
    await reconcile();

    expect(await startOver()).toBe(true);

    expect(list).toEqual({});
    expect((await readAside(TUT)).copies.ada.files).toEqual({ [LIB]: "ada 2" });
    expect(PgProjectSync.conflictFor(TUT)).toBeNull();
  });

  it("keeps typing the editor has not saved", async () => {
    await leftByAda();
    vi.spyOn(PgExplorer, "editorBuffers", "get").mockReturnValue({
      read: () => "ada 3",
    } as never);
    await startOver();

    expect((await readAside(TUT)).copies.ada.files[LIB]).toBe("ada 3");
  });

  it("keeps what is typed while the copy is being set aside", async () => {
    await leftByAda();
    const lines = ["ada 3", "ada 4", "ada 5"];
    let typed = "ada 2";
    vi.spyOn(PgExplorer, "editorBuffers", "get").mockReturnValue({
      read: () => typed,
    } as never);
    // One more line lands during each save of the folder tree
    vi.spyOn(PgFs, "flush").mockImplementation(async () => {
      typed = lines.shift() ?? typed;
    });

    expect(await startOver()).toBe(true);
    const { copies } = await readAside(TUT);
    expect(Object.keys(copies)).toEqual(["ada"]);
    expect(copies.ada.files[LIB]).toBe("ada 5");
  });

  it("stays where it is, and the question too, when it cannot be stored", async () => {
    await leftByAda();
    await reconcile();
    vi.spyOn(PgFs, "writeFile").mockRejectedValue(new Error("Quota"));

    expect(await startOver()).toBe(false);

    expect(here()).toBe("ada 2");
    expect(PgProjectSync.conflictFor(TUT)).not.toBeNull();
  });

  it("is removed as sync's own delete, with this account's mark gone first", async () => {
    // A delete event with the mark still there deletes the account's copy
    signIn("bob");
    await agreedOn("bob 1");
    await leftByAda();
    signIn("ada");
    signIn("bob");
    vi.spyOn(PgSyncMark, "belongsToAnotherAccount").mockResolvedValue(true);
    let during: unknown;
    vi.mocked(PgExplorer.deleteWorkspace).mockImplementation(async () => {
      during = {
        disowned: !!PgProjectSync.isSigningOut,
        mark: await PgSyncMark.exists(TUT),
      };
    });

    await startOver();

    expect(during).toEqual({ disowned: true, mark: false });
  });

  it("stays when this account's mark cannot be removed", async () => {
    // Gone with the mark left behind, it reads as this account's project
    // deleted here, and the delete reaches the account
    signIn("bob");
    await agreedOn("bob 1");
    await leftByAda();
    await occupyAfterRecord("ada");
    vi.spyOn(PgSyncMark, "remove").mockResolvedValue(undefined);

    expect(await startOver()).toBe(false);

    expect(here()).toBe("ada 2");
    expect(PgExplorer.deleteWorkspace).not.toHaveBeenCalled();
  });

  it("leaves the id to the account whose own copy comes down", async () => {
    await leftByAda();
    await startOver();
    account([row], "bob 1");
    await reconcile();

    expect(here()).toBe("bob 1");
    expect((await readAside(TUT)).occupant).toBe("bob");
  });

  it("is nobody else's while it is being removed, should the page die there", async () => {
    signIn("bob");
    await agreedOn("bob 1");
    await leftByAda();
    // Given back to ada earlier, so bob's mark does not make it bob's
    await occupyAfterRecord("ada");
    vi.mocked(PgExplorer.deleteWorkspace).mockRejectedValueOnce(
      new Error("the page died")
    );

    expect(await startOver()).toBe(false);

    expect(here()).toBe("ada 2");
    expect(await PgSyncMark.belongsToAnotherAccount(TUT)).toBe(true);
  });

  it("is kept once, however often the removal fails", async () => {
    await leftByAda();
    vi.mocked(PgExplorer.deleteWorkspace).mockRejectedValueOnce(
      new Error("busy")
    );
    await startOver();
    await startOver();

    expect(Object.keys((await readAside(TUT)).copies)).toEqual(["ada"]);
    expect(list).toEqual({});
  });

  it("holds uploads for the whole answer", async () => {
    await leftByAda();
    const hold = vi.spyOn(PgProjectSync, "holdPushes");
    const release = vi.spyOn(PgProjectSync, "releasePushes");
    let duringRemoval = 0;
    vi.mocked(PgExplorer.deleteWorkspace).mockImplementation(async () => {
      duringRemoval = hold.mock.calls.length - release.mock.calls.length;
    });
    await startOver();

    expect(duringRemoval).toBe(1);
    expect(release).toHaveBeenCalledTimes(hold.mock.calls.length);
  });

  it("stays while the folder tree cannot be saved, however often it is tried", async () => {
    await leftByAda();
    vi.spyOn(PgFs, "flush").mockRejectedValue(new Error("Quota"));

    expect(await startOver()).toBe(false);
    expect(await startOver()).toBe(false);

    expect(here()).toBe("ada 2");
  });

  it("stays when it reads as empty", async () => {
    await leftByAda();
    store().delete(`/${NAME}/${LIB}`);

    expect(await startOver()).toBe(false);

    expect(list).toEqual({ [NAME]: TUT });
  });

  it("is left alone when the workspace is this account's by now", async () => {
    signIn("bob");
    workspace("bob 1");
    await agreedOn("bob 1");

    expect(await startOver()).toBe(true);

    expect(here()).toBe("bob 1");
    expect(await PgSyncMark.exists(TUT)).toBe(true);
  });

  it("stays when the account's own copy cannot be read", async () => {
    await leftByAda();
    account([row], "bob's own");
    await reconcile();
    // eslint-disable-next-line unicorn/no-null -- what `read` answers for a read that did not happen
    vi.mocked(PgProjectSync.read).mockResolvedValue(null);

    expect(await startOver()).toBe(false);

    expect(here()).toBe("ada 2");
  });

  it("takes the conversation about it along, unless the account has its own", async () => {
    const forget = vi.spyOn(PgThreadIndex, "forget").mockResolvedValue(true);
    await leftByAda();
    account([row], "bob's own");
    await startOver();
    expect(forget).not.toHaveBeenCalled();

    PgProjectSync.reset();
    account([], "");
    await leftByAda();
    await startOver();
    expect(forget).toHaveBeenCalledWith(TUT);
  });

  it("keeps offering the account's own copy after a refused push", async () => {
    await leftByAda();
    PgProjectSync.disown(TUT, "hiding-account-copy");
    PgProjectSync.disown(TUT, "not-uploaded");

    expect(PgProjectSync.conflictFor(TUT)).toMatchObject({ hasOwnCopy: true });
  });

  it("client-v2-account: The second account has its own copy", async () => {
    await leftByAda();
    account([row], "bob's own");
    await reconcile();
    expect(PgProjectSync.conflictFor(TUT)).toMatchObject({ hasOwnCopy: true });

    await startOver();
    await reconcile();

    expect(here()).toBe("bob's own");
    expect(uploaded()).toEqual([]);
  });
});

describe("giving the copy back", () => {
  /** `bob` started over, wrote "bob 1", and his session ended */
  const bobStartedOver = async () => {
    await leftByAda();
    await startOver();
    workspace("bob 1");
    await PgSyncClaim.claim(TUT);
  };

  /** Fail the last write of ada's return, where her copy leaves the record */
  const refuseTheEnd = () => {
    const original = PgFs.writeFile.bind(PgFs);
    return vi.spyOn(PgFs, "writeFile").mockImplementation(async (...args) => {
      const isEnd =
        args[0].startsWith(RECORD) &&
        String(args[1]).includes('"occupant":"ada"');
      if (isEnd) throw new Error("Quota");
      return original(...args);
    });
  };

  it("keeps the work done after a copy came down whose end was not recorded", async () => {
    await bobStartedOver();
    await agreedOn("bob 1");
    await releaseLocalProjects();
    signIn("ada");
    const spy = refuseTheEnd();
    await reconcile();
    expect(here()).toBe("ada 2");
    spy.mockRestore();
    store().set(`/${NAME}/${LIB}`, "ada 3");
    await reconcile();

    expect(here()).toBe("ada 3");
    expect((await readAside(TUT)).copies).toEqual({});
  });

  it("keeps the second account's files out of the first's copy when both returns fail", async () => {
    await bobStartedOver();
    signIn("ada");
    const spy = refuseTheEnd();
    await reconcile();
    spy.mockRestore();
    signIn("bob");
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockImplementationOnce(
      async (name) => {
        store().set(`/${name}/${LIB}`, "bob 1");
        throw new Error("Quota");
      }
    );
    await reconcile();
    await reconcile();

    expect(here()).toBe("bob 1");
    expect((await readAside(TUT)).copies.ada.files[LIB]).toBe("ada 2");
  });

  it("keeps the work done between a return that was not recorded and one that failed", async () => {
    await bobStartedOver();
    signIn("ada");
    const spy = refuseTheEnd();
    await reconcile();
    spy.mockRestore();
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockRejectedValueOnce(
      new Error("Quota")
    );
    await reconcile();
    store().set(`/${NAME}/${LIB}`, "ada 3");
    await reconcile();

    expect(here()).toBe("ada 3");
  });

  it("tells what keeps the workspace in memory before reading it, and again when it failed", async () => {
    await bobStartedOver();
    signIn("ada");
    vi.spyOn(PgExplorer, "currentWorkspaceName", "get").mockReturnValue(NAME);
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockRejectedValueOnce(
      new Error("Quota")
    );
    const settle = vi.fn();
    const { dispose } = onHandOver({
      // A save still under way when bob signed out
      leave: () => {
        store().set(`/${NAME}/${LIB}`, "bob 2");
      },
      settle,
    });
    await reconcile();
    dispose();

    expect((await readAside(TUT)).copies.bob.files[LIB]).toBe("bob 2");
    expect(settle).toHaveBeenCalledWith(NAME);
  });

  it("client-v2-account: The first account comes back", async () => {
    await bobStartedOver();
    signIn("ada");
    account([row], "ada 1");

    const result = await reconcile();

    expect(here()).toBe("ada 2");
    expect(result.replaced).toEqual([NAME]);
    expect(uploaded()).toEqual(["ada 2"]);
    expect((await readAside(TUT)).copies).toEqual({
      bob: { name: NAME, files: { [LIB]: "bob 1" } },
    });
  });

  it("goes back and forth without mixing the two", async () => {
    await bobStartedOver();
    signIn("ada");
    await reconcile();
    push.mockClear();

    signIn("bob");
    await reconcile();

    expect(here()).toBe("bob 1");
    expect(uploaded()).toEqual(["bob 1"]);
    expect((await readAside(TUT)).copies.ada.files[LIB]).toBe("ada 2");
  });

  it("brings the workspace back when the second account released its own", async () => {
    await bobStartedOver();
    await agreedOn("bob 1");
    expect(await releaseLocalProjects()).toEqual([NAME]);

    signIn("ada");
    account([row], "ada 1");
    const result = await reconcile();

    expect(result.imported).toEqual([NAME]);
    expect(here()).toBe("ada 2");
  });

  it("keeps work the first account never uploaded at all as that account's", async () => {
    // No mark, and the other account has one for the id by now
    signIn("ada");
    workspace("ada 1");
    await PgSyncClaim.claim(TUT);
    signIn("bob");
    vi.spyOn(PgSyncMark, "belongsToAnotherAccount").mockResolvedValueOnce(true);
    await startOver();
    // A delete made meanwhile drops every account's claim on a missing project
    await PgSyncClaim.forget(TUT);
    workspace("bob 1");
    await agreedOn("bob 1");

    signIn("ada");
    await reconcile();

    expect(here()).toBe("ada 1");
    expect(uploaded()).toEqual(["ada 1"]);
  });

  it("does not take the given-back copy for the second account's, mark or not", async () => {
    await bobStartedOver();
    await agreedOn("bob 1");
    await releaseLocalProjects();
    signIn("ada");
    await reconcile();
    push.mockClear();

    signIn("bob");
    // Moved on the server, so a pass that trusted bob's mark would act
    account(
      [{ id: TUT, name: NAME, kind: "tutorial", updatedAt: "t9" }],
      "bob 1"
    );
    await reconcile();

    expect(uploaded()).toEqual([]);
    expect(here()).toBe("ada 2");
    expect(PgProjectSync.conflictFor(TUT)).toMatchObject({ hasOwnCopy: true });
  });

  it("does not touch the workspace while the copy cannot be given back", async () => {
    await bobStartedOver();
    signIn("ada");
    // The row is gone, and the workspace matches this account's mark: read as
    // its own, it would be deleted here as finished elsewhere
    store().set(`/${NAME}/${LIB}`, "ada 1");
    account([], "");
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockRejectedValue(
      new Error("Quota")
    );

    await reconcile();

    expect(here()).toBe("ada 1");
    expect(uploaded()).toEqual([]);
    const { copies } = await readAside(TUT);
    expect(copies.ada.files[LIB]).toBe("ada 2");
    expect(copies.bob.files[LIB]).toBe("ada 1");
  });

  it("keeps what was written between a failed try and the next", async () => {
    await bobStartedOver();
    signIn("ada");
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockRejectedValueOnce(
      new Error("Quota")
    );
    await reconcile();
    store().set(`/${NAME}/${LIB}`, "written since");
    await reconcile();

    expect(here()).toBe("ada 2");
    const { copies } = await readAside(TUT);
    expect(copies.bob.files[LIB]).toBe("bob 1");
    const nobodys = Object.keys(copies).find((o) => o.startsWith("~unknown:"));
    expect(nobodys && copies[nobodys].files[LIB]).toBe("written since");
  });

  it("never files the first account's work under the second's, when the import is cut short", async () => {
    await bobStartedOver();
    await agreedOn("bob 1");
    await releaseLocalProjects();
    signIn("ada");
    vi.mocked(PgExplorer.importWorkspace).mockImplementationOnce(
      async (name, { id, files }) => {
        list[name] = id;
        store().set(`/${name}/${LIB}`, files[LIB]);
        throw new Error("the page died");
      }
    );
    await reconcile();
    await reconcile();

    expect(here()).toBe("ada 2");
    expect((await readAside(TUT)).copies).toEqual({});
  });

  it("does not bring the account's copy down over one it could not give back", async () => {
    await bobStartedOver();
    await agreedOn("bob 1");
    await releaseLocalProjects();
    signIn("ada");
    account([row], "ada 1");
    vi.mocked(PgExplorer.importWorkspace).mockRejectedValueOnce(
      new Error("Quota")
    );
    const result = await reconcile();

    expect(result.imported).toEqual([]);
    expect(list).toEqual({});
  });

  it("stands down beside a link, with nothing given back or brought down", async () => {
    await bobStartedOver();
    signIn("ada");
    account([row], "ada 1");
    // Open while the pass looks at the copies, closed once the list is in
    let isOpen = true;
    vi.spyOn(PgExplorer, "isTemporary", "get").mockImplementation(() => isOpen);
    vi.mocked(PgProjectSync.list).mockImplementation(async () => {
      isOpen = false;
      return [row];
    });
    const result = await reconcile();

    expect(result.stoodDown).toBe(true);
    expect(here()).toBe("bob 1");
  });

  it("does not fold the second account's unsaved typing into it", async () => {
    await bobStartedOver();
    signIn("ada");
    const write = vi.fn();
    vi.spyOn(PgExplorer, "editorBuffers", "get").mockReturnValue({
      read: () => "bob typing",
      write,
    } as never);
    await reconcile();

    expect(here()).toBe("ada 2");
    expect((await readAside(TUT)).copies.bob.files[LIB]).toBe("bob typing");
    for (const [, text] of write.mock.calls) expect(text).toBe("ada 2");
  });

  describe("with the second account typing meanwhile", () => {
    const ADA = "use a;\n\nada\n";
    const BOB = "use a;\n\nbob\n";
    let buffer: string;
    const typeOnTop = (line: string) => {
      buffer = `${line}\n${buffer}`;
    };

    /** Far enough apart that a merge by line would take the typing */
    const signInAda = async () => {
      await bobStartedOver();
      const record = await readAside(TUT);
      record.copies.ada.files[LIB] = ADA;
      store().set(RECORD, JSON.stringify(record));
      workspace(BOB);
      buffer = BOB;
      vi.spyOn(PgExplorer, "editorBuffers", "get").mockReturnValue({
        read: (path) => (path === `/${NAME}/${LIB}` ? buffer : undefined),
        write: (_path, text) => {
          buffer = text;
        },
        discard: () => undefined,
      });
      signIn("ada");
    };

    it("keeps what is typed into the second account's copy with that copy", async () => {
      await signInAda();
      vi.spyOn(PgFs, "flush").mockImplementationOnce(async () =>
        typeOnTop("// bob late")
      );
      await reconcile();

      expect(here()).toBe(ADA);
      expect(buffer).toBe(ADA);
      expect((await readAside(TUT)).copies.bob.files[LIB]).toBe(
        `// bob late\n${BOB}`
      );
    });

    it("shows the copy coming back before the store has it, so typing goes there", async () => {
      await signInAda();
      const replace = vi
        .mocked(PgExplorer.replaceWorkspaceFiles)
        .getMockImplementation();
      vi.mocked(PgExplorer.replaceWorkspaceFiles).mockImplementationOnce(
        async (name, files) => {
          expect(buffer).toBe(ADA);
          // On the line the two copies differ in
          buffer = buffer.replace("ada", "ada!");
          await replace?.(name, files);
        }
      );
      await reconcile();

      expect(here()).toBe(ADA.replace("ada", "ada!"));
      expect((await readAside(TUT)).copies.bob.files[LIB]).toBe(BOB);
    });

    it("keeps what the first account typed during a return that failed, and shows the old files again", async () => {
      await signInAda();
      vi.mocked(PgExplorer.replaceWorkspaceFiles).mockImplementationOnce(
        async () => {
          typeOnTop("// ada early");
          throw new Error("Quota");
        }
      );
      await reconcile();
      expect(buffer).toBe(BOB);
      await reconcile();

      expect(here()).toBe(`// ada early\n${ADA}`);
      expect((await readAside(TUT)).copies).toEqual({
        bob: { name: NAME, files: { [LIB]: BOB } },
      });
    });

    it("keeps what the first account types after a return whose end was not recorded", async () => {
      await signInAda();
      const spy = refuseTheEnd();
      await reconcile();
      expect(here()).toBe(ADA);
      spy.mockRestore();
      typeOnTop("// ada since");
      store().set(`/${NAME}/src/new.rs`, "ada's new file");
      await reconcile();

      expect(here()).toBe(`// ada since\n${ADA}`);
      expect(store().get(`/${NAME}/src/new.rs`)).toBe("ada's new file");
      const { copies } = await readAside(TUT);
      expect(copies).toEqual({ bob: { name: NAME, files: { [LIB]: BOB } } });
    });

    it("files typing under nobody, and says so, when the workspace is half replaced", async () => {
      await signInAda();
      // The page died with ada's file back and the record not finished
      const { copies: waiting } = await readAside(TUT);
      const bobs = { name: NAME, files: { [LIB]: BOB } };
      store().set(
        RECORD,
        JSON.stringify({
          copies: { ada: waiting.ada, bob: bobs },
          occupant: "bob",
          rewriting: "ada",
        })
      );
      workspace(ADA);
      buffer = ADA;
      vi.spyOn(PgFs, "flush").mockImplementationOnce(async () =>
        typeOnTop("// late")
      );
      await reconcile();

      const { copies } = await readAside(TUT);
      expect(here()).toBe(ADA);
      expect(copies.bob.files[LIB]).toBe(BOB);
      expect(Object.values(copies).map(({ files }) => files[LIB])).toContain(
        `// late\n${ADA}`
      );
      expect(getFailures().map(({ what }) => what)).toContainEqual(
        expect.stringContaining("kept for nobody")
      );
    });
  });

  it("leaves the workspace when it reads as empty", async () => {
    await bobStartedOver();
    signIn("ada");
    store().delete(`/${NAME}/${LIB}`);
    await reconcile();

    expect(PgExplorer.replaceWorkspaceFiles).not.toHaveBeenCalled();
    expect((await readAside(TUT)).copies.ada.files[LIB]).toBe("ada 2");
  });

  it("takes a stand-in name without renaming the account's project", async () => {
    await bobStartedOver();
    await agreedOn("bob 1");
    await releaseLocalProjects();
    list[NAME] = "another";
    signIn("ada");
    const { imported } = await reconcile();

    expect(imported).not.toEqual([NAME]);
    expect(await PgSyncMark.read(TUT)).toMatchObject({
      name: NAME,
      localName: imported[0],
    });
  });

  it("takes the question down once the copy is back", async () => {
    await bobStartedOver();
    signIn("ada");
    account([row], "ada 1");
    PgProjectSync.disown(TUT, "not-uploaded");
    await reconcile();

    expect(PgProjectSync.conflictFor(TUT)).toBeNull();
  });

  it("forgets whose a workspace was once the store says it is gone", async () => {
    await bobStartedOver();
    signIn("ada");
    await reconcile();
    // Bob deleted it, and the tab closed before that was said
    signIn("bob");
    await agreedOn("bob 1");
    store().delete(`/${NAME}/${LIB}`);
    list = {};
    register();
    // Bob has a copy waiting: his mark stays for it
    await settleGoneWorkspace(TUT);
    expect(await PgSyncMark.exists(TUT)).toBe(true);
    expect((await readAside(TUT)).occupant).toBeUndefined();
  });

  it("drops a mark about a copy that was not in the deleted workspace", async () => {
    signIn("bob");
    await agreedOn("bob 1");
    await occupyAfterRecord("ada");
    register();
    // The row does not come down, which is what would replace the mark
    account([], "");
    await reconcile();

    expect(await PgSyncMark.exists(TUT)).toBe(false);
    expect((await readAside(TUT)).occupant).toBeUndefined();
  });

  it("finishes on the next pass, without setting a half-written workspace aside", async () => {
    await bobStartedOver();
    signIn("ada");
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockImplementationOnce(
      async (name) => {
        store().set(`/${name}/${LIB}`, "ada 2");
        throw new Error("the page died");
      }
    );
    await reconcile();
    await reconcile();

    expect(here()).toBe("ada 2");
    expect((await readAside(TUT)).copies).toEqual({
      bob: { name: NAME, files: { [LIB]: "bob 1" } },
    });
  });
});

describe("whose copy it is", () => {
  it("is nobody's when two accounts synced it and neither mark matches", async () => {
    signIn("cy");
    await agreedOn("cy 1");
    await leftByAda();
    await startOver();

    const { copies } = await readAside(TUT);
    expect(Object.keys(copies)).toEqual([expect.stringMatching(/^~unknown:/)]);
    expect(Object.values(copies)[0].files[LIB]).toBe("ada 2");
  });

  it("is the one account's whose agreement matches", async () => {
    signIn("cy");
    await agreedOn("cy 1");
    await leftByAda();
    store().set(`/${NAME}/${LIB}`, "ada 1");
    await startOver();

    expect(Object.keys((await readAside(TUT)).copies)).toEqual(["ada"]);
  });

  it("is nobody's when two marks match", async () => {
    signIn("cy");
    await agreedOn("ada 1");
    await leftByAda();
    store().set(`/${NAME}/${LIB}`, "ada 1");
    await startOver();

    expect(Object.keys((await readAside(TUT)).copies)).toEqual([
      expect.stringMatching(/^~unknown:/),
    ]);
  });

  it("is the one the record names, whatever the marks say", async () => {
    signIn("cy");
    await agreedOn("cy 1");
    await leftByAda();
    await occupyAfterRecord("ada");
    await startOver();

    expect(Object.keys((await readAside(TUT)).copies)).toEqual(["ada"]);
  });

  it("does not write over a copy already kept for that account", async () => {
    await leftByAda();
    await startOver();
    workspace("ada again");
    await occupy("ada", TUT);
    await startOver();

    const { copies } = await readAside(TUT);
    expect(copies.ada.files[LIB]).toBe("ada 2");
    expect(Object.values(copies).map((c) => c.files[LIB])).toContain(
      "ada again"
    );
  });

  it("keeps the second account's new workspace from every other mark", async () => {
    // Nobody could be named, so ada's mark alone would make it ada's
    signIn("cy");
    await agreedOn("cy 1");
    await leftByAda();
    await startOver();
    workspace("bob 1");
    await PgSyncClaim.claim(TUT);
    await occupy("bob", TUT);

    signIn("ada");
    await reconcile();

    expect(uploaded()).toEqual([]);
    expect(here()).toBe("bob 1");
  });

  it("is nobody's once the record cannot be parsed, and can be started over", async () => {
    await leftByAda();
    store().set(RECORD, "{half");

    expect(await isForeignTo("ada", TUT)).toBe(true);
    expect(await isForeignTo("bob", TUT)).toBe(true);
    expect(getFailures()).toHaveLength(1);

    expect(await startOver()).toBe(true);
    expect(
      Object.values((await readAside(TUT)).copies).map((c) => c.files[LIB])
    ).toEqual(["ada 2"]);
    // Moved, not deleted
    expect(Array.from(store().values())).toContain("{half");
  });

  it("reads the ghost of a removed record as none", async () => {
    vi.spyOn(PgFs, "readToString").mockResolvedValueOnce(undefined as never);

    expect(await readAside(TUT)).toEqual({ copies: {} });
  });

  it("counts a record that cannot be read as another account's, and says so once", async () => {
    vi.spyOn(PgFs, "readToString").mockRejectedValue(new Error("busy"));

    expect(await isForeignTo("ada", TUT)).toBe(true);
    expect(await isForeignTo("ada", TUT)).toBe(true);
    expect(getFailures()).toHaveLength(1);
  });

  it("is forgotten with the workspace, and keeps the copies", async () => {
    await leftByAda();
    await startOver();
    signIn("ada");
    await reconcile();
    expect(await isForeignTo("bob", TUT)).toBe(true);

    await vacate(TUT);

    expect(await isForeignTo("bob", TUT)).toBe(false);
  });
});
