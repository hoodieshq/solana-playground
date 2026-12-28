import type { MockInstance } from "vitest";

import { PgExplorer } from "../../../utils/explorer/explorer";
import { PgFs } from "../../../utils/explorer/fs";
import { isForeignTo, readAside, vacate } from "./aside-records";
import { clearFailures } from "./diagnostics";
import { reconcile, releaseLocalProjects } from "./project-restore";
import type { ServerProject } from "./project-sync";
import { PgProjectSync } from "./project-sync";
import { hashFiles } from "./snapshot";
import { PgSyncClaim } from "./sync-claim";
import { PgSyncMark } from "./sync-mark";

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
    account([row], "bob 1");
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

  it("finishes on the next pass, without setting a half-written workspace aside", async () => {
    await bobStartedOver();
    signIn("ada");
    vi.mocked(PgExplorer.replaceWorkspaceFiles).mockImplementationOnce(
      async (name) => {
        store().set(`/${name}/${LIB}`, "half");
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

  it("counts a record that cannot be read as another account's", async () => {
    store().set(
      `/.config/projects-aside/${encodeURIComponent(TUT)}.json`,
      "{half"
    );

    expect(await isForeignTo("ada", TUT)).toBe(true);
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
