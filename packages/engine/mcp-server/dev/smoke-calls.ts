/**
 * smoke-calls — the ONE per-tool call plan behind both transport smokes
 * (`dev/smoke-http.ts` runs every advertised tool minus the four named auth
 * exclusions over Streamable HTTP; `dev/smoke-stdio.ts` runs the `offline`
 * subset over stdio). Minimal valid args, fixture order, and the expected
 * outcome per mode, per PLAN.md decision 5.
 *
 * Modes: `no-bearer` (default) — every FamilySearch-token tool must answer
 * `isError` carrying HOSTED_REAUTH_INSTRUCTION, which is what proves the
 * per-request principal reached it; `bearer` — those tools must succeed.
 *
 * `assertCoverage` is the completeness guard: every advertised tool is either a
 * step in this plan or a named exclusion, every named exclusion is advertised, and
 * a connector-only tool is advertised to the connector and to nobody else.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { PROJECT_EXEMPT_TOOLS } from "../src/utils/project-gate.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  HOSTED_REAUTH_INSTRUCTION,
  OPENROUTER_API_KEY_MISSING_MESSAGE,
} from "../src/auth/config.js";
import { HOUSE_RESEARCHER_PROFILE } from "../src/tools/project-create.js";

export type SmokeMode = "no-bearer" | "bearer";

/** The three auth tools the transport smoke never calls, each with its reason. */
export const EXCLUDED_TOOLS: Readonly<Record<string, string>> = {
  login: "every HTTP request is a bearer principal, so isHostedMode is true: answers HOSTED_LOGIN_UNAVAILABLE without touching tokens.json",
  logout: "a bearer principal has no token file: answers HOSTED_SESSION_MANAGED_MESSAGE without touching tokens.json",
  auth_status: "answers {loggedIn: token.length > 0} from the bearer alone, but is excluded with the other auth tools",
};

export interface CallResult {
  isError: boolean;
  /** Parsed JSON of the text content, or `{ raw }` when it is not JSON. */
  body: any;
  text: string;
  /** The result's `_meta`: where `show_project` carries the documents. */
  meta?: Record<string, any>;
  /** The result's `structuredContent`: where `read_project_view` carries them. */
  structured?: Record<string, any>;
}

export type CallFn = (tool: string, args: Record<string, unknown>) => Promise<CallResult>;

export interface SmokeCtx {
  mode: SmokeMode;
  /** The project directory as the SERVER sees it. */
  projectPath: string;
  /** Same directory on THIS host when the smoke can write fixtures into it; null for a server-side anchor. */
  hostProjectDir: string | null;
  /** A path under projectPath that holds no project. */
  missingProjectPath: string;
  /** Running through the connector door, whose unwritten `/proj_` path is an empty project. */
  connector?: boolean;
  /** Whether the server holds an OpenRouter key; null when this host cannot tell (a remote server). */
  openRouterKeyConfigured: boolean | null;
  /** Values read back from earlier steps (e.g. the evaluations sidecar `file_path`). */
  values: Record<string, unknown>;
  /** Write `seedDocuments()` into the project, as the driver's store holds it.
   *  `project_create` always reads FamilySearch, so no smoke can create one. */
  seedProject: () => Promise<void>;
}

export interface Expectation {
  ok: boolean;
  detail: string;
}

