"""Session REST. session == project == sandbox, 1:1. The landing-screen list,
plus create / resume / delete. Creating a session provisions a sandbox via the
SandboxProvider and records the user→sandbox map in `projects`.
"""
from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, Response, UploadFile
from pydantic import BaseModel
from sqlalchemy import update
from sqlmodel import Session, select

from . import agent_secrets, fs_oauth
from .agent.main_thread import load_main_thread
from .auth import fresh_fs_token, get_current_user
from .config import REPO_ROOT, get_settings
from .db import get_session
from .models import FamilySearchToken, Project, User, utcnow
from .sandbox import SandboxProvider, SandboxSpec
from .sandbox.base import PROJECT_DIR, SANDBOX_WS_PORT
from .ws_token import mint_token
from .seed import seed_sample_project

logger = logging.getLogger(__name__)

_RUNNING_TIMEOUT_S = 3600

# Sidecar log ids are filenames; constrain them so a crafted id can't escape the
# results dir (the validate_research_schema path-traversal concern, spec §13).
_LOG_ID_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
# Persisted source scans: images/<sanitized-key>.jpg (engine image-store.ts).
# Rejects subdirectories, traversal, and any other extension.
_IMAGE_REF_RE = re.compile(r"^images/[A-Za-z0-9._-]+\.jpg$")
# Researcher uploads land in <project>/uploads/ — inside the project folder, so
# the agent reads them with a relative path and they ride along in a feedback
# bundle. The name is taken as a basename and cleaned; no subdirectories.
_UPLOAD_DIR = "uploads"
_UPLOAD_MAX_BYTES = 25 * 1024 * 1024


# Copied as safe_upload_name in apps/server/proto/web/project_blobs.py, not imported:
# the web bundle has no `app` package. Keep the two in step.
def _clean_upload_name(raw: str | None) -> str | None:
    name = (raw or "").replace("\\", "/").split("/")[-1].strip()
    if not name or name.startswith(".") or ".." in name:
        return None
    name = re.sub(r"[^A-Za-z0-9._ -]", "_", name)
    if len(name) > 120:
        stem, ext = os.path.splitext(name)
        if len(ext) <= 20:
            name = stem[:120 - len(ext)].rstrip(" .") + ext
        else:
            name = name[:120].rstrip(" .")
    if re.search(r"[A-Za-z0-9]", name) is None:
        return None
    return name


router = APIRouter(prefix="/api/sessions", tags=["sessions"])


def get_provider(request: Request) -> SandboxProvider:
    return request.app.state.provider


class ProjectOut(BaseModel):
    id: str
    title: str
    model: str
    status: str
    sandbox_id: str
    agent_session_id: str | None
    created: datetime
    updated: datetime
    last_active: datetime
    continuable: bool

    @classmethod
    def of(cls, p: Project) -> "ProjectOut":
        return cls(
            id=p.id, title=p.title, model=p.model, status=p.status,
            sandbox_id=p.sandbox_id, agent_session_id=p.agent_session_id,
            created=p.created, updated=p.updated, last_active=p.last_active,
            continuable=_continuable(p),
        )


class CreateSessionBody(BaseModel):
    title: str | None = None
    # Seed a ready-made sample project so the viewer renders immediately
    # (useful before the agent path is wired / for demoing the viewer).
    sample: bool = False


class PatchSessionBody(BaseModel):
    title: str | None = None
    title_if_default: str | None = None


# A sandbox keeps running the agent code it was created with, so an old one
# drifts from the current control plane (issue #3406). Lead ruling 2026-10-13:
# past this age a session can be read but not continued. "Read" includes its
# chat: /connect hands an old session a read-only connection that replays the
# transcript, and the client shows no composer. Reading resumes the sandbox, so
# the credential proxy refuses the session's calls too (`anthropic_proxy`).
SESSION_MAX_AGE = timedelta(hours=72)

_EXPIRED_DETAIL = (
    "This session is more than 72 hours old and can't be continued. "
    "Start a new session."
)


def _continuable(project: Project) -> bool:
    created = project.created
    # SQLite reads DateTime(timezone=True) back naive; Postgres keeps tzinfo.
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return utcnow() - created < SESSION_MAX_AGE


