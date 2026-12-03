import { expect, test } from "bun:test";
import { mergePullRequest, parseArgs, type Ports, type PullRequest } from "./merge-pr";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

function ports(pr: Partial<PullRequest>, options: { checkoutHead?: string; dirty?: boolean; gate?: number } = {}) {
  const calls: string[] = [];
  const view: PullRequest = { number: 7, state: "OPEN", isDraft: false, baseRefName: "main", headRefOid: HEAD, ...pr };
  const value: Ports = {
    gh(args) {
      calls.push(`gh ${args.join(" ")}`);
      return args[1] === "view" ? JSON.stringify(view) : "";
    },
    git(_cwd, args) {
      if (args[0] === "rev-parse") return { ok: true, out: options.checkoutHead ?? OTHER };
      if (args[0] === "status") return { ok: true, out: options.dirty ? "?? scratch.txt" : "" };
      return { ok: true, out: "" };
    },
    gate(cwd, head) { calls.push(`gate ${cwd} ${head}`); return options.gate ?? 0; },
    checkout(_root, head, number) { calls.push(`checkout ${head} ${number}`); return "/merge-7"; },
    release(_root, dir) { calls.push(`release ${dir}`); },
    say: () => {},
  };
  return { value, calls };
}

test("the gate runs on the forge's head and the merge names that head", () => {
  const { value, calls } = ports({});
  expect(mergePullRequest("/repo", parseArgs(["7"]), value)).toBe(0);
  expect(calls).toEqual([
    "gh pr view 7 --json number,state,isDraft,baseRefName,headRefOid,url",
    `checkout ${HEAD} 7`,
    `gate /merge-7 ${HEAD}`,
    "release /merge-7",
    `gh pr merge 7 --squash --match-head-commit ${HEAD}`,
  ]);
});

test("a clean checkout already at the head is checked in place", () => {
  const { value, calls } = ports({}, { checkoutHead: HEAD });
  expect(mergePullRequest("/repo", parseArgs(["#7", "--repo", "owner/name"]), value)).toBe(0);
  expect(calls.filter(call => call.startsWith("checkout") || call.startsWith("release"))).toEqual([]);
  expect(calls).toContain(`gate /repo ${HEAD}`);
  expect(calls.at(-1)).toBe(`gh pr merge 7 --repo owner/name --squash --match-head-commit ${HEAD}`);
});

test("a dirty checkout at the head is not mistaken for the head", () => {
  const { value, calls } = ports({}, { checkoutHead: HEAD, dirty: true });
  mergePullRequest("/repo", parseArgs(["7"]), value);
  expect(calls).toContain(`gate /merge-7 ${HEAD}`);
});

test("a refused or verdictless gate merges nothing and keeps its exit code", () => {
  for (const code of [1, 75]) {
    const { value, calls } = ports({}, { gate: code });
    expect(mergePullRequest("/repo", parseArgs(["7"]), value)).toBe(code);
    expect(calls.some(call => call.startsWith("gh pr merge"))).toBeFalse();
    expect(calls).toContain("release /merge-7");
  }
});

test("a dry run checks and does not merge", () => {
  const { value, calls } = ports({});
  expect(mergePullRequest("/repo", parseArgs(["7", "--dry-run"]), value)).toBe(0);
  expect(calls).toContain(`gate /merge-7 ${HEAD}`);
  expect(calls.some(call => call.startsWith("gh pr merge"))).toBeFalse();
});

test("closed, draft and non-main pull requests are refused before any check", () => {
  for (const pr of [{ state: "MERGED" }, { state: "CLOSED" }, { isDraft: true }, { baseRefName: "develop" }, { headRefOid: "" }]) {
    const { value, calls } = ports(pr);
    expect(mergePullRequest("/repo", parseArgs(["7"]), value)).toBe(1);
    expect(calls).toEqual(["gh pr view 7 --json number,state,isDraft,baseRefName,headRefOid,url"]);
  }
});

test("arguments are validated", () => {
  expect(parseArgs(["12", "--method", "rebase"]).method).toBe("rebase");
  expect(() => parseArgs([])).toThrow("usage");
  expect(() => parseArgs(["1", "--method", "fast"])).toThrow("--method");
  expect(() => parseArgs(["1", "--repo", "not a repo"])).toThrow("--repo");
  expect(() => parseArgs(["1", "2"])).toThrow("unknown argument 2");
});