export interface SmokeStep {
  tool: string;
  /** Printed instead of `tool` when one tool appears more than once. */
  label?: string;
  /** Runnable with no network and no credentials (the stdio smoke's subset). */
  offline?: boolean;
  /** Reaches FamilySearch with the caller's token (every `tokenStep`). */
  familySearch?: boolean;
  /** A tool only the connector door has: `runPlan` runs it for no other caller. */
  connectorOnly?: true;
  args: (ctx: SmokeCtx) => Record<string, unknown>;
  /** Runs before the call: the seed, or a host-side fixture write (which skips
   *  itself when `hostProjectDir` is null). */
  before?: (ctx: SmokeCtx) => Promise<void>;
  expect: (res: CallResult, ctx: SmokeCtx) => Expectation;
  /** Capture values for later steps. */
  after?: (res: CallResult, ctx: SmokeCtx) => void;
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const REAL_IMAGE_ID = "004884748_02613";
const FS_PID = "KNDX-MKG";
const STAGED_REF = "results/.staging/smoke.json";
// Staged, not finalized: a results/<log>.json no log entry names fails the
// later validate_research_schema row as an orphan sidecar.
const FULLTEXT_REF = "results/.staging/smoke-fulltext.json";
const FULLTEXT_HIT = { id: "ark:/61903/3:1:TEST-0001", textDocument: "Smoke full-text transcript." };
const OBJECTIVE = "Does this transport reach every tool?";

const SEED_TREE = {
  persons: [
    {
      id: "P1",
      gender: "Male",
      names: [{ id: "N1", preferred: true, given: "Smoke", surname: "Person", type: "BirthName" }],
      facts: [{ id: "F1", type: "Birth", primary: true, date: "1850" }],
    },
    {
      id: "P2",
      gender: "Male",
      names: [{ id: "N2", preferred: true, given: "Smoke", surname: "Duplicate", type: "BirthName" }],
      facts: [{ id: "F2", type: "Birth", primary: true, date: "1852" }],
    },
  ],
  relationships: [],
  sources: [],
};

/** The project every row after the seed works on: what `project_create` would
 *  write for SEED_TREE, with the subject P1. */
export function seedDocuments(): Record<"research.json" | "tree.gedcomx.json" | "starting-tree.gedcomx.json", unknown> {
  const today = new Date().toISOString().slice(0, 10);
  const research: Record<string, unknown> = {
    project: {
      id: "rp_001",
      objective: "Does this transport reach every tool?",
      title: "smoke",
      subject_person_ids: ["P1"],
      status: "active",
      created: today,
      updated: today,
    },
  };
  for (const section of [
    "questions", "plans", "log", "sources", "assertions", "person_evidence",
    "conflicts", "hypotheses", "timelines", "proof_summaries", "evaluations",
  ]) research[section] = [];
  research.researcher_profile = { ...HOUSE_RESEARCHER_PROFILE };
  return { "research.json": research, "tree.gedcomx.json": SEED_TREE, "starting-tree.gedcomx.json": SEED_TREE };
}

/** `seedDocuments()` written into a project directory on this host. */
export async function seedHostProject(dir: string): Promise<void> {
  for (const [name, doc] of Object.entries(seedDocuments())) {
    await writeFile(join(dir, name), JSON.stringify(doc, null, 2), "utf-8");
  }
}

const CANDIDATE_GEDCOMX = {
  persons: [
    {
      id: "C1",
      gender: "Male",
      names: [{ id: "N1", preferred: true, given: "Smoke", surname: "Person", type: "BirthName" }],
      facts: [{ id: "F1", type: "Birth", primary: true, date: "1850" }],
    },
  ],
  relationships: [],
  sources: [],
};

// ─── Expectation helpers ─────────────────────────────────────────────────────

function brief(res: CallResult, n = 160): string {
  return (res.body?.raw !== undefined ? res.text : JSON.stringify(res.body)).slice(0, n);
}

/** True when `msg` appears in the result's error text (raw or JSON-escaped). */
function carries(res: CallResult, msg: string): boolean {
  const b = res.body ?? {};
  const parts = [b.error, b.message, b.reason, ...(Array.isArray(b.errors) ? b.errors : [])]
    .filter((v): v is string => typeof v === "string");
  return parts.some((p) => p.includes(msg)) || res.text.includes(JSON.stringify(msg).slice(1, -1));
}

const noError = (res: CallResult): Expectation => ({ ok: !res.isError, detail: brief(res) });

/**
 * A refusal, as this surface presents one. Everywhere but the connector it is error-marked.
 * A connector caller gets it as an ordinary result under a `refused` note, because a chat
 * host draws the mark as a red error box (`connectorToolResult`, src/tool-result.ts). A
 * fault a tool raises is still `isError` on both; a routine answer it raises is `routineHere`.
 */
const refusedHere = (res: CallResult, ctx: SmokeCtx): boolean =>
  ctx.connector ? !res.isError && typeof res.body?.refused === "string" : res.isError;

/** A raised routine answer (`RoutineAnswer`), as this surface presents one: like a
 *  refusal, but a connector caller gets it under an `answer` note. */
const routineHere = (res: CallResult, ctx: SmokeCtx): boolean =>
  ctx.connector ? !res.isError && typeof res.body?.answer === "string" : res.isError;

/** Never a viewer link, and no upload link unless the server has both WEB_PUBLIC_URL and
 *  UPLOADS_ENABLED (not the default). It does not read `process.env.WEB_PUBLIC_URL`:
 *  compose can take it from a `.env` file this process never sees. */
const linksWellFormed = (body: any): boolean => {
  const { projectUrl, uploadUrl } = body;
  if (projectUrl !== undefined) return false;
  return (
    uploadUrl === undefined ||
    /^https?:\/\/[^/#?\s@]+[^#?\s]*\/#\/p\/[A-Za-z0-9][A-Za-z0-9._-]*\/upload$/.test(uploadUrl)
  );
};

const okTrue = (res: CallResult): Expectation => ({
  ok: !res.isError && res.body?.ok === true,
  detail: brief(res),
});

const validTrue = (res: CallResult): Expectation => ({
  ok: !res.isError && res.body?.valid === true,
  detail: brief(res),
});

function reauth(res: CallResult, ctx: SmokeCtx): Expectation {
  if (ctx.mode === "bearer") return noError(res);
  // Two shapes are both correct for a run with no host FamilySearch token.
  //
  // An EMPTY bearer raises the hosted reauth instruction before any request
  // leaves. But since E1 every row presents the turn's stamped bearer, which is
  // a random value when the host has no token — non-empty, so `getValidToken`
  // hands it to FamilySearch and the refusal comes back as a 401 the tools word
  // their own way. Demanding only the first shape fails every FamilySearch row
  // on any host without a token.
  // The LOCAL-principal wording must NEVER pass. CLAUDE.md calls binding LOCAL
  // in a hosted entrypoint the cross-patron impersonation the Principal
  // parameter exists to prevent, and this smoke is the only check that drives
  // the real entrypoint, so nothing else would catch that regression. It has
  // to be excluded explicitly: HOSTED_REAUTH_INSTRUCTION itself ends "(Do not
  // call the login tool: ...)", so `/login tool/i` matches BOTH wordings and
  // cannot tell them apart.
  const localWording = /not logged in to FamilySearch/i.test(res.text);
  const ok =
    res.isError &&
    !localWording &&
    (carries(res, HOSTED_REAUTH_INSTRUCTION) || /\b401\b/.test(res.text) || /login tool/i.test(res.text));
  return {
    ok,
    detail: ok ? "isError: hosted reauth, 401, or 'login tool'" : brief(res),
  };
}

/** Write a JSON fixture into the project on this host; a no-op for a server-side anchor. */
async function writeHostFixture(ctx: SmokeCtx, ref: string, body: unknown): Promise<void> {
  if (!ctx.hostProjectDir) return;
  const file = join(ctx.hostProjectDir, ...ref.split("/"));
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, JSON.stringify(body), "utf-8");
}

/** The seeded project's research and tree (`seedDocuments`), as a view tool sends them. */
const carriesProject = (document: any): boolean =>
  document?.research?.project?.objective === OBJECTIVE &&
  Array.isArray(document?.tree?.persons) &&
  document.tree.persons.some((p: any) => p?.id === "P1");

function keyMissing(res: CallResult): Expectation {
  const ok = res.isError && carries(res, OPENROUTER_API_KEY_MISSING_MESSAGE);
  return { ok, detail: ok ? "isError with OPENROUTER_API_KEY_MISSING_MESSAGE" : brief(res) };
}

// ─── The plan ────────────────────────────────────────────────────────────────

const tokenStep = (tool: string, args: Record<string, unknown>): SmokeStep => ({
  tool,
  args: () => args,
  expect: reauth,
  // Every tokenStep reaches FamilySearch with the caller's token. E1's
  // connector client runs none of them, and marking them here keeps that
  // exclusion derived rather than a hand-kept list of tool names that drifts
  // the moment a row is added.
  familySearch: true,
});

export const CALL_PLAN: readonly SmokeStep[] = [
  // Project tools, in fixture order against a fresh project.
  //
  // The refusals first, while the project does not exist yet. A successful
  // create cannot be smoked: `project_create` always reads a FamilySearch
  // person, so the project every later row works on is seeded by the driver
  // (`ctx.seedProject`), and a create on it is refused as "already exist".
  {
    tool: "project_create",
    label: "project_create (removed personReadRef)",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      objective: "Is the removed parameter refused by name?",
      personReadRef: STAGED_REF,
    }),
    expect: (res, ctx) => ({
      // Refused by server.ts's unknown-argument guard, with project_create's own text.
      ok: refusedHere(res, ctx) && /personReadRef is no longer accepted/.test(String(res.body?.error ?? "")),
      detail: brief(res, 300),
    }),
  },
  {
    // `personId` reads FamilySearch through the request's principal, and writes
    // nothing when the read fails. A project call always carries a bearer (the
    // seeded grant), so with no FamilySearch token that bearer reaches
    // FamilySearch, is rejected, and comes back as the reconnect instruction;
    // with a real token the read reaches an id FamilySearch does not hold.
    tool: "project_create",
    label: "project_create (personId reaches the token)",
    // Reaches FamilySearch with the caller's token, like every tokenStep, but
    // carries its own expectation rather than `reauth`.
    familySearch: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      objective: "Does a personId create reach the principal?",
      personId: "ZZZZ-ZZZ",
    }),
    expect: (res, ctx) => {
      const reconnect = carries(res, HOSTED_REAUTH_INSTRUCTION);
      const ok = res.body?.ok === false && (ctx.mode === "bearer" ? !reconnect : reconnect);
      return { ok, detail: brief(res, 300) };
    },
  },
  {
    tool: "project_create",
    label: "project_create (removed tree)",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      objective: "Is a hand-built tree refused by name?",
      tree: SEED_TREE,
    }),
    expect: (res, ctx) => ({
      // Refused by server.ts's unknown-argument guard, with project_create's own text.
      ok: refusedHere(res, ctx) && /tree is no longer accepted/.test(String(res.body?.error ?? "")),
      detail: brief(res, 300),
    }),
  },
  {
    tool: "project_create",
    label: "project_create (blank personId)",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, objective: "Is a blank personId refused?", personId: " " }),
    expect: (res) => ({
      ok: res.body?.ok === false && carries(res, "personId is blank"),
      detail: brief(res, 300),
    }),
  },
  {
    tool: "project_create",
    label: "project_create (the seeded project exists)",
    offline: true,
    before: (ctx) => ctx.seedProject(),
    args: (ctx) => ({ projectPath: ctx.projectPath, objective: "Is an existing project kept?", personId: FS_PID }),
    expect: (res) => ({
      ok: res.body?.ok === false && carries(res, "project_create never overwrites"),
      detail: brief(res, 300),
    }),
  },
  {
    // Here because the row above seeds the project, owned by the connector user on
    // the connector path, and these two rows read it.
    tool: "show_project",
    offline: true,
    connectorOnly: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, show: "latest" }),
    expect: (res, ctx) => {
      const entry = res.meta?.["genealogy/project"];
      const ok = !res.isError && carriesProject(entry) && entry?.echo?.projectPath === ctx.projectPath;
      return {
        ok,
        detail: ok ? "research and tree in _meta, projectPath echoed" : `_meta keys [${Object.keys(entry ?? {})}]: ${brief(res)}`,
      };
    },
  },
  {
    tool: "read_project_view",
    offline: true,
    connectorOnly: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, part: "document" }),
    expect: (res) => {
      const ok = !res.isError && carriesProject(res.structured);
      return {
        ok,
        detail: ok ? "research and tree in structuredContent" : `structuredContent keys [${Object.keys(res.structured ?? {})}]: ${brief(res)}`,
      };
    },
  },
  {
    tool: "validate_research_schema",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath }),
    expect: validTrue,
  },
  {
    tool: "project_context",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath }),
    expect: (res) => ({
      ok: !res.isError && linksWellFormed(res.body ?? {}),
      detail: [res.body?.projectUrl, res.body?.uploadUrl].filter(Boolean).join(" ") || brief(res, 300),
    }),
  },
  {
    tool: "project_exists",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath }),
    expect: (res) => ({ ok: !res.isError && res.body?.ok === true && res.body?.projectExists === true, detail: brief(res) }),
  },
  {
    tool: "tree_query",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath }),
    expect: okTrue,
  },
  {
    // The source opt-in: the schema must admit includeSources, or server.ts
    // refuses the argument before the tool runs.
    tool: "tree_query",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, includeSources: true }),
    expect: (res) => ({
      ok: !res.isError && res.body?.ok === true && Array.isArray(res.body?.sources),
      detail: brief(res, 300),
    }),
  },
  {
    // The stdio smoke runs the file store, which lists nothing. Over HTTP the
    // bound store lists the project the create above wrote; a connector's store
    // lists it too, plus the fresh path a new project would go to.
    tool: "project_list",
    offline: true,
    args: () => ({}),
    expect: (res, ctx) => {
      const listed =
        Array.isArray(res.body?.projects) && res.body.projects.some((p: any) => p?.projectPath === ctx.projectPath);
      const fresh = res.body?.newProjectPath;
      const freshOk =
        !ctx.connector ||
        (typeof fresh === "string" && /^\/proj_[0-9a-f]{16}$/.test(fresh) && fresh !== ctx.projectPath);
      return {
        ok: !res.isError && (res.body?.mode === "folder" || (res.body?.mode === "hosted" && listed && freshOk)),
        detail: brief(res, 300),
      };
    },
  },
  {
    tool: "research_query",
    label: "research_query (log)",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, section: "log" }),
    expect: noError,
  },
  {
    tool: "research_log_append",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      tool: "record_search",
      query: { givenName: "Smoke" },
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 0,
    }),
    expect: okTrue,
  },
  {
    tool: "extraction_append",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      documents: [
        {
          recordId: "capture:smoke-obituary",
          document: {
            recordType: "obituary",
            documentForm: "verbatim_transcript",
            source: { title: "Smoke obituary", repository: "smoke" },
            persons: [
              {
                id: "p1",
                principal: true,
                names: [{ given: "Smoke", surname: "Test" }],
                facts: [{ type: "death", date: "1 May 1990" }],
              },
            ],
          },
        },
      ],
    }),
    expect: okTrue,
  },
  {
    tool: "materialize_facts",
    offline: true,
    // A person not yet in the tree: onto an existing one it needs a probable
    // person_evidence link, which needs a same_person score behind it.
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      personId: "P9",
      recordId: "capture:smoke-obituary",
      recordRole: "deceased",
    }),
    expect: okTrue,
  },
  {
    tool: "research_append",
    label: "research_append (hypotheses)",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      section: "hypotheses",
      op: "append",
      entry: {
        claim: "P1 is the smoke obituary's deceased",
        status: "active",
        supporting_assertion_ids: [],
        contradicting_assertion_ids: [],
        ruled_out: false,
        related_question_ids: [],
      },
    }),
    expect: okTrue,
  },
  {
    tool: "research_append",
    label: "research_append (evaluations + verdict)",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      section: "evaluations",
      op: "append",
      entry: {
        focus: "on-demand",
        target_id: "project",
        target_type: "project",
        verdict: "looks_solid",
        superseded_by: null,
      },
      verdict: { summary: "transport smoke" },
    }),
    expect: okTrue,
  },
  {
    tool: "evaluation_append",
    label: "evaluation_append (evaluations + verdict)",
    offline: true,
    // research_append scoped to `evaluations` by tool identity (ADR-0006). The
    // narrow tool takes the same single-op shape and forces the lane.
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      section: "evaluations",
      op: "append",
      // Its own timestamp: the sidecar is named focus-target-<second>, so without
      // it this step, run in the same second as the research_append one above,
      // would overwrite that step's sidecar and prove nothing about its own.
      entry: {
        focus: "on-demand",
        target_id: "project",
        target_type: "project",
        verdict: "looks_solid",
        timestamp: "2026-01-01T00:00:01Z",
        superseded_by: null,
      },
      verdict: { summary: "narrow-tool transport smoke" },
    }),
    expect: okTrue,
  },
  {
    tool: "research_query",
    label: "research_query (evaluations)",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, section: "evaluations" }),
    expect: (res) => {
      const fp = res.body?.items?.[0]?.file_path;
      return { ok: !res.isError && typeof fp === "string", detail: `file_path=${fp}` };
    },
    after: (res, ctx) => {
      ctx.values.evaluationFilePath = res.body?.items?.[0]?.file_path;
    },
  },
  {
    tool: "sidecar_read",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, ref: String(ctx.values.evaluationFilePath ?? "") }),
    expect: okTrue,
  },
  {
    // One full-text hit by its bare id (#3522). fulltext_search needs a token,
    // so the sidecar is staged by hand; against a server-side anchor it cannot
    // be, and the missing file is the achievable assertion.
    tool: "sidecar_read",
    label: "sidecar_read (full-text hit)",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, ref: `${FULLTEXT_REF}#TEST-0001` }),
    before: (ctx) =>
      writeHostFixture(ctx, FULLTEXT_REF, { tool: "fulltext_search", payload: { results: [FULLTEXT_HIT] } }),
    expect: (res, ctx) => {
      if (!ctx.hostProjectDir) {
        const ok = refusedHere(res, ctx) && res.body?.reason === "not_found";
        return { ok, detail: ok ? "no host fixtures: missing full-text sidecar refused" : brief(res) };
      }
      return {
        ok:
          !res.isError &&
          res.body?.ok === true &&
          res.body?.content === FULLTEXT_HIT.textDocument &&
          res.body?.hitId === FULLTEXT_HIT.id &&
          res.body?.hitIndex === 1,
        detail: brief(res),
      };
    },
  },
  {
    tool: "tree_edit",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      operation: "add_name",
      personId: "P1",
      name: { given: "Smokey", surname: "Person", type: "AlsoKnownAs" },
    }),
    expect: okTrue,
  },
  {
    tool: "tree_correct",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      operation: "update_person",
      personId: "P1",
      gender: "Female",
    }),
    expect: okTrue,
  },
  {
    tool: "person_warnings",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, personId: "P1" }),
    expect: noError,
  },
  {
    // P1 carries no indexed attachment, so this reaches an empty screen: the
    // transport and the reads, not the checks (Vitest covers those).
    tool: "source_screen",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, personId: "P1" }),
    expect: okTrue,
  },
  {
    // Nothing in this plan links P1, so this reaches `no_linked_evidence`: the
    // transport and the read, not the event logic (Vitest covers that).
    tool: "timeline_build",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, personId: "P1" }),
    expect: okTrue,
  },
  {
    tool: "merge_warnings",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      candidateGedcomx: CANDIDATE_GEDCOMX,
      merges: [["P1", "C1"]],
    }),
    // ok:false is its verdict about the merge, not a failure; only isError fails.
    expect: noError,
  },
  {
    // Reads the staged sidecar BEFORE the token: with a host project dir the
    // smoke stages one so the call reaches getValidToken; against a server-side
    // anchor it cannot, so the missing-ref error is the achievable assertion.
    tool: "rank_search_matches",
    args: (ctx) => ({ projectPath: ctx.projectPath, stagedResultsRef: STAGED_REF, subjectId: "P1" }),
    before: (ctx) => writeHostFixture(ctx, STAGED_REF, { payload: { results: [{}] } }),
    expect: (res, ctx) => {
      if (!ctx.hostProjectDir) {
        const ok = routineHere(res, ctx) && carries(res, "does not exist");
        return { ok, detail: ok ? "no host fixtures: missing staged ref refused" : brief(res) };
      }
      if (ctx.mode === "bearer") {
        return { ok: !res.isError && res.body?.scoredCount === 0, detail: brief(res) };
      }
      return reauth(res, ctx);
    },
  },
  {
    // No identity claim covers P1 and P2, so the merge is refused until justified
    // (Decision 13 of docs/plan/conclusion-tree.md).
    tool: "merge_tree_persons",
    label: "merge_tree_persons (refused: no identity claim)",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath, merges: [["P1", "P2"]] }),
    expect: (res) => ({
      ok: res.body?.ok === false && res.body?.reason === "unjustified_warnings",
      detail: brief(res),
    }),
    after: (res, ctx) => {
      ctx.values.mergeWarningIds = (res.body?.warnings ?? []).map((w: any) => w?.warningId).filter(Boolean);
    },
  },
  {
    tool: "merge_tree_persons",
    label: "merge_tree_persons (justified)",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      merges: [["P1", "P2"]],
      warningJustifications: ((ctx.values.mergeWarningIds as string[] | undefined) ?? []).map((warningId) => ({
        warningId,
        justification: "The user instructed this merge.",
      })),
    }),
    // With no warning ids the refused step above already failed; say so here
    // rather than report the re-merge's unrelated error.
    expect: (res, ctx) =>
      ((ctx.values.mergeWarningIds as string[] | undefined) ?? []).length === 0
        ? { ok: false, detail: "skipped: the refused merge above returned no warning ids to justify" }
        : okTrue(res),
  },
  {
    tool: "tree_forget",
    label: "tree_forget (dry run)",
    offline: true,
    args: (ctx) => ({
      projectPath: ctx.projectPath,
      forget: [{ selector: "fact", personId: "P1", factId: "F1" }],
      dryRun: true,
    }),
    expect: okTrue,
  },
  {
    tool: "validate_research_schema",
    label: "validate_research_schema (after writes)",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.projectPath }),
    expect: validTrue,
  },
  {
    tool: "project_context",
    label: "project_context on a missing dir",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.missingProjectPath }),
    expect: (res, ctx) => ({
      ok: ctx.connector
        ? !res.isError && res.body?.reason === "no_project"
        : res.isError || res.body?.ok === false,
      detail: brief(res),
    }),
  },
  {
    tool: "project_exists",
    label: "project_exists on a missing dir",
    offline: true,
    args: (ctx) => ({ projectPath: ctx.missingProjectPath }),
    expect: (res) => ({ ok: !res.isError && res.body?.ok === true && res.body?.projectExists === false, detail: brief(res) }),
  },

  // Offline tools.
  {
    tool: "convert_calendar",
    offline: true,
    args: () => ({ date: { year: 1750, month: 2, day: 10 }, corrections: { osNsYear: true } }),
    expect: okTrue,
  },
  {
    tool: "census_children_gap",
    offline: true,
    args: () => ({
      censuses: [{ year: 1900, childrenBorn: 2, childrenLiving: 1 }],
      knownChildren: [{ birthDate: "1895" }],
    }),
    expect: okTrue,
  },
  {
    tool: "build_external_search_url",
    offline: true,
    args: () => ({ site: "findagrave", baseUrl: "https://www.findagrave.com/memorial/search", attributes: { surname: "Smoke" } }),
    expect: okTrue,
  },
  {
    // Exact count pins row-co-occurrence behavior (not the transitive merge
    // the OLD given-name-variants.json loader does) — proves the bundled
    // table shipped and the loader read it correctly, not just "non-empty".
    tool: "get_name_variants",
    offline: true,
    args: () => ({ name: "fred" }),
    expect: (res) => ({
      ok: !res.isError && Array.isArray(res.body?.variants) && res.body.variants.length === 6,
      detail: brief(res),
    }),
  },

  // FamilySearch-token tools: each reaches getValidToken after synchronous
  // arg validation and before any I/O.
  tokenStep("record_search", { surname: "Smoke" }),
  tokenStep("person_search", { surname: "Smoke", givenName: "Test" }),
  // Every read now runs the sibling fan-out and the memories leg, so the smoke
  // reaches both with no flag (the tool ignores `relatives`).
  tokenStep("person_read", { personId: FS_PID }),
  {
    // A tree person id with projectPath is read from the project's tree before
    // FamilySearch is reached (issue #2942); the seeded P1 has no ark.
    tool: "person_read",
    label: "person_read (tree person id with no FamilySearch link)",
    offline: true,
    args: (ctx) => ({ personId: "P1", projectPath: ctx.projectPath }),
    expect: (res) => ({
      ok: carries(res, "Tree person 'P1' has no FamilySearch link"),
      detail: brief(res, 300),
    }),
  },
  tokenStep("person_ancestors", { personId: FS_PID }),
  tokenStep("tree_gaps", { personId: FS_PID }),
  tokenStep("record_read", { recordId: "QVS9-DHDB" }),
  tokenStep("fulltext_search", { keywords: "smoke" }),
  tokenStep("collections_search", { standardPlace: "England" }),
  tokenStep("source_attachments", { uris: ["ark:/61903/1:1:QVS9-DHDB"] }),
  tokenStep("image_search", { imageGroupNumber: "004884748" }),
  // The one shape measured to answer (issue #4632): the Peru page with its cc.
  tokenStep("image_index", { imageId: "ark:/61903/3:1:33SQ-GYY1-B2G", collectionId: "1803958" }),
  tokenStep("volume_search", { standardPlace: "England" }),
  tokenStep("same_person", {
    gedcomx1: { persons: [{ id: "A" }] },
    primaryId1: "A",
    gedcomx2: { persons: [{ id: "B" }] },
    primaryId2: "B",
  }),
  tokenStep("person_record_matches", { id: FS_PID }),
  tokenStep("record_person_matches", { id: FS_PID }),
  tokenStep("person_person_matches", { id: FS_PID }),
  tokenStep("record_record_matches", { id: FS_PID }),
  {
    // Beta host: with a bearer, accept success or an explicit upstream error.
    tool: "person_quality",
    // Reaches FamilySearch with the caller's token, like every tokenStep, but
    // carries its own expectation rather than `reauth`.
    familySearch: true,
    args: () => ({ personId: FS_PID }),
    expect: (res, ctx) => {
      if (ctx.mode === "no-bearer") return reauth(res, ctx);
      const ok = !res.isError || (!carries(res, HOSTED_REAUTH_INSTRUCTION) && !carries(res, "Call the login tool"));
      return { ok, detail: brief(res) };
    },
  },
  tokenStep("image_read", { imageId: REAL_IMAGE_ID }),
  {
    // getOpenRouterApiKey runs before the FamilySearch fetch. projectPath is
    // required (#2490): without it the call stops at the project check and
    // never reaches the key or the token this row exists to smoke.
    tool: "image_transcribe",
    // Reaches FamilySearch with the caller's token, like every tokenStep, but
    // carries its own expectation rather than `reauth`.
    familySearch: true,
    args: (ctx) => ({ imageId: REAL_IMAGE_ID, projectPath: ctx.projectPath }),
    expect: (res, ctx) => {
      if (ctx.openRouterKeyConfigured === false) return keyMissing(res);
      if (ctx.openRouterKeyConfigured === null) {
        const missing = keyMissing(res);
        return missing.ok ? missing : reauth(res, ctx);
      }
      return reauth(res, ctx);
    },
  },
  {
    // Same key-before-fetch ordering as image_transcribe. Deliberately given a
    // BARE prefix: the refusal is argument validation and returns before any
    // network leg, so the smoke never spends a billed OCR probe. The happy path
    // needs a real Natural Group name and is dev/try-volume-bisect.ts's job.
    tool: "volume_bisect",
    // Offline: the bare image-group prefix is refused by assertSplitGroup in
    // the exported wrapper, before the transcription slot and before any
    // network leg, so this row reaches no upstream.
    offline: true,
    args: () => ({ imageGroupNumber: "004516861", targetYear: 1695 }),
    expect: (res) => ({
      ok: res.isError === true && carries(res, "volume_search"),
      detail: brief(res),
    }),
  },
  // The Catalog search service answers 401 with an empty body when no bearer
  // is sent, so this is a token tool despite the catalogue being public data.
  // NOTE: unlike the rows above, this one does NOT reach getValidToken before
  // any I/O — on the standardPlace path place resolution runs first and its
  // own requests go out ahead of the Catalog call.
  tokenStep("catalog_search", {
    standardPlace: "Maine, United States",
    exactPlace: true,
    count: 3,
    hydrate: 2,
  }),
  // The other path: one entry by its id, which makes no search and no place call.
  { ...tokenStep("catalog_search", { catalogId: "koha:36984" }), label: "catalog_search (catalogId)" },

  // Public-network tools: no token, must succeed.
  { tool: "wikipedia_search", args: () => ({ query: "Genealogy" }), expect: noError },
  // Not a title: the summary lookup 404s and the article is found through search.
  {
    tool: "wikipedia_search",
    label: "wikipedia_search (descriptive query)",
    args: () => ({ query: "Luo people Kenya ethnic group history" }),
    expect: noError,
  },
  { tool: "wiki_search", args: () => ({ query: "parish registers" }), expect: noError },
  {
    tool: "wiki_read",
    args: () => ({ url: "https://www.familysearch.org/en/wiki/England_Genealogy" }),
    expect: noError,
  },
  { tool: "wiki_place_page", args: () => ({ standardPlace: "England", section: "home" }), expect: noError },
  // Two hits: placeSearch fans out one getPlaceById per hit, and a 92-hit name
  // ("London") trips undici's connect timeout behind a container NAT.
  { tool: "place_search", args: () => ({ placeName: "Orwigsburg" }), expect: noError },
  { tool: "place_search_all", args: () => ({ placeName: "Orwigsburg" }), expect: noError },
  {
    tool: "place_distance",
    args: () => ({ standardPlace1: "London, England", standardPlace2: "York, England" }),
    expect: noError,
  },
  {
    // Pop Stats answers `{ error: "Place not found" }` as a normal result for
    // places it lacks (England among them), so require a population body.
    tool: "place_population",
    args: () => ({ standardPlace: "Pennsylvania, United States" }),
    expect: (res) => ({ ok: !res.isError && res.body?.error === undefined && !!res.body?.population, detail: brief(res) }),
  },
  // With projectPath, so the hosted run writes external-collections.json through
  // the bound store and reads it back. England (753 links) is under the 1,000-row cap.
  {
    tool: "external_links_search",
    args: (ctx) => ({ standardPlace: "England, United Kingdom", projectPath: ctx.projectPath }),
    expect: (res) => ({
      ok: !res.isError && (res.body?.stored?.places?.length ?? 0) > 0 && !res.body?.collectionsError,
      detail: brief(res),
    }),
  },
  {
    tool: "locality_survey",
    args: (ctx) => ({ standardPlace: "Schuylkill, Pennsylvania, United States", startYear: 1850, endYear: 1880, projectPath: ctx.projectPath }),
    expect: (res) => ({
      ok:
        !res.isError &&
        Array.isArray(res.body?.pagesRead) &&
        res.body.pagesRead.length === 4 &&
        typeof res.body?.staged?.resultsRef === "string",
      detail: brief(res),
    }),
  },
  {
    tool: "research_query",
    label: "research_query (external_collections)",
    args: (ctx) => ({ projectPath: ctx.projectPath, section: "external_collections", place: "England, United Kingdom" }),
    expect: (res) => ({ ok: !res.isError && res.body?.ok === true && res.body?.count > 0, detail: brief(res) }),
  },
];

