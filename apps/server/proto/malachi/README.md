# The malachi stack

The remote MCP server on `malachi`: the web tier (the connector's sign-in), the tool server,
Postgres and an nginx edge. Postgres holds the accounts: each user's
FamilySearch email and id, their FamilySearch access token (encrypted) and their connector
tokens (as hashes). The saved tool server log holds which tool each account id called, and when.
No research and no conversation is stored here.

| File | What it is |
|---|---|
| `compose.yml` | The five services. Only `edge` publishes, on `127.0.0.1:8006`. |
| `nginx.conf` | The edge's routing and logs. |
| `env.template` | The settings, with blank secrets. |
| `malachi.sh` | What the `make malachi-*` targets run. |
| `dml_role.py` | Creates the role web and tools connect as. Runs in the `migrate` one-shot. |
| `signed_in_check.py` | The signed-in tool calls at the end of `make malachi-check`. Runs in the web image. |
| `user_admin.py` | `make beta-block-user` and `make beta-delete-user`. Runs in the web image. |
| `tree_usage.py` | The count `make malachi-tree-usage` prints. Runs in the web image; standard library only, log lines on stdin. |
| `rehearsal.sh` | `make malachi-rehearsal`: all of this on a Mac or on Linux, under its own name. |

`tests/test_malachi_stack.py`, `tests/test_malachi_tree_usage.py`, `tests/test_malachi_role_pg.py`
and `tests/test_malachi_user_admin_pg.py` pin the rules.

## What matters on this host

- **Port 8006 is public the moment anything binds it.** Funnel serves it at the host root. Bring
  the stack up with `EDGE=off` first, and start the edge last.
- **Never run `make proto-up`, `tailscale serve reset` or `tailscale funnel --https=443 off`
  here, and do not reboot.** `/wiki` and `/pop-stats` are production ingress for every installed
  `.mcpb`.
- **Keep `~/.config/genealogy-beta/env`.** A new `FS_TOKEN_ENC_KEY` answers 401 to every user. A
  new `POSTGRES_PASSWORD` is refused by the initialised database. `make malachi-up` refuses
  blank secrets, and refuses to write a new file over a `DATA_DIR` that holds a stack.
- **Everything is under `DATA_DIR`,** `/home/data/genealogy-beta`: `postgres/`,
  `backups/` and `logs/`. `logs/tools/` holds the tool server's log, one file a UTC day: account
  ids, tool names and times. Backups sit on the same disk as the data and nothing runs them on a timer.

## First bring-up

The repository is public, so `git clone https://github.com/PioneerAIAcademy/cowork-genealogy.git`
works with no key. Whoever deploys does the first clone, in a folder of their own on the root
disk. The host needs bash, curl, git, make and docker, and nothing else.

```
make malachi-up EDGE=off
make malachi-check EDGE=off PUBLIC=1 REACH=1
make malachi-up
make malachi-check PUBLIC=1
```

| Step | What it proves |
|---|---|
| `malachi-up EDGE=off` | The first run writes the env file. Everything but the edge starts, and port 8006 stays free. |
| `malachi-check EDGE=off PUBLIC=1 REACH=1` | The tiers are healthy, `/wiki` and `/pop-stats` answer 200 and the root slot answers 502, and the tools container reaches both sidecars. |
| `malachi-up` | The edge starts once web and tools are healthy. |
| `malachi-check PUBLIC=1` | `/wiki` and `/pop-stats` still answer 200, the slot answers 200, and every route check passes against the public name. |

`PUBLIC=1` runs on `malachi`, where that name may resolve to the tailnet, so it does not prove
Funnel. Only a request from a machine off the tailnet does.

`tools` reaches the sidecars through Funnel, because they bind host loopback. It names public
resolvers in `compose.yml` for that: the host's resolver answers with the tailnet address, whose
listener refuses a container. If `REACH=1` fails with `ECONNREFUSED`, look there first. A plain
`malachi-check` does not run `REACH=1`, so `tests/test_malachi_stack.py` pins the setting.

Another process may hold port 8006 for a while, such as a probe. `EDGE=off` on `malachi-up` stops
the edge and leaves everything else running. `malachi-check` fails while the edge is stopped
unless it is given `EDGE=off`, and `scripts/tailscale-services.sh check` fails while the other
process holds the port, because that process is public.

`compose.yml` sets the tool server's `WEB_PUBLIC_URL` from `PUBLIC_URL`, so the issuer and the
links the tools offer cannot differ. It sets `OAUTH_ISSUER` from `PUBLIC_URL` on both tiers: on
the web tier that turns on Claude's sign-in (`/authorize`, `/connect`, `/token`), and
`malachi-check` fails unless both tiers print the same issuer.

Signing out at the web tier ends that user's connector tokens, so Claude asks them to reconnect.

## Day to day

| Target | What it does |
|---|---|
| `make malachi-check` | Health, routes, the deployed sha and disk, then tool calls signed in as `CHECK_EMAIL`. `BASE_URL=` points it elsewhere. |
| `make malachi-logs SERVICE=web` | The last 200 lines. `TAIL=`, and `FOLLOW=1` to follow. |
| `make malachi-tree-usage` | How many research sessions called `user_tree_save` or `user_tree_note`, for each of the last `DAYS` (7, up to 14) UTC days and in total. See below. |
| `make malachi-deploy REF=<sha>` | Fetch, check out detached, `malachi-up`, `malachi-check`. Needs a clean tree and a sha, not a branch name. |
| `make malachi-backup` | `pg_dump` to `DATA_DIR/backups/<UTC>/`, with the stack up. Keeps the newest `KEEP` (14). Under 14 needs `CONFIRM=yes`: pruning runs before any restore check. |
| `make malachi-restore-check` | Restores the newest backup into a scratch database, then checks its ledger. |
| `make beta-block-user ACCOUNT=` | Blocks one user: their cookie and their connector token are refused from the next request. |
| `make beta-delete-user ACCOUNT= CODE=` | Checks the deletion code, then prints the account and the rows that would be deleted. `CONFIRM=yes` deletes. See below. |
| `make malachi-prune` | Removes this stack's superseded images, and build cache older than a week. Build cache has no owner, so that half reaches everyone on the host. |
| `make malachi-down` | Stops the stack and keeps the data. |

**Signed-in tool calls.** Everything else `make malachi-check` does stops at the door, so a build can pass it and still fail every signed-in call. Set `CHECK_EMAIL` in the env file to a user who has connected from Claude once. The check then writes a two-minute connector token for them, calls `auth_status` and then `convert_calendar` (a tool that runs with no FamilySearch call) on the tool server with it, and deletes it. It also fails unless the build id `auth_status` reports names the deployed commit: the tool server's image is told its commit when it is built, and reports `<version>+<date>.<sha>`, with `.dirty` when the clone had uncommitted changes. `make malachi-deploy` ends with the check, so every deploy runs these calls. Blank, it prints `skip`. It runs no search, ranking or page read: each needs a FamilySearch session, which only the user can renew. Run one ranked record search in Claude after a deploy for those.

**Who saves to the AI Research tree.** `make malachi-tree-usage` saves the tool server's log, then counts
every saved line. A session is one user's tool calls with no gap over 30 minutes, because the log names no
conversation, and it is a research session when it searched or read a record, a person or an image. It
belongs to the UTC day of its first call. The log shows that a save was called, not that it succeeded. The
window includes today, so for seven full days run `DAYS=8` and leave out today's row.

The log is saved under `DATA_DIR/logs/tools/` by `malachi-up` (so by every deploy), `malachi-down` and
`malachi-tree-usage`. `malachi-up` saves it before it builds, so calls made while the images build are lost.
Each of those also deletes the files last written 14 days ago or more; nothing does it on a timer. A failed
save prints a line and never stops a deploy.

**Roll back** with `make malachi-deploy REF=<previous sha>`. A migration is not undone. An older
build runs on a newer schema unless a newer migration dropped something the older build reads:
then roll back by restoring the backup taken before the deploy (below), on the older build. A build from
before `malachi-tree-usage` saves no log when it is deployed: run `make malachi-tree-usage` first.

**A deploy** recreates web and tools, so the edge answers 502 for a few seconds. The edge itself
restarts only when `nginx.conf` changes.

**After a reboot** Docker restarts the containers in no fixed order. The edge answers 502 until
web and tools are up.

**Memory and disk.** `malachi-up` refuses under 4 GB of free memory, because a build shares this
host with `wiki-query-api` and `pop-stats-api`. `MIN_FREE_MEM_GB=` overrides it. `malachi-up` and
`malachi-check` want 10 GB free on Docker's root (`MIN_DOCKER_FREE_GB=`), and `malachi-up` checks
before it builds. `malachi-check` and `malachi-backup` want 20 GB free on `DATA_DIR`
(`MIN_FREE_GB=`).

**Docker's root.** Each `malachi-up` removes the images it replaced, and only this stack's. Build
cache keeps growing until `make malachi-prune`, which is what to run when `malachi-up` refuses.

## Deleting a user

A user asks by quoting their account id and deletion code, both on the web tier's page once
they sign in there.

```
make beta-delete-user ACCOUNT=usr_... CODE=...
make beta-delete-user ACCOUNT=usr_... CODE=... CONFIRM=yes
```

The first run checks the code and deletes nothing: compare what it prints with the request. The
second deletes the user's row, which deletes their FamilySearch token, connector tokens and
authorization codes with it. A wrong code changes nothing, and nothing prints the code.

Backups taken before the delete still hold the user's data until they are pruned. Saved log lines keep
the deleted account's id until their file is deleted: at the first deploy, `malachi-down` or
`malachi-tree-usage` 14 days after it was last written. Connecting
from Claude again creates a new, empty account.

## Restoring after a loss

The env file must be the one the backup was taken under.

```
make malachi-wipe CONFIRM=yes
make malachi-restore CONFIRM=yes BACKUP=<folder under DATA_DIR/backups>
make malachi-up
make malachi-check
```

`malachi-wipe` deletes `postgres/` and keeps `backups/`, `logs/` and the env file.
`malachi-restore` refuses a database that holds tables, and takes the newest backup with no
`BACKUP=`. `malachi-up` re-creates the role's grants, which a restore leaves out.

## Rehearsing

`make malachi-rehearsal` runs on a developer's Mac or Linux machine from a clean tree. It clones the branch, runs
every target but `malachi-prune` against a real stack on port 18006, and removes everything. No CI job brings the stack
up, so this is the only end-to-end proof. It reaches nothing outside the machine, so `PUBLIC=1` and a
successful `REACH=1` are proved only on `malachi`.

Under Colima, which shares only your home folder with Docker, set `TMPDIR` to a folder under it:
`mkdir -p ~/.cache/malachi-rehearsal && TMPDIR=~/.cache/malachi-rehearsal make malachi-rehearsal`.
Otherwise `migrate` exits 1 at the first bring-up.
Docker also needs the `buildx` plugin (`brew install docker-buildx`): without it, step 13 finds the
superseded web image still there.
