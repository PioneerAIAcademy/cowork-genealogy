import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * scripts/check-node-floor.mjs runs before the reinstall paths
 * (scripts\windows\reinstall.bat, `make reinstall`) delete every node_modules,
 * and before eval\Setup.bat installs anything. The engine's npm (engine-strict)
 * refuses the same Node and npm versions, but only once the launcher is under
 * way: a reinstall has deleted everything by then.
 *
 * Three things are pinned here: the script's verdicts, its ranges against the
 * engine lockfile (so a dependency bump that raises the floor fails this test
 * until the script moves too), and each launcher running it, and stopping on
 * its refusal, before it deletes or installs. The script is a repo-root file
 * with no test runner of its own, and the engine is the tree it guards.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const SCRIPT = join(repoRoot, "scripts", "check-node-floor.mjs");

function run(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
}

const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");

type LockPackage = { optional?: boolean; engines?: { node?: string } | string[] };

/** `engines.node` of every engine-lockfile package that is installed whatever the platform. */
function lockNodeRanges(): Set<string> {
  const lock = JSON.parse(read("packages/engine/mcp-server/package-lock.json")) as {
    packages: Record<string, LockPackage>;
  };
  const ranges = new Set<string>();
  for (const pkg of Object.values(lock.packages)) {
    const node = !pkg.optional && pkg.engines && !Array.isArray(pkg.engines) ? pkg.engines.node : undefined;
    if (node) ranges.add(node.trim());
  }
  return ranges;
}

/** Every major a range names: `^20.19.0 || >=22.12.0` names 20 and 22. */
const majors = (range: string) => [...range.matchAll(/(?:^|[\s|^~<>=])v?(\d+)(?=[.\sx|]|$)/g)].map((m) => Number(m[1]));

/** Whether a range has an open-ended alternative below Node 20 (`>=18`, `>= 0.6`), so it admits every Node from 20 up. */
const admitsEveryModernNode = (range: string) =>
  range.split("||").some((alt) => {
    const m = /^>=\s*v?(\d+)(?:\.[\dx]+)*$/.exec(alt.trim());
    return m !== null && Number(m[1]) < 20;
  });

const scriptRanges = () => JSON.parse(run(["--ranges"]).stdout) as { node: string[]; npm: string };