// ─── Completeness guard ──────────────────────────────────────────────────────

/**
 * Every advertised tool is a step or a named exclusion; every exclusion is advertised.
 * `connector` says the list came through the connector door: a connector-only tool must
 * be on that list and on no other.
 */
export function assertCoverage(advertisedNames: readonly string[], { connector }: { connector: boolean }): string[] {
  const advertised = new Set(advertisedNames);
  const connectorOnly = new Set(CALL_PLAN.filter((s) => s.connectorOnly).map((s) => s.tool));
  const planned = new Set(CALL_PLAN.filter((s) => connector || !s.connectorOnly).map((s) => s.tool));
  const excluded = new Set(Object.keys(EXCLUDED_TOOLS));
  const problems: string[] = [];
  for (const name of advertised) {
    if (!connector && connectorOnly.has(name)) {
      problems.push(`connector-only tool '${name}' is advertised outside the connector`);
    } else if (!planned.has(name) && !excluded.has(name)) {
      problems.push(`advertised tool '${name}' is neither called by the plan nor a named exclusion`);
    }
  }
  for (const name of excluded) {
    if (!advertised.has(name)) problems.push(`excluded tool '${name}' is not advertised`);
    if (planned.has(name)) problems.push(`excluded tool '${name}' is also a step in the plan`);
  }
  for (const name of planned) {
    if (advertised.has(name)) continue;
    problems.push(
      connectorOnly.has(name)
        ? `connector-only tool '${name}' is not advertised to the connector`
        : `plan step '${name}' names a tool that is not advertised`,
    );
  }
  return problems;
}