def _owned(session: Session, user: User, session_id: str) -> Project:
    project = session.get(Project, session_id)
    if project is None or project.user_id != user.id:
        raise HTTPException(status_code=404, detail="Session not found")
    return project


_DEFAULT_TITLE = "New research session"
_TITLE_MAX_CHARS = 120


def _normalize_title(title: str) -> str:
    title = title.strip()
    if not title:
        raise HTTPException(status_code=400, detail="A session name can't be blank.")
    return title[:_TITLE_MAX_CHARS].strip()


def _set_title_if_default(session: Session, project: Project, title: str) -> None:
    session.exec(
        update(Project)
        .where(Project.id == project.id, Project.title == _DEFAULT_TITLE)
        .values(title=title, updated=utcnow())
    )
    session.commit()
    session.refresh(project)


def _derive_title_from_objective(objective: str | None) -> str | None:
    """A concise, Claude-style session title from the agent's research objective.
    Genealogy objectives lead with the subject clause ("Identify the parents of
    Mary Sullivan, born ca. 1860 …"), so take the text before the first comma,
    then cap at a word boundary."""
    if not objective:
        return None
    head = objective.strip().split(",", 1)[0].strip()
    if not head:
        return None
    if len(head) > 60:
        head = head[:60].rsplit(" ", 1)[0].rstrip() + "…"
    return head


def _maybe_backfill_title(session: Session, project: Project, research: object) -> None:
    """Fallback session naming for a still-default session. The browser relays
    the agent-written project.title live (the primary path); this backstops the
    cases with no browser relaying — a tab closed before the agent named the
    project, or a session resumed elsewhere. Prefer the agent's title; derive
    from the objective only for legacy projects without one. One-time,
    persisted — keeps the list from being a wall of 'New research session'."""
    if project.title != _DEFAULT_TITLE or not isinstance(research, dict):
        return
    proj = research.get("project") if isinstance(research.get("project"), dict) else {}
    title = proj.get("title") or _derive_title_from_objective(proj.get("objective"))
    if title and title != project.title:
        _set_title_if_default(session, project, title)


async def push_token_to_live_sandboxes(
    session: Session,
    user_id: str,
    access_token: str,
    expires_at: datetime,
    provider: SandboxProvider,
    exclude_sandbox_id: str | None = None,
) -> None:
    """Push a refreshed access token to every recently-active sandbox the user
    has, excluding the one that triggered the refresh (it already got its token
    from sync_fs_token).

    "Recently active" means last_active within _RUNNING_TIMEOUT_S. Sandboxes
    outside that window are paused/dead and will get a fresh token on their next
    /connect via sync_fs_token.

    Uses provider.get() -- not resume() -- so the running timeout is not
    extended; only resume() calls set_timeout(). A paused target wakes either
    way: _connect() calls connect(), which auto-resumes, only on a cache miss,
    and on a cached handle the token write is itself inbound traffic, which
    auto_resume answers. The last_active filter means targeted sandboxes are
    likely still running, so the auto-resume is a no-op in practice.

    Failures are swallowed and logged per sandbox: a failed push to one sandbox
    must not break the connecting sandbox's /connect."""
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=_RUNNING_TIMEOUT_S)
    projects = session.exec(
        select(Project).where(
            Project.user_id == user_id,
            Project.status == "active",
            Project.last_active >= cutoff,
        )
    ).all()
    for project in projects:
        if project.sandbox_id == exclude_sandbox_id:
            continue
        try:
            sb = await provider.get(project.sandbox_id)
            await fs_oauth.write_tokens(sb, access_token, expires_at)
        except Exception:
            logger.warning(
                "push_token_to_live_sandboxes: failed for sandbox %s (project %s), skipping",
                project.sandbox_id, project.id, exc_info=True,
            )


