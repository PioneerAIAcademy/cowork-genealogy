#!/usr/bin/env node
// Packages the skills plugin at releases/genealogy-plugin.zip, or with
// --connector, a versioned marketplace layout and connector zip.
//
// The plugin holds skills only. The connector build is ONE install: it adds a
// `.mcp.json` at the plugin's root naming the remote tool server (--server-url),
// so installing the plugin brings its connector with it. The plain build never
// carries one: there the tools come from the connector a person already has, or
// from the .mcpb desktop extension.
//
// Cross-platform (Node) replacement for the former package-plugin.sh, so it
// runs natively wherever Node does -- no bash, and no `zip` binary (Git Bash
// on Windows ships neither reliably). The .zip is written with a tiny built-in
// writer (zlib deflate + a hand-built ZIP container), so there is nothing for
// a Windows genealogist to install beyond Node itself.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { deflateRawSync } from "node:zlib";
import { resolvePython } from "./python-interpreter.mjs";
import { buildVersion, gitStamp } from "./build-stamp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = join(ROOT, "packages", "engine", "plugin");
const RELEASES = join(ROOT, "releases");
const OUT = join(RELEASES, "genealogy-plugin.zip");
// The plugin ships skills only: an agents/ or hooks/ folder beside them is not
// packed. Pinned by tests/packaging/skills-plugin.test.ts.
const INCLUDE = [".claude-plugin", "skills"];

const options = parseOptions();

// Gate: validate skill frontmatter (description <=1024 chars, no angle
// brackets, valid name) BEFORE building a zip Claude would reject at upload
// time. Same check the CI gate runs (.github/workflows/engine-tests.yml).
// Best-effort: if no Python is available we warn and continue, since CI still
// enforces it.
validateFrontmatter();

console.log(options.connector ? "Packaging connector plugin..." : "Packaging skills plugin...");
const entries = pluginEntries();
const skills = entries.map((e) => /^skills\/([^/]+)\/SKILL\.md$/.exec(e.name)?.[1]).filter(Boolean);
console.log(
  skills.length
    ? `Skills (${skills.length}): ${skills.join(", ")}`
    : "WARNING: no skills under packages/engine/plugin/skills -- this plugin is empty.",
);
const pluginJson = entries.find((e) => e.name === ".claude-plugin/plugin.json");
if (!pluginJson) throw new Error(".claude-plugin/plugin.json not found in the plugin tree");
const plugin = JSON.parse(pluginJson.data.toString("utf8"));
if (options.connector) {
  packageConnector(entries, pluginJson, plugin, options);
} else {
  // Stamp the zipped plugin.json (in memory — the tracked file stays at its base
  // version) with the same build id shape the .mcpb carries, so a tester's two
  // installed artifacts can be told apart by build (#2126). The engine cannot
  // compare the two at runtime (host vs VM); the stamp is for humans and the
  // agent to quote.
  plugin.version = buildVersion(plugin.version, gitStamp(ROOT));
  pluginJson.data = Buffer.from(JSON.stringify(plugin, null, 2) + "\n", "utf8");
  console.log(`Stamped plugin.json version: ${plugin.version}`);
  mkdirSync(RELEASES, { recursive: true });
  writeFileSync(OUT, buildZip(entries));
  console.log(`Done. Created ${OUT} (${entries.length} files)`);
}

// ---- helpers --------------------------------------------------------------

function parseOptions() {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        connector: { type: "boolean" },
        version: { type: "string" },
        marketplace: { type: "string" },
        out: { type: "string" },
        "server-url": { type: "string" },
      },
    });
    const connectorOnly = [values.version, values.marketplace, values.out, values["server-url"]];
    if (!values.connector && connectorOnly.some((v) => v !== undefined)) {
      throw new Error("--version, --marketplace, --server-url and --out require --connector");
    }
    if (values.connector) {
      if (!values.version || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(values.version)) {
        throw new Error("--connector requires --version x.y.z (numeric semver, no leading zeros)");
      }
      if (!values.marketplace || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(values.marketplace)) {
        throw new Error("--connector requires a kebab-case --marketplace name");
      }
      if (!isServerUrl(values["server-url"])) {
        throw new Error(
          "--connector requires --server-url https://<host>/mcp, the tool server's public URL " +
            "exactly as users reach it: https, a lowercase host, the path /mcp, and nothing else",
        );
      }
      if (values.out === "") throw new Error("--out must not be empty");
    }
    return values;
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

/**
 * The tool server's URL as the `.mcp.json` will carry it. Only the canonical
 * spelling is accepted (it must survive `new URL` unchanged), so the URL a
 * user's Claude connects to is byte for byte the one the server's metadata
 * names: a typo here ships in every install and fails at sign-in.
 */
function isServerUrl(value) {
  if (typeof value !== "string") return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && value === `${url.origin}/mcp`;
}