// ─── Runner ──────────────────────────────────────────────────────────────────

export interface RunPlanOptions {
  /** Run only the steps flagged `offline` (the stdio smoke). */
  offlineOnly?: boolean;
  /** A reason to skip this tool's rows, or null/undefined to run them. The
   *  reason is printed and the rows are counted out of `calls`. */
  skip?: (tool: string, step: SmokeStep) => string | null | undefined;
}

export interface RunPlanResult {
  calls: number;
  failures: string[];
}

/** Every tool but six requires a project, so a row that names none gets the smoke's own,
 *  which the driver seeds in the rows that open the plan. */
function withProject(tool: string, args: Record<string, unknown>, ctx: SmokeCtx): Record<string, unknown> {
  if (PROJECT_EXEMPT_TOOLS.has(tool) || "projectPath" in args) return args;
  return { ...args, projectPath: ctx.projectPath };
}

/** Execute the plan in order, one report line per call; returns the failing labels. */
export async function runPlan(call: CallFn, ctx: SmokeCtx, opts: RunPlanOptions = {}): Promise<RunPlanResult> {
  const steps = CALL_PLAN.filter((s) => (!opts.offlineOnly || s.offline) && (ctx.connector || !s.connectorOnly));
  const failures: string[] = [];
  let skipped = 0;
  for (const step of steps) {
    const label = step.label ?? step.tool;
    // A row this caller cannot run yet, with the reason PRINTED. Skipping is
    // not passing: it is counted out of `calls`, so a run that quietly stopped
    // covering something does not keep reporting the same total.
    const skipReason = opts.skip?.(step.tool, step);
    if (skipReason) {
      console.log(`skip ${label}: ${skipReason}`);
      skipped += 1;
      continue;
    }
    let verdict: Expectation;
    try {
      if (step.before) await step.before(ctx);
      const res = await call(step.tool, withProject(step.tool, step.args(ctx), ctx));
      verdict = step.expect(res, ctx);
      step.after?.(res, ctx);
    } catch (error) {
      verdict = { ok: false, detail: `threw: ${error instanceof Error ? error.message : String(error)}` };
    }
    report(label, verdict.ok, verdict.detail);
    if (!verdict.ok) failures.push(label);
  }
  return { calls: steps.length - skipped, failures };
}