async def sync_fs_token(
    session: Session, user: User, sandbox, provider: SandboxProvider | None = None,
) -> str:
    """Refresh the user's FamilySearch grant if needed and (re-)inject it into
    `sandbox`. Returns the state the client renders: `ok` | `expired` | `none`.

    **Why on every connect and not just at create.** FS caps a grant at 8h idle
    / 24h absolute, so the token baked in at sandbox-create is dead by the next
    day. Re-injecting here is also the only path by which a *fresh* front-door
    login reaches a sandbox that already exists -- which is what makes the
    "Reconnect FamilySearch" banner actually able to fix anything.

    `none` (the user never had a grant -- dev-login / mock mode) is deliberately
    distinct from `expired`: only the latter is worth interrupting someone over.

    On `expired` the sandbox's own tokens.json is left ALONE rather than
    cleared. The sandbox holds only an access token (no refresh token -- the
    control plane is the sole refresh owner, issue #2887), so clearing it gives
    the sandbox nothing; the user must reconnect via the web app.

    When `provider` is given and a refresh happened, the new token is pushed to
    every other recently-active sandbox the user has (step 3 of issue #2887)."""
    existing = session.get(FamilySearchToken, user.id)
    if existing is None:
        return "none"
    old_access = existing.access_token
    row = await fresh_fs_token(session, user.id)
    if row is None:
        return "expired"
    await fs_oauth.write_tokens(sandbox, row.access_token, row.expires_at)
    # If a refresh happened, push the new token to every other live sandbox.
    if provider is not None and row.access_token != old_access:
        await push_token_to_live_sandboxes(
            session, user.id, row.access_token, row.expires_at,
            provider, exclude_sandbox_id=sandbox.id,
        )
    return "ok"


async def create_project(
    *,
    session: Session,
    provider: SandboxProvider,
    user: User,
    title: str | None = None,
    sample: bool = False,
) -> Project:
    """Provision a sandbox + record the user→sandbox map. Used by the browser
    `create_session` route.
    """
    import uuid

    settings = get_settings()
    model = load_main_thread(REPO_ROOT / "packages" / "engine" / "old-stack-runtime").model
    sandbox = await provider.create(
        SandboxSpec(template=settings.e2b_template, labels={"user_id": user.id}, model=model)
    )
    # Inject the FamilySearch token so the in-sandbox MCP is authenticated without an
    # interactive login (which it cannot run). The source is the user's row,
    # persisted at FS app login (the front door). The offline/dev-login
    # (mock-agent) path has none and needs none — mock mode never reads it.
    # Refreshes first if the stored grant is stale — creating a session hours
    # after signing in must not hand the sandbox an already-dead token.
    await sync_fs_token(session, user, sandbox, provider=provider)
    # Provision the sandbox's ~/.familysearch-mcp/config.json. `hosted` tells the
    # in-sandbox MCP it is running in the VM, where the desktop `login` tool's
    # loopback OAuth flow can never complete — see fs_oauth.hosted_config().
    # Always written (not just when a key exists), because that marker is what
    # keeps the login tool from claiming a browser tab opened on a headless VM.
    await fs_oauth.merge_config(
        sandbox,
        fs_oauth.hosted_config_for(settings),
    )
    # The Anthropic key the Agent SDK runs on. Written here AND on every connect
    # (the env copy injected at create() can never be updated afterwards, so it
    # goes stale the moment the key is rotated). See app/agent_secrets.py.
    await agent_secrets.write_secrets(sandbox)
    if sample:
        await seed_sample_project(sandbox)

    project = Project(
        id="prj_" + uuid.uuid4().hex[:16],
        user_id=user.id,
        sandbox_id=sandbox.id,
        title=title or ("Sample research project" if sample else "New research session"),
        model=model,
    )
    session.add(project)
    session.commit()
    session.refresh(project)
    return project


@router.get("", response_model=list[ProjectOut])
def list_sessions(
    user: User = Depends(get_current_user), session: Session = Depends(get_session)
) -> list[ProjectOut]:
    # Titles are kept current by the client relay (browser → patchSession the
    # moment the agent names the project) with a free backfill in /state as a
    # fallback, so the list just reads the DB — no per-row sandbox reads here.
    rows = session.exec(
        select(Project).where(Project.user_id == user.id, Project.status == "active")
        .order_by(Project.last_active.desc())
    ).all()
    return [ProjectOut.of(p) for p in rows]


