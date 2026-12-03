# The malachi stack

The remote MCP server on `malachi`: the web tier with the chat off, the tool server, Postgres,
MinIO and an nginx edge. There is no worker, queue or shim.

| File | What it is |
|---|---|
| `compose.yml` | The seven services. Only `edge` publishes, on `127.0.0.1:8006`. |
| `nginx.conf` | The edge's routing and logs. |
| `env.template` | The settings, with blank secrets. |
| `malachi.sh` | What the `make malachi-*` targets run. |
| `dml_role.py` | Creates the role web and tools connect as. Runs in the `migrate` one-shot. |
| `project_export.py` | `make malachi-export`. Runs in the web image. |
| `openrouter_seed.py` | `make malachi-openrouter`. Runs in the web image. |
| `signed_in_check.py` | The signed-in tool calls at the end of `make malachi-check`. Runs in the web image. |
| `user_admin.py` | `make beta-block-user` and `make beta-delete-user`. Runs in the web image. |
| `rehearsal.sh` | `make malachi-rehearsal`: all of this on a Mac, under its own name. |

`tests/test_malachi_stack.py`, `tests/test_malachi_role_pg.py` and
`tests/test_malachi_user_admin_pg.py` pin the rules.

## What matters on this host

- **Port 8006 is public the moment anything binds it.** Funnel serves it at the host root. Bring
  the stack up with `EDGE=off` first, and start the edge last.
- **Never run `make proto-up`, `tailscale serve reset` or `tailscale funnel --https=443 off`
  here, and do not reboot.** `/wiki` and `/pop-stats` are production ingress for every installed
  `.mcpb`.
- **Keep `~/.config/genealogy-beta/env`.** A new `FS_TOKEN_ENC_KEY` answers 401 to every user. A
  new `POSTGRES_PASSWORD` is refused by the initialised database. `make malachi-up` refuses
  blank secrets, and refuses to write a new file over a `DATA_DIR` that holds a stack.
- **Everything is under `DATA_DIR`,** `/home/data/genealogy-beta`: `postgres/`, `minio/`,
  `backups/`, `exports/`, `logs/`, `monitor/`. Backups sit on the same disk as the data and nothing runs them on a
  timer.

## First bring-up

The repository is public, so `git clone https://github.com/PioneerAIAcademy/cowork-genealogy.git`
works with no key. Whoever deploys does the first clone, in a folder of their own on the root
disk. The host needs bash, curl, git, make and docker, and nothing else.