export function report(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
}

/** Header both smokes print before the first call. */
export function printHeader(smoke: string, ctx: SmokeCtx, extra: string[] = []): void {
  console.log(`${smoke}: mode=${ctx.mode} project=${ctx.projectPath} (${ctx.hostProjectDir ? "host fixtures" : "no host fixtures"})${extra.length ? " " + extra.join(" ") : ""}`);
  console.log(`excluded (${Object.keys(EXCLUDED_TOOLS).length}):`);
  for (const [name, reason] of Object.entries(EXCLUDED_TOOLS)) console.log(`  ${name} — ${reason}`);
}

/** Call a tool through an SDK client and flatten its text content. */
export async function callViaClient(
  client: Client,
  tool: string,
  args: Record<string, unknown>,
): Promise<CallResult> {
  const res = await client.callTool({ name: tool, arguments: args });
  const text = (res.content as Array<{ type: string; text?: string }>)
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("");
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return {
    isError: res.isError === true,
    body,
    text,
    meta: res._meta,
    structured: res.structuredContent as CallResult["structured"],
  };
}

// ─── Environment ─────────────────────────────────────────────────────────────

export interface PreparedProject {
  projectPath: string;
  hostProjectDir: string | null;
  missingProjectPath: string;
  /** Remove the host directory this call created. */
  cleanup: () => Promise<void>;
}

