// A minimal project in a test's own store, without FamilySearch: a schema-valid
// research.json and a one-person tree, written through the store the server would
// bind, so it works on the file backend and under `vitest-pg` alike.
import { runWithProjectStore, type ProjectStore } from "../../src/store/project-store.js";
import { atomicWriteJson } from "../../src/utils/project-io.js";

/** The FamilySearch id the seeded subject carries. */
export const SEED_PERSON_ID = "SEED-001";

const SECTIONS = [
  "questions", "plans", "log", "sources", "assertions", "person_evidence",
  "conflicts", "hypotheses", "timelines", "proof_summaries", "evaluations",
] as const;

function documents(given: string | null) {
  const now = new Date().toISOString().slice(0, 10);
  const research: Record<string, unknown> = {
    project: {
      id: "rp_seed",
      title: given ? `seed ${given}` : "seed",
      objective: given ? `Who were ${given}'s parents?` : "A test project",
      status: "active",
      created: now,
      updated: now,
      subject_person_ids: given ? ["I1"] : [],
    },
    researcher_profile: { experience_level: "novice", narration_guidance: "Plain language." },
  };
  for (const s of SECTIONS) research[s] = [];
  const tree = {
    persons: given
      ? [{
          id: "I1",
          gender: "Male",
          ark: `ark:/61903/4:1:${SEED_PERSON_ID}`,
          names: [{ id: "N1", preferred: true, given, surname: "Person" }],
        }]
      : [],
    relationships: [],
    sources: [],
  };
  return { research, tree };
}

async function write(projectPath: string, given: string | null): Promise<void> {
  const { research, tree } = documents(given);
  await atomicWriteJson(projectPath, "research.json", research);
  await atomicWriteJson(projectPath, "tree.gedcomx.json", tree);
}

/** Create a project at `projectPath` in `store` whose one person is given-named `given`. */
export async function seedProject(store: ProjectStore, projectPath: string, given: string): Promise<void> {
  await runWithProjectStore(store, () => write(projectPath, given));
}

/** An `external_links_search` call that files the place's external collections in
 *  `projectPath`'s external-collections.json: the one project write a kept tool still
 *  makes (#4961), which a test can look for in one store and not another. The caller
 *  mocks `externalLinkRows`. */
export function linksArgs(projectPath: string, place = "Ohio, United States"): Record<string, unknown> {
  return { projectPath, standardPlace: place };
}

/** A project in a fresh temp folder on the file backend, for a test that calls a tool
 *  with a `projectPath`. */
export async function makeLocalProject(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "local-project-"));
  await write(dir, null);
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