describe("check-node-floor verdicts", () => {
  it.each([
    ["20.19.0", "11.12.1", 1],
    ["21.7.3", "11.12.1", 1],
    ["22.11.9", "11.12.1", 1],
    ["22.12.0", "10.9.7", 1],
    ["22.12.0", "11.12.1", 0],
    ["22.22.2", "11.12.1", 0],
    ["23.11.0", "11.12.1", 1],
    ["24.0.0", "11.12.1", 0],
    ["v24.15.0", "11.12.1", 0],
    ["25.9.0", "11.12.1", 0],
    ["26.0.0", "11.12.1", 0],
    ["26.13.0", "11.20.0", 0],
    ["26.13.0", "12.2.2", 1],
    ["26.13.0", "11.11.0", 1],
    ["27.1.0", "11.12.1", 0],
  ])("node %s with npm %s exits %i", (node, npm, want) => {
    expect(run(["--node", node, "--npm", npm]).status).toBe(want);
  });

  it.each(["abc", "24.15", "", "24.15.0-rc.1", "24.15.0.1"])("refuses to read node %j (exit 2, never 0)", (node) => {
    expect(run(["--node", node, "--npm", "11.12.1"]).status).toBe(2);
  });

  it.each(["eleven", "11", ""])("refuses to read npm %j (exit 2, never 0)", (npm) => {
    expect(run(["--node", "26.13.0", "--npm", npm]).status).toBe(2);
  });

  it.each([
    ["22.11.9", "11.12.1", /22\.12.*24.*23 is refused/s],
    ["23.11.0", "11.12.1", /22\.12.*24.*23 is refused/s],
    ["22.12.0", "10.9.7", /npm install -g npm@11\.12\.1/],
    ["26.13.0", "12.2.2", /not 12/],
  ])("names the fix when node %s / npm %s is refused", (node, npm, fix) => {
    expect(run(["--node", node, "--npm", npm]).stderr).toMatch(fix);
  });

  it("refuses when npm cannot be run, rather than passing unchecked", () => {
    const r = run(["--node", "26.13.0"], { ...process.env, PATH: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("npm --version");
  });

  it.each([["--nod", "26.13.0"], ["--node"], ["--ranges", "--ranges"]])("refuses the arguments %j", (...args) => {
    expect(run(args).status).toBe(2);
  });
});

describe("check-node-floor agrees with the engine lockfile", () => {
  it("enforces every non-optional engines.node range that names Node 20 or later", () => {
    const lock = [...lockNodeRanges()];
    expect(lock.length).toBeGreaterThan(20);
    const floor = lock.filter((range) => majors(range).some((major) => major >= 20)).sort();
    expect(floor.length).toBeGreaterThan(0);
    expect([...scriptRanges().node].sort()).toEqual(floor);
  });

  it("leaves out only ranges that admit every Node from 20 up", () => {
    const below = [...lockNodeRanges()].filter((range) => !majors(range).some((major) => major >= 20));
    expect(below.filter((range) => !admitsEveryModernNode(range))).toEqual([]);
  });

  it("enforces the engine's npm range", () => {
    expect(scriptRanges().npm).toBe(JSON.parse(read("packages/engine/mcp-server/package.json")).engines.npm);
  });
});

describe("every reinstall path and eval\\Setup.bat check first", () => {
  /**
   * Offset of a line matching `call` whose very next line is an exit-code check
   * (`if errorlevel 1`, or `if %errorlevel% neq 0`, which also catches a negative
   * code) and stops the script: `exit /b` on that line, or inside the block it
   * opens. -1 when there is no such pair.
   */
  function guardedCheck(text: string, call: RegExp): number {
    // Each line keeps its own ending, so offsets stay exact on the CRLF .bat files.
    const raw = text.split(/(?<=\n)/);
    const lines = raw.map((line) => line.replace(/\r?\n$/, ""));
    const EXIT = "exit /b (?:[1-9]|%errorlevel%)";
    const GUARD = "if (?:errorlevel 1|%errorlevel% neq 0)";
    let offset = 0;
    for (let i = 0; i < lines.length - 1; i++) {
      const guard = lines[i + 1];
      if (call.test(lines[i]) && new RegExp(`^${GUARD} `, "i").test(guard)) {
        // cmd matches these words in any case: EXIT /B %ERRORLEVEL% stops too.
        let stops = new RegExp(`^${GUARD} ${EXIT}`, "i").test(guard);
        if (!stops && guard.trimEnd().endsWith("(")) {
          for (let j = i + 2; j < lines.length && !/^\s*\)\s*$/.test(lines[j]); j++) {
            if (new RegExp(`^\\s*${EXIT}`, "i").test(lines[j])) stops = true;
          }
        }
        if (stops) return offset;
      }
      offset += raw[i].length;
    }
    return -1;
  }
  const CHECK = /^call node "?[^"]*check-node-floor\.mjs"?$/i;

  it("scripts\\windows\\reinstall.bat checks before it calls clean-deps.bat", () => {
    const text = read("scripts/windows/reinstall.bat");
    const check = guardedCheck(text, CHECK);
    const cleanDeps = text.search(/^call "%~dp0clean-deps\.bat"/m);
    expect(check).toBeGreaterThan(-1);
    expect(cleanDeps).toBeGreaterThan(-1);
    expect(check).toBeLessThan(cleanDeps);
  });

  it("make reinstall checks before clean-deps, which is not a prerequisite", () => {
    const makefile = read("Makefile");
    const recipe = /^reinstall:([^#\n]*)(?:##[^\n]*)?\n((?:\t[^\n]*\n)+)/m.exec(makefile);
    expect(recipe).not.toBeNull();
    // A prerequisite runs before the recipe, so clean-deps there would delete first.
    // make merges the prerequisites of every rule line naming `reinstall` among its
    // targets (`reinstall : x`, `other reinstall: x`); `reinstall: FOO := bar` sets a
    // target-specific variable and adds none.
    const prerequisites: string[] = [];
    for (const line of makefile.split("\n")) {
      const rule = /^([^\t#=:][^#=:]*?)\s*::?(?!=)([^#\n]*)/.exec(line);
      if (!rule || !rule[1].trim().split(/\s+/).includes("reinstall")) continue;
      if (!rule[2].includes("=")) prerequisites.push(rule[2].trim());
    }
    expect(prerequisites.filter(Boolean)).toEqual([]);
    // `@` only silences the echo; `-` would let make ignore a refusal and delete anyway.
    const steps = recipe![2].split("\n").map((line) => line.trim().replace(/^@/, ""));
    expect(steps.slice(0, 3)).toEqual(["node scripts/check-node-floor.mjs", "$(MAKE) clean-deps", "$(MAKE) install"]);
  });

  it("eval\\Setup.bat finds node, then checks, before its first install step", () => {
    const text = read("eval/Setup.bat");
    const where = guardedCheck(text, /^where node >nul 2>nul$/i);
    const check = guardedCheck(text, CHECK);
    const firstInstall = text.search(/^call npm install/m);
    expect(where).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(where);
    expect(check).toBeLessThan(text.indexOf("Set-ExecutionPolicy"));
    expect(firstInstall).toBeGreaterThan(-1);
    expect(check).toBeLessThan(firstInstall);
  });
});
