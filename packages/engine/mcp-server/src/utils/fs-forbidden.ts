/**
 * Reading a FamilySearch 403 (issue #4707).
 *
 * Its own module, importing nothing, so an unauthenticated tool can use it
 * without importing `fs-fetch.ts` and the token code behind it — the control
 * plane's reauth hook finds the tools that reach the token by their imports.
 */
/** What a FamilySearch 403 says about itself (issue #4707). */
export interface ForbiddenBody {
  /** The Imperva firewall's own refusal: a JSON body with `errorCode: "15"`. */
  firewall: boolean;
  /** The body's first 120 characters, whitespace collapsed; "" when it has none. */
  snippet: string;
}

/** Reads a 403's body once. Only a body carrying the firewall's
 *  `errorCode: "15"` is a firewall block; any other 403 is FamilySearch refusing
 *  the request, which says nothing about the User-Agent. Never throws: an
 *  unreadable body is an empty, non-firewall one. Logs one `ev=fs_forbidden`
 *  line (`logForbidden`). */
export async function readForbidden(response: Response): Promise<ForbiddenBody> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let errorCode: unknown;
  try {
    const body: unknown = JSON.parse(text);
    if (body !== null && typeof body === "object") {
      errorCode = (body as { errorCode?: unknown }).errorCode;
    }
  } catch {
    errorCode = undefined;
  }
  const firewall = errorCode === "15";
  logForbidden(response, text, errorCode);
  return { firewall, snippet: text.replace(/\s+/g, " ").trim().slice(0, 120) };
}

/**
 * One log line per 403 read here, so an operator can hand FamilySearch the
 * firewall's incident id for a block; the tool's error text carries it only to
 * the chat. The URL's path and never its query, which holds the search's
 * names; the incident id and never the body, which holds the client's IP.
 */
function logForbidden(response: Response, text: string, errorCode: unknown): void {
  try {
    process.stderr.write(
      `ev=fs_forbidden path=${logValue(pathOf(response.url))} ` +
        `firewall=${errorCode === "15"} ` +
        `incident_id=${logValue(incidentIdOf(text))} ` +
        `error_code=${logValue(typeof errorCode === "string" ? errorCode : undefined)} ` +
        `x_iinfo=${logValue(response.headers.get("x-iinfo"))}\n`,
    );
  } catch {
    // A log line never fails the tool call that read the 403.
  }
}

/** The incident id in a firewall body, as JSON (`"incidentId":"…"`) or as the
 *  firewall's HTML page ("Incident ID: …"); undefined when there is none. */
function incidentIdOf(text: string): string | undefined {
  return /incident[\s_]*id["'\s]*[:=]\s*["']?([A-Za-z0-9._:-]+)/i.exec(text)?.[1];
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** A logged value: an id's or a path's characters only, at most 64, or "-".
 *  Keeps a body or header from writing spaces or newlines into the line. */
function logValue(value: string | null | undefined): string {
  const kept = (value ?? "").replace(/[^A-Za-z0-9._:/-]/g, "").slice(0, 64);
  return kept === "" ? "-" : kept;
}