```
ALLOWED_EMAILS=you@example.com make malachi-up EDGE=off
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

Keep `UPLOADS_ENABLED=false` in the env file until a page serves the upload link
`project_context` offers. It sets both tiers, and `make malachi-up` applies a change.

OpenRouter linking is off and stays off in `compose.yml`, so nobody can transcribe until they are
seeded. Put the key in `OPENROUTER_SEED_KEY` in the env file. Then either:

- **Seed everyone as they connect.** Set `OPENROUTER_SEED_AT_CONNECT=true` in the env file and run
  `make malachi-up`. From then on, a user the connector's consent creates gets the key on their
  row, so they can read images from their first conversation. It is off by default, the lead
  turns it on, and `make malachi-up` refuses to start the web tier with it on and no key.
- **Seed one person.** Have them connect from Claude once, then run
  `make malachi-openrouter EMAIL=`. Anyone who connected before seeding was turned on needs this.

Only a new row is seeded. An existing user's key is never written at sign-in.

## Day to day

| Target | What it does |
|---|---|
| `make malachi-check` | Health, routes, the deployed sha and disk, then tool calls signed in as `CHECK_EMAIL`. `BASE_URL=` points it elsewhere. |
| `make malachi-logs SERVICE=web` | The last 200 lines. `TAIL=`, and `FOLLOW=1` to follow. |
| `make malachi-deploy REF=<sha>` | Fetch, check out detached, `malachi-up`, `malachi-check`. Needs a clean tree and a sha, not a branch name. |
| `make malachi-backup` | `pg_dump` and a mirror of MinIO to `DATA_DIR/backups/<UTC>/`, with the stack up. Keeps the newest `KEEP` (14), each a full copy. Under 14 needs `CONFIRM=yes`: pruning runs before any restore check. |
| `make malachi-restore-check` | Restores the newest backup into a scratch database, then checks the ledger and every blob against the mirror. |
| `make malachi-export EMAIL=` or `PROJECT=` | A project's files in `DATA_DIR/exports/<id>/`, what the web tier's download would give, with its `MISSING.txt`. |
| `make malachi-openrouter EMAIL=` | Encrypts the env file's `OPENROUTER_SEED_KEY` onto that user's row. They must have connected from Claude once. Not needed for users who connect while `OPENROUTER_SEED_AT_CONNECT` is `true`. |
| `make beta-block-user ACCOUNT=` | Blocks one user: their cookie and their connector token are refused from the next request. |
| `make beta-delete-user ACCOUNT= CODE=` | Checks the deletion code, then prints the account, its projects and what would be deleted. `CONFIRM=yes` deletes. See below. |
| `make malachi-prune` | Removes this stack's superseded images, and build cache older than a week. Build cache has no owner, so that half reaches everyone on the host. |
| `make malachi-down` | Stops the stack and keeps the data. |
| `make malachi-watch` | One watch tick, by hand. See "Watching it". |

**Signed-in tool calls.** Everything else `make malachi-check` does stops at the door, so a build can pass it and still fail every signed-in call. Set `CHECK_EMAIL` in the env file to a user who has connected from Claude once. The check then writes a two-minute connector token for them, calls `project_list`, `auth_status` and `project_context` on the tool server with it, and deletes it. It also fails unless the build id `auth_status` reports names the deployed commit: the tool server's image is told its commit when it is built, and reports `<version>+<date>.<sha>`, with `.dirty` when the clone had uncommitted changes. `make malachi-deploy` ends with the check, so every deploy runs these calls. Blank, it prints `skip`. It runs no search, ranking or page read: each needs a FamilySearch session, which only the user can renew, and each writes to a project. Run one ranked record search in Claude after a deploy for those.

**Roll back** with `make malachi-deploy REF=<previous sha>`. A migration is not undone, and an
older build is fine on a newer schema.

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

## Watching it

```
make malachi-watch-install
make malachi-watch-remove
```

`malachi-watch-install` runs `make malachi-watch PUBLIC=1` every five minutes from a systemd
**user** timer, as whoever installed it, from this clone. It is Linux only. A user timer stops at
logout unless the user lingers, and only root can turn that on, so the installer never does: with
no lingering it prints `sudo loginctl enable-linger <you>` and stops. Run that once and install
again. It is not a container because a container that runs the check would have to hold the Docker
socket, which is root on the host. `journalctl --user -u genealogy-beta-watch` shows each tick.

Each tick:

1. Copies new web and tools log lines to `DATA_DIR/logs/<service>/<UTC date>.log`.
2. Runs `malachi-check PUBLIC=1`, stopped after ten minutes.
3. Mails the env file's `ALERT_TO` on the **second** failing tick in a row, and once more on the
   first passing tick after that. One failing tick sends nothing, so a deploy that takes under five
   minutes is silent. A deploy that takes longer can send a pair.

A stopped `tools` is reported in about ten minutes. A hung check is cut off at ten minutes per
tick, so it is reported in up to about twenty. A tick that is stopped part-way, by the timer's
fifteen-minute limit or a reboot, still counts as failing.

**Mail.** Set `ALERT_SMTP_URL`, `ALERT_SMTP_USER`, `ALERT_SMTP_PASSWORD` and `ALERT_TO` in the env
file. `curl` sends with TLS required, and the password reaches it on stdin, never on a command
line. If any of the four is blank, or the send fails, the message goes to
`DATA_DIR/monitor/outbox/` and nothing is retried. Look there when the recovery mail says its
failing notice was not sent. Every email address in a message is replaced with `<email>`. The
state between ticks is `DATA_DIR/monitor/state`.

**Logs.** A deploy saves the old containers' lines after the build and just before it replaces
them. Lines written in the few seconds between, and the old containers' shutdown lines, are lost:
keeping them would mean stopping web and tools before the recreate, which makes every deploy's 502
longer. `malachi-down` and `malachi-wipe` stop web and tools first, so they lose nothing. Each line
keeps Docker's timestamp, and a line may be saved twice, never skipped. Files older than 14 days
are deleted. `malachi-logs` still reads the running containers only.

**After installing, check it on `malachi`:** with the env file's mail settings in place, stop
tools with `docker compose -p genealogy-beta stop tools`, and wait about ten minutes: one mail
arrives. Run `make malachi-up`: within five minutes a second mail says it passes again.

## Deleting a user

A user asks by quoting their account id and deletion code, both from the account menu.

```
make beta-delete-user ACCOUNT=usr_... CODE=...
make beta-delete-user ACCOUNT=usr_... CODE=... CONFIRM=yes
```

The first run checks the code and deletes nothing: compare what it prints with the request. The
second blocks the user, deletes the objects under each of their projects and their feedback
bundles, deletes every row in one transaction, then removes their folders under
`DATA_DIR/exports/`. A wrong code changes nothing, and nothing prints the code.

Backups taken before the delete still hold the user's data until they are pruned. Their email
stays on the allowlist, so connecting from Claude again creates a new, empty account.

## Restoring after a loss

The env file must be the one the backup was taken under.

```
make malachi-wipe CONFIRM=yes
make malachi-restore CONFIRM=yes BACKUP=<folder under DATA_DIR/backups>
make malachi-up
make malachi-check
```

`malachi-wipe` deletes `postgres/` and `minio/` and keeps `backups/`, `exports/`, `logs/` and the
env file.
`malachi-restore` refuses a database that holds tables, and takes the newest backup with no
`BACKUP=`. `malachi-up` re-creates the role's grants, which a restore leaves out.

## Rehearsing

`make malachi-rehearsal` runs on a developer's Mac from a clean tree. It clones the branch, runs
every target but `malachi-prune` against a real stack on port 18006, and removes everything. No CI job brings the stack
up, so this is the only end-to-end proof. It reaches nothing outside the Mac, so `PUBLIC=1` and a
successful `REACH=1` are proved only on `malachi`.