/** The server's name in `.mcp.json`. Claude builds each tool's name from it
 *  (`mcp__Genealogy_Research__…`), and every agent's `tools:` lists that
 *  spelling from the same manifest field (tests/packaging/agent-tool-names.test.ts). */
function connectorServerName() {
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages", "engine", "mcp-server", "manifest.json"), "utf8"));
  if (typeof manifest.display_name !== "string" || !manifest.display_name) {
    throw new Error("packages/engine/mcp-server/manifest.json has no display_name");
  }
  return manifest.display_name;
}

function pluginEntries() {
  const files = INCLUDE.flatMap((d) => walk(join(PLUGIN, d)));
  return files.map((abs) => ({
    name: relative(PLUGIN, abs).split(sep).join("/"),
    data: readFileSync(abs),
    mtime: statSync(abs).mtime,
  }));
}

function packageConnector(entries, pluginJson, plugin, { version, marketplace, out, "server-url": serverUrl }) {
  out = out === undefined ? join(RELEASES, "plugin-marketplace") : resolve(out);
  if (isWithin(out, ROOT) || isWithin(PLUGIN, out)) {
    console.error("--out must not be the repo root, an ancestor of it, or inside packages/engine/plugin");
    process.exit(1);
  }
  if (existsSync(join(out, ".git"))) {
    console.error("--out is a git checkout; refusing to delete it");
    process.exit(1);
  }
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, ".claude-plugin", "marketplace.json"))) {
    console.error("--out is non-empty and has no .claude-plugin/marketplace.json; refusing to delete it");
    process.exit(1);
  }
  if (!plugin.author) {
    console.error(".claude-plugin/plugin.json must have an author for the marketplace owner");
    process.exit(1);
  }
  plugin.version = version;
  pluginJson.data = Buffer.from(JSON.stringify(plugin, null, 2) + "\n", "utf8");
  // The shape Claude connected from in the live test (issue #3529, item 14): an
  // http server at the plugin's root, under the name the agents' tool lists use.
  const mcpJson = { mcpServers: { [connectorServerName()]: { type: "http", url: serverUrl } } };
  entries.push({
    name: ".mcp.json",
    data: Buffer.from(JSON.stringify(mcpJson, null, 2) + "\n", "utf8"),
    mtime: pluginJson.mtime,
  });
  rmSync(out, { recursive: true, force: true });
  for (const { name, data } of entries) {
    const dest = join(out, "plugins", "genealogy-research", name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
  }
  const manifest = {
    name: marketplace,
    // The one plugin's own description; `claude plugin validate` warns on a marketplace without one.
    description: plugin.description,
    owner: plugin.author,
    plugins: [{
      name: "genealogy-research",
      source: "./plugins/genealogy-research",
      description: plugin.description,
      version,
    }],
  };
  mkdirSync(join(out, ".claude-plugin"), { recursive: true });
  writeFileSync(join(out, ".claude-plugin", "marketplace.json"), JSON.stringify(manifest, null, 2) + "\n");
  const zip = join(dirname(out), "genealogy-plugin-connector.zip");
  writeFileSync(zip, buildZip(entries));
  console.log(`Done. Created ${out} and ${zip} (${entries.length} files)`);
}

function isWithin(parent, child) {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const sorted = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const e of sorted) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile() && e.name !== ".gitkeep") out.push(p);
  }
  return out;
}

function validateFrontmatter() {
  const script = join(ROOT, "eval", "harness", "scripts", "check_skill_frontmatter.py");
  const python = resolvePython();
  if (!python) {
    console.warn(
      "WARNING: no Python found -- skipping plugin frontmatter validation (CI still enforces it).",
    );
    return;
  }
  const [cmd, ...pre] = python;
  console.log("Validating skill frontmatter...");
  try {
    execFileSync(cmd, [...pre, script], { stdio: "inherit", cwd: ROOT });
  } catch {
    console.error("\nPlugin frontmatter validation failed (see above) -- not packaging.");
    process.exit(1);
  }
}

// Minimal ZIP writer: method 8 (deflate), no data descriptors, no zip64.
// Produces a standard archive (verified with `unzip -t`).
function buildZip(items) {
  const table = crcTable();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const { name, data, mtime } of items) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data, table);
    const comp = deflateRawSync(data);
    const [dosTime, dosDate] = dosDateTime(mtime);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    nameBuf.copy(local, 30);
    parts.push(local, comp);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); // central dir header signature
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0, 8); // flags
    cd.writeUInt16LE(8, 10); // method
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    // extra(30), comment(32), disk start(34), internal attrs(36) all 0
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(offset, 42); // local header offset
    nameBuf.copy(cd, 46);
    central.push(cd);

    offset += local.length + comp.length;
  }

  const centralDir = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(items.length, 8); // entries on this disk
  eocd.writeUInt16LE(items.length, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...parts, centralDir, eocd]);
}

function crcTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}

function crc32(buf, t) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const y = d.getFullYear();
  if (y < 1980) return [0, 0x21]; // floor at 1980-01-01
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time & 0xffff, date & 0xffff];
}
