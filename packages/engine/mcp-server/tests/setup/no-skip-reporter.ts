import type { Reporter, TestModule } from "vitest/node";

// The Postgres run's guard (`vitest-pg`, `make proto-store-test`): a skipped or
// todo test fails the run, naming each one. Both Postgres files fall back to
// `describe.skip` without PROTO_PG_DSN, and a skipped case reads as coverage in
// the pass count. A reporter, because only a reporter's exit code fails the run
// (a global teardown's throw is printed and ignored).

export default class NoSkipReporter implements Reporter {
  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const skipped: string[] = [];
    for (const mod of testModules) {
      for (const test of mod.children.allTests()) {
        const state = test.result().state;
        if (state === "skipped" || state === "pending") skipped.push(`${mod.moduleId} > ${test.fullName}`);
      }
    }
    if (skipped.length > 0) {
      process.stderr.write(`${skipped.length} test(s) skipped; nothing may skip here (is PROTO_PG_DSN set?):\n`);
      for (const s of skipped) process.stderr.write(`  ${s}\n`);
      process.exitCode = 1;
    }
  }
}
