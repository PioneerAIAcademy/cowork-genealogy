import { describe, it, expect } from "vitest";
import { readPgEnv } from "../../src/store/pg-env.js";

// The GENEALOGY_* contract build/http.js starts from: a DSN, or the SAS object
// that replaces it (U29), never both.

const DSN = "postgresql://u:p@h:1/d";

describe("readPgEnv", () => {
  it("reports the DSN when it is unset or empty", () => {
    expect(readPgEnv({}).missing).toEqual(["GENEALOGY_PG_DSN"]);
    expect(readPgEnv({ GENEALOGY_PG_DSN: "" }).missing).toEqual(["GENEALOGY_PG_DSN"]);
  });

  it("passes the DSN through", () => {
    const r = readPgEnv({ GENEALOGY_PG_DSN: DSN });
    expect(r).toEqual({ backendOptions: { dsn: DSN }, missing: [], invalid: [] });
  });

  it("takes GENEALOGY_PG_SAS_OBJECT in place of the DSN", () => {
    const r = readPgEnv({ GENEALOGY_PG_SAS_OBJECT: "pgobj" });
    expect(r.missing).toEqual([]);
    expect(r.invalid).toEqual([]);
    expect(r.pgSasObject).toBe("pgobj");
    expect(r.backendOptions.dsn).toBe("");
  });

  it("refuses GENEALOGY_PG_SAS_OBJECT and GENEALOGY_PG_DSN together", () => {
    const r = readPgEnv({ GENEALOGY_PG_DSN: DSN, GENEALOGY_PG_SAS_OBJECT: "pgobj" });
    expect(r.missing).toEqual([]);
    expect(r.invalid).toEqual(["GENEALOGY_PG_SAS_OBJECT"]);
  });

  it("has no SAS object when the variable is empty", () => {
    const r = readPgEnv({ GENEALOGY_PG_DSN: DSN, GENEALOGY_PG_SAS_OBJECT: "" });
    expect(r).not.toHaveProperty("pgSasObject");
    expect(r.invalid).toEqual([]);
    expect(r.backendOptions.dsn).toBe(DSN);
    expect(readPgEnv({ GENEALOGY_PG_SAS_OBJECT: "" }).missing).toEqual(["GENEALOGY_PG_DSN"]);
  });

  it("ignores the retired S3 variables rather than requiring them", () => {
    const r = readPgEnv({ GENEALOGY_PG_DSN: DSN, GENEALOGY_S3_BUCKET: "projects", GENEALOGY_S3_ACCESS_KEY: "ak" });
    expect(r).toEqual({ backendOptions: { dsn: DSN }, missing: [], invalid: [] });
  });
});