/**
 * A fresh mkdtemp in the OS temp dir, for a server whose file backend is THIS
 * host's filesystem (build/index.js over stdio). Removed by `cleanup`.
 */
export async function prepareProject(): Promise<PreparedProject> {
  const dir = await mkdtemp(join(tmpdir(), "smoke-"));
  return {
    projectPath: dir,
    hostProjectDir: dir,
    missingProjectPath: join(dir, "nope"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

/**
 * The server's own anchor path, passed verbatim as every call's projectPath
 * (`/project` for a PgS3ProjectStore). Nothing exists on this host, so no
 * fixture can be written and there is nothing to clean up.
 */
export function anchoredProject(projectPath: string): PreparedProject {
  return {
    projectPath,
    hostProjectDir: null,
    missingProjectPath: posix.join(projectPath, "nope"),
    cleanup: async () => {},
  };
}

const HOST_CONFIG_DIR = join(homedir(), ".familysearch-mcp");

async function readHostJson(name: string): Promise<any | null> {
  try {
    return JSON.parse(await readFile(join(HOST_CONFIG_DIR, name), "utf-8"));
  } catch {
    return null;
  }
}

/** `--bearer` when given, else the host's unexpired access token, else null. */
export async function detectBearer(explicit?: string): Promise<string | null> {
  if (explicit) return explicit;
  const tokens = await readHostJson("tokens.json");
  if (tokens && typeof tokens.accessToken === "string" && tokens.accessToken && Number(tokens.expiresAt) > Date.now()) {
    return tokens.accessToken;
  }
  return null;
}

/**
 * Whether the server holds an OpenRouter key. `hostConfig` says the server reads
 * THIS host's ~/.familysearch-mcp/config.json; otherwise (the compose service)
 * null: its config.json is `{"hosted": true}`, but compose passes
 * OPENROUTER_API_KEY from env.sh when eval/.env has one, and this host cannot see it.
 */
export async function hostOpenRouterKeyConfigured(hostConfig: boolean): Promise<boolean | null> {
  if (!hostConfig) return null;
  const config = await readHostJson("config.json");
  return typeof config?.openRouterApiKey === "string" && config.openRouterApiKey.length > 0;
}
