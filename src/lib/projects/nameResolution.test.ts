import { expect, test } from "bun:test";
import { indexedProjectResolver, namedProjectDirectory, ProjectNameRefusal, resolveNamedProject } from "./nameResolution";

const FIRST = "repo-12345678" + "a".repeat(24);
const SECOND = "repo-12345678" + "b".repeat(24);

test("bulk project resolution retains exact, normalized, prefix and ambiguous name behavior", () => {
  const directory = namedProjectDirectory({ includeActiveSeats: false, lastCompletedCatalog: () => ({
    files: [
      { project: FIRST, projectName: "First project" },
      { project: SECOND, projectName: "Second project" },
      { project: FIRST, projectName: "Shared name" },
      { project: SECOND, projectName: "Shared name" },
    ],
    projectCatalog: [],
  }) });
  const resolve = indexedProjectResolver(directory);
  const outcome = (run: () => string) => {
    try { return { project: run() }; }
    catch (error) {
      if (!(error instanceof ProjectNameRefusal)) throw error;
      return { code: error.details.code, candidates: error.details.candidates };
    }
  };
  for (const name of [FIRST, SECOND, "First project", " First-project ", "SECOND_PROJECT", "Shared name",
    "unknown name", ...Array.from({ length: 25 }, (_, i) => FIRST.slice(0, 12 + i))]) {
    expect(outcome(() => resolve(name)), name).toEqual(outcome(() => resolveNamedProject(name, directory)));
  }
  expect(resolve("First project")).toBe(FIRST);
  expect(outcome(() => resolve("repo-12345678"))).toMatchObject({ code: "ambiguous_project", candidates: [FIRST, SECOND] });
});

test("an agent's name never resolves as a project name, and cannot make a project's name ambiguous", () => {
  /* docs/adr/0003: an agent key rides in the project position, but an agent is
     not a project. Named like one, it must not steal or split that name. */
  const AGENT = `agent-${"c".repeat(32)}`;
  const directory = namedProjectDirectory({ includeActiveSeats: false, lastCompletedCatalog: () => ({
    files: [
      { project: FIRST, projectName: "First project" },
      { project: AGENT, projectName: "First project" },
      { project: AGENT, projectName: "Game Designer" },
    ],
    projectCatalog: [{ project: AGENT, projectName: "Game Designer", projectRoot: "/state/agents/home" }],
  }) });
  const resolve = indexedProjectResolver(directory);
  expect(resolve("First project")).toBe(FIRST);
  expect(resolveNamedProject("First project", directory)).toBe(FIRST);
  expect(() => resolveNamedProject("Game Designer", directory)).toThrow(ProjectNameRefusal);
  expect([...directory.labels.keys()]).not.toContain(AGENT);
  /* The exact key still names itself where a caller passes it. */
  expect(resolveNamedProject(AGENT, directory)).toBe(AGENT);
  /* Seat admission reads scanner-minted identities only: the agent is not one. */
  const seats = namedProjectDirectory({ canonicalOnly: true, includeActiveSeats: false, lastCompletedCatalog: () => ({
    files: [{ project: AGENT, projectName: "Game Designer" }], projectCatalog: [],
  }) });
  expect(() => resolveNamedProject(AGENT, seats)).toThrow(ProjectNameRefusal);
});
