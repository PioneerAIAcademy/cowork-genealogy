// The connector door's Postgres settings as the hosted entrypoint receives them:
// the long-lived HTTP server's process environment. Either a DSN or the SAS
// object to read one from (U29), never both. No `fs`.

import type { PgConnectorOptions } from "./pg-connector.js";

/** The fchDatabase SAS object to read Postgres credentials from (U29), in place
 *  of GENEALOGY_PG_DSN; setting both is invalid. */
export const PG_SAS_OBJECT_ENV = "GENEALOGY_PG_SAS_OBJECT";

export interface PgEnv {
  backendOptions: PgConnectorOptions;
  /** `GENEALOGY_PG_SAS_OBJECT`: the caller resolves it and sets
   *  `backendOptions.pgCredentials`; `backendOptions.dsn` is then "". */
  pgSasObject?: string;
  /** `GENEALOGY_PG_DSN` when neither it nor the SAS object is set. Unusable
   *  unless empty; the caller decides how to report it. */
  missing: string[];
  /** `GENEALOGY_PG_SAS_OBJECT` when `GENEALOGY_PG_DSN` is set too. Unusable
   *  unless empty, like `missing`. */
  invalid: string[];
}

export function readPgEnv(env: NodeJS.ProcessEnv): PgEnv {
  const pgSasObject = env[PG_SAS_OBJECT_ENV] || undefined;
  const missing: string[] = pgSasObject || env.GENEALOGY_PG_DSN ? [] : ["GENEALOGY_PG_DSN"];
  const invalid: string[] = pgSasObject && env.GENEALOGY_PG_DSN ? [PG_SAS_OBJECT_ENV] : [];
  return {
    backendOptions: { dsn: pgSasObject ? "" : (env.GENEALOGY_PG_DSN ?? "") },
    ...(pgSasObject ? { pgSasObject } : {}),
    missing,
    invalid,
  };
}