@router.post("", response_model=ProjectOut)
async def create_session(
    body: CreateSessionBody,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> ProjectOut:
    project = await create_project(
        session=session, provider=provider, user=user,
        title=body.title, sample=body.sample,
    )
    return ProjectOut.of(project)


@router.get("/{session_id}", response_model=ProjectOut)
def get_session_detail(
    session_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ProjectOut:
    return ProjectOut.of(_owned(session, user, session_id))


@router.patch("/{session_id}", response_model=ProjectOut)
def patch_session(
    session_id: str,
    body: PatchSessionBody,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> ProjectOut:
    project = _owned(session, user, session_id)
    title = body.title if body.title is not None else body.title_if_default
    if title is not None:
        title = _normalize_title(title)
    if body.title is None and title is not None:
        _set_title_if_default(session, project, title)
    else:
        if title is not None:
            project.title = title
        project.updated = utcnow()
        session.add(project)
        session.commit()
        session.refresh(project)
    return ProjectOut.of(project)


@router.post("/{session_id}/resume", response_model=ProjectOut)
async def resume_session(
    session_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> ProjectOut:
    project = _owned(session, user, session_id)
    await provider.resume(project.sandbox_id)
    project.last_active = utcnow()
    session.add(project)
    session.commit()
    session.refresh(project)
    return ProjectOut.of(project)


def _safe_parse(raw: str | None):
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


@router.get("/{session_id}/state")
async def session_state(
    session_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> dict:
    """Viewer hydration: the current project snapshot (research + gedcomx +
    sidecar pointers). Served from the sandbox FS; available whenever the
    session resumes."""
    project = _owned(session, user, session_id)
    sandbox = await provider.resume(project.sandbox_id)
    snap = await sandbox.read_project_snapshot()
    research = _safe_parse(snap["research"])
    _maybe_backfill_title(session, project, research)  # name the session from its objective
    return {
        "label": project.title,
        "research": research,
        "gedcomx": _safe_parse(snap["gedcomx"]),
        "sidecars": snap["sidecars"],
    }


@router.get("/{session_id}/sidecar/{log_id}")
async def session_sidecar(
    session_id: str,
    log_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> dict:
    if not _LOG_ID_RE.match(log_id) or ".." in log_id:
        raise HTTPException(status_code=400, detail="Invalid sidecar id")
    project = _owned(session, user, session_id)
    sandbox = await provider.get(project.sandbox_id)
    path = f"{PROJECT_DIR}/results/{log_id}.json"
    raw = await sandbox.read_file(path)
    if raw is None:
        raise HTTPException(status_code=404, detail="Sidecar not found")
    mtime = await sandbox.file_mtime(path) or 0
    return {"raw": raw.decode("utf-8"), "mtime": mtime}


@router.get("/{session_id}/image")
async def session_image(
    session_id: str,
    filename: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> Response:
    """Serve a persisted source page scan (images/<key>.jpg) from the session's
    sandbox project folder, so the web viewer can show it beside a transcription
    (§8.5). `filename` is validated to the images/<key>.jpg shape — no traversal,
    no other path — mirroring the engine + Electron readers."""
    if not _IMAGE_REF_RE.match(filename) or ".." in filename:
        raise HTTPException(status_code=400, detail="Invalid image filename")
    project = _owned(session, user, session_id)
    sandbox = await provider.get(project.sandbox_id)
    raw = await sandbox.read_file(f"{PROJECT_DIR}/{filename}")
    if raw is None:
        raise HTTPException(status_code=404, detail="Image not found")
    return Response(content=raw, media_type="image/jpeg")


@router.post("/{session_id}/files")
async def upload_session_file(
    session_id: str,
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> dict:
    """Write a researcher-supplied document/image into <project>/uploads/.

    This is the only way bytes get into a session. The FamilySearch tools reach
    FS-hosted record images, but a scan from another site, a county PDF, or a
    photo of a family bible has no path in without it — the researcher could
    only describe it. The agent reads the result with a relative path
    ("uploads/<name>"), and because it lives in the project folder it is also
    captured in any feedback bundle.
    """
    project = _owned(session, user, session_id)

    # Basename only: a client-supplied name may carry a path (some browsers send
    # one for directory uploads) and must never steer the write.
    name = _clean_upload_name(file.filename)
    if name is None:
        raise HTTPException(
            status_code=400,
            detail="Invalid filename: it is empty, starts with a dot, contains '..', or has no letters or digits.",
        )

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="That file is empty.")
    if len(data) > _UPLOAD_MAX_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"That file is larger than the {_UPLOAD_MAX_BYTES // (1024 * 1024)} MB limit.",
        )

    sandbox = await provider.resume(project.sandbox_id)
    rel = f"{_UPLOAD_DIR}/{name}"
    await sandbox.write_file(f"{PROJECT_DIR}/{rel}", data)
    return {"path": rel, "sizeBytes": len(data)}


@router.get("/{session_id}/logs")
async def session_logs(
    session_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> dict:
    """Debug: tail the in-sandbox logs. /tmp/ws.log = WS server lifecycle (spawn,
    client connect/disconnect, agent exit + code); /tmp/agent.log = agent_runner
    stderr / tracebacks. Last ~20 KB each. Empty under the local_ws backend."""
    project = _owned(session, user, session_id)
    sandbox = await provider.get(project.sandbox_id)
    out: dict[str, str] = {}
    for name, p in (("ws", "/tmp/ws.log"), ("agent", "/tmp/agent.log")):
        raw = await sandbox.read_file(p)
        out[name] = raw.decode("utf-8", "replace")[-20000:] if raw else ""
    return out


@router.post("/{session_id}/connect")
async def connect_session(
    session_id: str,
    read_only: bool = Query(False, alias="readOnly"),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> dict:
    """Make a session live + tell the client how to reach it: resume the sandbox,
    start/expose its in-sandbox WS server, and mint a per-sandbox handshake token.
    The browser then connects ONE WSS directly to the sandbox — control plane out
    of the streaming path. Identical for both providers (E2B microVM / local
    subprocess); each returns its own wss:// or ws:// URL.

    A session past SESSION_MAX_AGE gets a read-only connection when the client
    asks for one (`readOnly=true`): the sandbox replays its chat, and the client
    hides the composer. A client that does not ask, one loaded before read-only
    existed, still gets the 410 and has no composer to hide."""
    project = _owned(session, user, session_id)
    continuable = _continuable(project)
    # Refuse before resume, so this call does not wake the sandbox.
    if not continuable and not read_only:
        raise HTTPException(status_code=410, detail=_EXPIRED_DETAIL)
    sandbox = await provider.resume(project.sandbox_id)
    if not continuable:
        # No secrets, config or FamilySearch grant, and last_active stays where
        # the work ended. The sandbox still holds its earlier secrets; the
        # credential proxy refuses its calls (`anthropic_proxy`).
        conn = await sandbox.expose_port(SANDBOX_WS_PORT)
        return {
            "wssUrl": conn.url,
            "token": mint_token(project.sandbox_id),
            "readOnly": True,
            "message": _EXPIRED_DETAIL,
        }
    # Refresh the operator secrets BEFORE the agent can be handed a turn, so a
    # rotated Anthropic key reaches sandboxes created under the old one.
    await agent_secrets.write_secrets(sandbox)
    # Same reasoning for the engine's config document: sandboxes are persistent,
    # so a create-time-only write leaves every existing session on whatever the
    # sidecar URLs and OpenRouter key were then. merge_config, not write_config —
    # the file may carry keys the control plane does not own (openRouterModel).
    settings = get_settings()
    await fs_oauth.merge_config(
        sandbox,
        fs_oauth.hosted_config_for(settings),
    )
    # Same reasoning for the user's FamilySearch grant, which expires far faster
    # (24h absolute) than the 30-day app session cookie — so the app looks
    # signed in long after FamilySearch has stopped answering. `familysearch`
    # tells the client whether to show the "Reconnect" banner. Every reconnect
    # lands here (WsSessionConnection re-fetches credentials per attempt), which
    # is what makes a tab left open overnight recover on its own.
    fs_state = await sync_fs_token(session, user, sandbox, provider=provider)
    conn = await sandbox.expose_port(SANDBOX_WS_PORT)
    token = mint_token(project.sandbox_id)
    project.last_active = utcnow()
    session.add(project)
    session.commit()
    return {"wssUrl": conn.url, "token": token, "familysearch": fs_state}


@router.delete("/{session_id}")
async def delete_session(
    session_id: str,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
    provider: SandboxProvider = Depends(get_provider),
) -> dict:
    project = _owned(session, user, session_id)
    await provider.delete(project.sandbox_id)
    session.delete(project)
    session.commit()
    return {"ok": True}
