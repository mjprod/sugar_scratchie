from __future__ import annotations

import os
import re
import shutil
import sys
import threading
import time
import uuid
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass, field
from io import TextIOBase
from pathlib import Path
from typing import Annotated, Callable, Literal
from urllib.parse import unquote

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.db.engine import get_engine, get_session, ping_db
from backend.auth.operator import OperatorAuthMiddleware, operator_secret_ok, provided_operator_secret
from backend.logging_config import configure_logging
from backend.middleware.request_timing import RequestTimingMiddleware
from backend.routers import auth as auth_router
from backend.routers import board as board_router
from backend.routers import card_plays as card_plays_router
from backend.routers import collection as collection_router
from backend.routers import dress_api as dress_api_router
from backend.routers import inbox as inbox_router
from backend.routers import me as me_router
from backend.routers import packs as packs_router
from backend.routers import promoter as promoter_router
from backend.routers import rewards as rewards_router
from backend.routers import store as store_router
from backend.routers import users_admin as users_admin_router
from backend.routers import wallet as wallet_router

from backend.cards_store import (
    ensure_cards_bootstrapped,
    create_card,
    delete_card,
    delete_card_motion_poster,
    delete_card_photo,
    delete_card_trailer,
    delete_card_trailer_poster,
    get_motion_play,
    list_cards,
    list_motion_shelf,
    reorder_model_cards,
    update_card,
    upload_card_motion_poster,
    upload_card_photo,
    upload_card_trailer,
    upload_card_trailer_poster,
)
from backend.cards import (
    CARD_PRICE_MAX,
    CardInfo,
    CardStatus,
    CreateCardRequest,
    PhotoInfo,
    PhotoScratchSlot,
    ReorderCardsRequest,
    UpdateCardRequest,
    approve_photo_scratch_bg,
    approve_photo_scratch_layer,
    backfill_card_hd_variants,
    compress_card,
    safe_card_id,
    delete_photo_scratch_layer,
    list_photo_scratch_slots,
    confirm_photo_scratch_slot_adjust,
    cutout_photo_scratch_slot,
    generate_photo_scratch_slot_mesh,
    match_photo_scratch_slot,
    publish_photo_scratch_game,
    read_photo_scratch_slot_symbols,
    reject_photo_scratch_bg,
    reject_photo_scratch_layer,
    set_photo_scratch_slot_price,
    set_photo_scratch_clothes_ref,
    set_photo_scratch_slot_prompt,
    strip_media_query,
    upload_photo_scratch_layer,
    use_photo_scratch_slot_layers_as_is,
    validate_photo_scratch_match_options,
    write_photo_scratch_slot_symbols,
    zoom_photo_scratch_slot,
)
from backend.collection import build_collection_catalog
from backend.services.model_gallery import (
    AddModelGalleryCoupleRequest,
    AddModelGalleryRequest,
    add_gallery_couple,
    add_gallery_image,
    delete_gallery_couple,
    delete_gallery_image,
    gallery_image_file,
    list_couples,
    list_gallery,
)
from backend.models_store import (
    CreateModelRequest,
    ModelInfo,
    UpdateModelRequest,
    create_model,
    delete_model,
    delete_model_flag_svg,
    delete_model_theme_avatar,
    delete_model_theme_movie_sticker,
    ensure_models_bootstrapped,
    get_model,
    list_models,
    model_exists,
    update_model,
    upload_model_avatar,
    upload_model_flag_svg,
    upload_model_poster,
    upload_model_profile_dress,
    upload_model_swipe_poster,
    upload_model_theme_avatar,
    upload_model_theme_movie_sticker,
    upload_model_theme_movie_sticker_poster,
    upload_model_video,
)
from backend.services.season_invites import (
    AddSeasonInfluencerRequest,
    SendSeasonInfluencerRequest,
    add_season_influencer,
    remove_season_influencer,
    preview_season_invite,
    respond_to_season_invite,
    season_roster,
    send_season_influencer,
)
from backend.theme_sessions_store import (
    CreateThemeSessionRequest,
    SetGroupSeasonsRequest,
    SetThemeSessionThemesRequest,
    SetThemeSessionWindowRequest,
    UpdateThemeSessionRequest,
    assign_group_seasons,
    create_theme_session,
    delete_season_poster,
    delete_theme_session,
    list_theme_sessions,
    running_season_acronym,
    running_theme_ids,
    set_theme_session_themes,
    set_theme_session_window,
    update_theme_session,
    upload_season_poster,
)
from backend.themes_store import (
    CreateThemeRequest,
    ReorderThemesRequest,
    UpdateThemeRequest,
    create_theme,
    delete_default_bgm,
    delete_theme,
    delete_theme_bgm,
    delete_theme_intro,
    delete_theme_movie_sticker,
    delete_theme_photo_sticker,
    delete_theme_poster,
    ensure_themes_bootstrapped,
    find_default_bgm,
    list_themes,
    reorder_themes,
    update_theme,
    upload_default_bgm,
    upload_theme_bgm,
    upload_theme_bubble,
    upload_theme_intro,
    upload_theme_movie_sticker,
    upload_theme_movie_sticker_poster,
    upload_theme_photo_sticker,
    upload_theme_poster,
)
from backend.services.theme_backgrounds import CreateThemeBackgroundRequest
from backend.generation_models_store import (
    CheckProviderModelRequest,
    CreateGenerationModelRequest,
    LookupProviderModelsRequest,
    UpdateGenerationModelRequest,
    adapter_payloads,
    check_provider_model,
    create_generation_model,
    delete_generation_model,
    ensure_generation_models_bootstrapped,
    list_generation_models,
    lookup_provider_models,
    update_generation_model,
)
from backend.photo_scratch_store import (
    CreatePhotoSetRequest,
    UpdatePhotoSetRequest,
    create_photo_set,
    delete_photo_set,
    ensure_photo_scratch_bootstrapped,
    get_photo_play,
    get_photo_set,
    list_photo_scratch_cards,
    list_photo_sets,
    list_photo_shelf,
    photo_sets_dir,
    published_slot_statuses,
    require_or_ensure_photo_set,
    require_photo_set,
    set_published_card_price,
    set_published_card_status,
    update_photo_set,
)
from backend.symbols_store import (
    CreateSymbolGroupRequest,
    RewriteSymbolJsonRequest,
    UpdateSymbolGroupRequest,
    UpdateSymbolRequest,
    create_symbol_group,
    delete_symbol_group,
    ensure_symbols_bootstrapped,
    list_symbol_groups,
    list_symbols,
    read_symbol_json,
    rewrite_symbol_json,
    set_default_symbol_group,
    update_symbol,
    update_symbol_group,
    upload_group_bubble,
    upload_symbol_lottie,
)
from backend.bubble_sounds import list_bubble_sounds, replace_bubble_sound
from backend.services.ai_provider import AiProvider, BackgroundVideoModel, DressVideoModel, SourceImageModel
from backend.services.grok import (
    edit_video,
    image_dress_flow as run_image_dress_flow,
    image_to_video as run_image_to_video,
    photo_scratch_variation_catalog,
    save_photo_scratch_variation_catalog,
)
from backend.services.garment_mask import generate_garment_mask as run_generate_garment_mask
from backend.services.mesh_symbols import (
    PHOTO_SYMBOL_POINT_COUNT,
    SYMBOL_POINT_COUNT,
    read_symbol_points,
    write_symbol_points,
)
from backend.services.mesh_tracking import default_mesh_device, generate_mesh as run_generate_mesh
from backend.services.mesh_tune import MeshTuneOptions, build_mesh_tracking_env, mesh_tune_from_dict
from backend.services.video_prep import BOOMERANG_DEFAULT_SECONDS
from backend.services.video_flow import (
    VideoFlowStep,
    STEP_ORDER,
    apply_boomerang_step,
    approve_flow_step,
    flow_state,
    import_dress_clip,
    import_manual_clips,
    import_picture_still,
    list_flows,
    patch_flow_draft_model,
    read_flow_draft,
    record_game_feedback,
    reject_flow_step,
    reset_boomerang_step,
    skip_boomerang_step,
    run_generate_photo_scratch_backgrounds,
    run_generate_photo_scratch_layer,
    run_generate_source_image,
    run_mesh_candidate_generation,
    run_video_flow_step,
    main_picture_workspace_path,
    save_flow_draft,
    validate_step_enqueue,
    video_flow as run_video_flow,
)


ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
CARDS_DIR = PUBLIC / "cards"
PHOTO_SETS_DIR = photo_sets_dir(ROOT)
MESH_DIR = PUBLIC / "mesh"
MODELS_DIR = PUBLIC / "models"
THEMES_DIR = PUBLIC / "themes"
SEASONS_DIR = PUBLIC / "seasons"
LOTTIES_DIR = PUBLIC / "lotties"
UPLOADS_DIR = ROOT / ".tmp" / "uploads"
PYTHON = ROOT / ".venv" / "bin" / "python"
PYTHON_CMD = str(PYTHON if PYTHON.exists() else Path(sys.executable))


def load_env_file(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text().splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line.removeprefix("export ").strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if not key or key in os.environ:
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        os.environ[key] = value


load_env_file(ROOT / ".env")
load_env_file(ROOT / "backend" / ".env")


def now() -> float:
    return round(time.time(), 3)


def workspace_path(value: str, *, must_exist: bool = False) -> Path:
    path = Path(strip_media_query(value))
    if not path.is_absolute():
        path = ROOT / path
    resolved = path.resolve()
    if ROOT not in resolved.parents and resolved != ROOT:
        raise HTTPException(status_code=400, detail=f"Path is outside the project: {value}")
    if must_exist and not resolved.exists():
        raise HTTPException(status_code=404, detail=f"Path not found: {value}")
    return resolved


def relative(path: Path) -> str:
    return path.resolve().relative_to(ROOT).as_posix()


class MeshInfo(BaseModel):
    file: str
    path: str
    source: str | None = None
    tracker: str | None = None
    generator: str | None = None
    frames: int | None = None
    cols: int | None = None
    rows: int | None = None
    size_bytes: int
    modified_at: float


class GenerateMeshRequest(BaseModel):
    input_video: str
    output_json: str
    tracker: Literal["cotracker", "bootstapir", "blend"] = "bootstapir"
    debug_overlay: bool = False
    compare_trackers: bool = False
    fps: float | None = Field(default=None, gt=0)
    grid_cols: int | None = Field(default=None, ge=2)
    grid_rows: int | None = Field(default=None, ge=2)
    loop_close: float | None = Field(default=None, ge=0)
    extra_driver_points: int | None = Field(default=None, ge=0)


class GrokEditRequest(BaseModel):
    video: str
    prompt: str = Field(min_length=1)
    out: str
    enhance: bool = False
    prepare_compatible: bool = True
    model: str = "grok-imagine-video"
    resolution: str = "720p"
    video_field: str = "video"


class ImageToVideoRequest(BaseModel):
    image: str
    prompt: str = Field(min_length=1)
    out: str = ".tmp/image-to-video.mp4"
    model: str = "grok-imagine-video-1.5"
    resolution: str = "720p"
    image_field: str = "image"
    endpoint: str = "/v1/videos/generations"


class ImageDressFlowRequest(BaseModel):
    image: str
    motion_prompt: str = Field(min_length=1)
    dress_prompt: str = Field(min_length=1)
    base_video_out: str = ".tmp/image-video-base.mp4"
    out: str = ".tmp/image-dress-video.mp4"
    enhance_dress_prompt: bool = True
    model: str = "grok-imagine-video-1.5"
    resolution: str = "720p"
    image_field: str = "image"
    video_field: str = "video"
    endpoint: str = "/v1/videos/generations"


class VideoFlowRequest(BaseModel):
    image: str = ""
    theme: str = ""
    background_motion_prompt: str = Field(min_length=1)
    foreground_motion_prompt: str = ""
    dress_prompt: str = Field(min_length=1)
    dress_reference_image: str = ""
    card_id: str = Field(min_length=1, max_length=64)
    card_label: str = Field(min_length=1, max_length=120)
    model_id: str = ""
    resolution: str = "720p"
    enhance_dress_prompt: bool = True
    tracker: Literal["cotracker", "bootstapir", "blend", "all"] = "all"
    write_webm: bool = False
    compress_preset: Literal["mobile", "hd", "master"] = "mobile"
    mesh_tune: MeshTuneOptions = Field(default_factory=MeshTuneOptions)
    model: str = "grok-imagine-video-1.5"
    image_field: str = "image"
    video_field: str = "video"
    endpoint: str = "/v1/videos/generations"
    source_mode: Literal["upload", "prompt", "face_swap"] = "upload"
    source_prompt: str = ""
    face_image: str = ""
    bikini_image: str = ""
    base_image: str = ""
    provider: AiProvider = "xai"
    image_model: SourceImageModel = "grok-imagine"
    background_video_model: BackgroundVideoModel = "grok-imagine"
    dress_video_model: DressVideoModel = "grok-imagine"
    picture_prompt: str = ""
    picture_prompts: list[str] = Field(default_factory=list)
    picture_variation_count: int = Field(default=3, ge=1, le=3)
    picture_compare_mode: Literal["prompts", "models"] = "prompts"
    picture_models: list[str] = Field(default_factory=list)
    overlap_prompt: str = ""
    overlap_prompt_enabled: bool = False


class GenerateSourceImageRequest(BaseModel):
    mode: Literal["prompt", "face_swap"]
    card_id: str = Field(min_length=1, max_length=64)
    prompt: str = ""
    face_image: str = ""
    base_image: str = ""
    aspect_ratio: str = "9:16"
    provider: AiProvider = "xai"
    image_model: SourceImageModel = "grok-imagine"


class VideoFlowStepRequest(VideoFlowRequest):
    step: VideoFlowStep
    force: bool = False


class VideoFlowStepAction(BaseModel):
    step: VideoFlowStep
    mesh_tracker: Literal["bootstapir", "cotracker", "blend"] | None = None
    picture_choice: int | None = Field(default=None, ge=1, le=3)


class VideoFlowFeedbackRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)


class VideoFlowBoomerangRequest(BaseModel):
    card_label: str = Field(min_length=1, max_length=120)
    seconds: float = Field(default=BOOMERANG_DEFAULT_SECONDS, ge=1, le=30)
    skip: bool = False


class VideoFlowBoomerangResetRequest(BaseModel):
    card_label: str = Field(default="", max_length=120)


class VideoFlowImportClipsRequest(BaseModel):
    background: str = Field(min_length=1)
    foreground: str = Field(min_length=1)
    card_label: str = Field(min_length=1, max_length=120)
    model_id: str = ""


class VideoFlowImportDressRequest(BaseModel):
    foreground: str = Field(min_length=1)


class VideoFlowImportPictureRequest(BaseModel):
    image: str = Field(min_length=1)


class MeshCandidateRequest(BaseModel):
    card_id: str = Field(min_length=1, max_length=64)
    card_label: str = Field(min_length=1, max_length=120)
    tracker: Literal["bootstapir", "cotracker", "blend"]
    mesh_tune: MeshTuneOptions = Field(default_factory=MeshTuneOptions)
    force: bool = False


class SymbolPointInput(BaseModel):
    u: float = Field(ge=0, le=1)
    v: float = Field(ge=0, le=1)


class SymbolPointsRequest(BaseModel):
    points: list[SymbolPointInput] = Field(min_length=SYMBOL_POINT_COUNT, max_length=SYMBOL_POINT_COUNT)


class CompressCardRequest(BaseModel):
    write_webm: bool = False
    compress_preset: Literal["mobile", "hd", "master"] = "mobile"


class UploadedFileInfo(BaseModel):
    path: str
    size_bytes: int


class SaveGarmentRequest(BaseModel):
    file: str
    garment: list[int]


class AutoGarmentMaskRequest(BaseModel):
    file: str
    union_existing: bool = False
    # Optional overrides — defaults live in garment_mask.py
    mask_source: Literal["garment", "body"] = "garment"
    threshold: float = Field(default=0.22, ge=0.05, le=0.9)
    pixel_dilate: int = Field(default=3, ge=0, le=8)
    grid_dilate: int = Field(default=3, ge=0, le=5)


def resolve_mesh_json_path(file: str) -> Path:
    """Resolve a mesh JSON for read/write — public/mesh, or work-dir compare candidates."""
    name = Path(file).name
    if not name.endswith(".json") or name == "index.json":
        raise HTTPException(status_code=400, detail=f"Invalid mesh file: {file}")

    if "/" in file.replace("\\", "/"):
        target = workspace_path(file, must_exist=True)
        if target.suffix != ".json":
            raise HTTPException(status_code=400, detail=f"Not a mesh JSON: {file}")
        return target

    published = MESH_DIR / name
    if published.exists():
        return published

    work_root = ROOT / ".tmp" / "video-flow"
    if work_root.exists():
        for work in work_root.iterdir():
            if not work.is_dir():
                continue
            candidate = work / name
            if candidate.exists():
                return candidate

    raise HTTPException(status_code=404, detail=f"Mesh not found: {name}")


@dataclass
class Job:
    id: str
    kind: str
    command: list[str]
    action: Callable[[], None]
    status: str = "queued"
    created_at: float = field(default_factory=now)
    started_at: float | None = None
    ended_at: float | None = None
    return_code: int | None = None
    logs: list[str] = field(default_factory=list)
    progress_token: str = ""
    key_provider: str = "byebg"
    folder_base: str = ""

    def public(self) -> dict:
        return {
            "id": self.id,
            "kind": self.kind,
            "command": self.command,
            "status": self.status,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "return_code": self.return_code,
            "logs": self.logs[-500:],
        }


jobs: dict[str, Job] = {}
jobs_lock = threading.Lock()


def cors_origins() -> list[str]:
    raw = os.environ.get("CORS_ORIGINS", "").strip()
    if raw:
        return [origin.strip() for origin in raw.split(",") if origin.strip()]
    return [
        "http://localhost:5080",
        "http://127.0.0.1:5080",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:5174",
        "http://127.0.0.1:5174",
        "https://localhost:5173",
        "https://127.0.0.1:5173",
        "https://localhost:5080",
        "https://127.0.0.1:5080",
    ]


import logging

configure_logging()
logger = logging.getLogger("sugar.jobs")
app = FastAPI(
    title="Sugar Scratchie Dashboard API",
    docs_url="/api/docs",
    redoc_url="/api/redoc",
    openapi_url="/api/openapi.json",
)
app.add_middleware(OperatorAuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(RequestTimingMiddleware)
app.include_router(auth_router.router)
app.include_router(me_router.router)
app.include_router(wallet_router.router)
app.include_router(store_router.router)
app.include_router(packs_router.router)
app.include_router(promoter_router.router)
app.include_router(collection_router.router)
app.include_router(dress_api_router.router)
app.include_router(card_plays_router.router)
app.include_router(board_router.router)
app.include_router(rewards_router.router)
app.include_router(inbox_router.router)
app.include_router(users_admin_router.router)


@app.on_event("startup")
def ensure_indexes() -> None:
    # Catalog metadata lives in Postgres; seed from on-disk legacy files if empty.
    import backend.db.engine as db_engine
    from backend.services.promoter import catch_up_live_pre_influencer_step

    db_engine.get_engine()
    assert db_engine.SessionLocal is not None
    session = db_engine.SessionLocal()
    try:
        ensure_themes_bootstrapped(session, THEMES_DIR)
        ensure_generation_models_bootstrapped(session)
        ensure_models_bootstrapped(session, MODELS_DIR)
        ensure_cards_bootstrapped(session, ROOT, CARDS_DIR, MESH_DIR)
        ensure_symbols_bootstrapped(session, LOTTIES_DIR)
        ensure_photo_scratch_bootstrapped(
            session,
            ROOT,
            migrate_workshops=os.environ.get("PHOTO_WORKSHOP_MIGRATION", "1") != "0",
        )
        catch_up_live_pre_influencer_step(session)
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        from backend.photo_scratch_store import release_photo_workshop_migration_lock

        release_photo_workshop_migration_lock(session)
        session.close()


class JobLogWriter(TextIOBase):
    def __init__(self, job: Job) -> None:
        self.job = job
        self.buffer = ""

    def writable(self) -> bool:
        return True

    def write(self, text: str) -> int:
        self.buffer += text
        while "\n" in self.buffer:
            line, self.buffer = self.buffer.split("\n", 1)
            with jobs_lock:
                self.job.logs.append(line)
        return len(text)

    def flush(self) -> None:
        if self.buffer:
            with jobs_lock:
                self.job.logs.append(self.buffer)
            self.buffer = ""


def cancel_stale_video_flow_jobs(card_id: str) -> None:
    """Cancel queued/running step jobs that no longer match pipeline approvals."""
    try:
        state = flow_state(card_id)
    except Exception:
        return
    with jobs_lock:
        for job in jobs.values():
            if job.kind != "video-flow-step" or job.status not in ("queued", "running"):
                continue
            if len(job.command) < 3 or job.command[2] != card_id:
                continue
            step = job.command[1]
            if step not in STEP_ORDER:
                continue
            if state["steps"][step]["status"] == "locked":
                job.status = "cancelled"
                job.logs.append("Cancelled — earlier pipeline steps changed.")


def run_job(job: Job) -> None:
    logger.info("job %s (%s) started", job.id, job.kind)
    with jobs_lock:
        job.status = "running"
        job.started_at = now()
    writer = JobLogWriter(job)
    try:
        with redirect_stdout(writer), redirect_stderr(writer):
            job.action()
        writer.flush()
        with jobs_lock:
            job.return_code = 0
            if job.status != "cancelled":
                job.status = "succeeded"
            job.ended_at = now()
        logger.info("job %s (%s) finished with status=%s", job.id, job.kind, job.status)
    except Exception as exc:  # pragma: no cover - last-resort job reporting
        writer.flush()
        with jobs_lock:
            job.status = "failed"
            job.logs.append(f"Job runner error: {exc}")
            job.return_code = 1
            job.ended_at = now()
        logger.exception("job %s (%s) failed", job.id, job.kind)


def enqueue(
    kind: str,
    command: list[str],
    action: Callable[[], None],
    *,
    job_id: str | None = None,
    progress_token: str = "",
    key_provider: str = "byebg",
    folder_base: str = "",
) -> Job:
    job = Job(
        id=job_id or uuid.uuid4().hex[:12],
        kind=kind,
        command=command,
        action=action,
        progress_token=progress_token,
        key_provider=key_provider or "byebg",
        folder_base=folder_base.strip(),
    )
    with jobs_lock:
        jobs[job.id] = job
    logger.info("job %s (%s) queued", job.id, kind)
    thread = threading.Thread(target=run_job, args=(job,), daemon=True)
    thread.start()
    return job


def job_stats() -> dict:
    with jobs_lock:
        by_status: dict[str, int] = {}
        for job in jobs.values():
            by_status[job.status] = by_status.get(job.status, 0) + 1
        return {"total": len(jobs), "by_status": by_status}


_MIGRATION_CACHE_TTL_S = 30.0
_migration_cache: tuple[float, dict] | None = None


def migration_at_head() -> dict:
    global _migration_cache
    now_ts = time.time()
    if _migration_cache is not None and (now_ts - _migration_cache[0]) < _MIGRATION_CACHE_TTL_S:
        return _migration_cache[1]

    try:
        from alembic.config import Config
        from alembic.runtime.migration import MigrationContext
        from alembic.script import ScriptDirectory

        cfg = Config(str(ROOT / "backend" / "alembic.ini"))
        script = ScriptDirectory.from_config(cfg)
        head = script.get_heads()
        with get_engine().connect() as conn:
            ctx = MigrationContext.configure(conn)
            current = ctx.get_current_heads()
        ok = len(head) == 1 and set(current) == set(head)
        result = {"ok": ok, "current": current, "head": head}
    except Exception as exc:
        result = {"ok": False, "error": str(exc)}

    _migration_cache = (now_ts, result)
    return result


def read_mesh_info(path: Path) -> MeshInfo:
    source = tracker = generator = None
    frames = cols = rows = None
    try:
        import json

        data = json.loads(path.read_text())
        source = data.get("source")
        tracker = data.get("tracker")
        generator = data.get("generator")
        if isinstance(data.get("frames"), list):
            frames = len(data["frames"])
        mesh = data.get("mesh") or {}
        cols = mesh.get("cols")
        rows = mesh.get("rows")
    except Exception:
        pass
    stat = path.stat()
    return MeshInfo(
        file=path.name,
        path=relative(path),
        source=source,
        tracker=tracker,
        generator=generator,
        frames=frames,
        cols=cols,
        rows=rows,
        size_bytes=stat.st_size,
        modified_at=stat.st_mtime,
    )


@app.get("/api/health/live")
def health_live() -> dict:
    return {"ok": True, "live": True}


@app.get("/api/health/ready")
def health_ready() -> dict:
    db = ping_db()
    migrations = migration_at_head()
    ok = db.get("ok") is True and migrations.get("ok") is True
    return {"ok": ok, "db": db, "migrations": migrations}


@app.get("/api/health")
def health() -> dict:
    env_files = {
        ".env": (ROOT / ".env").exists(),
        "backend/.env": (ROOT / "backend" / ".env").exists(),
    }
    db = ping_db()
    migrations = migration_at_head()
    return {
        "ok": db.get("ok") is True,
        "root": str(ROOT),
        "env_files": env_files,
        "db": db,
        "migrations": migrations,
        "jobs": job_stats(),
        "xai_key_loaded": bool(os.environ.get("XAI_API_KEY") or os.environ.get("GROK_API_KEY")),
        "wavespeed_key_loaded": bool(os.environ.get("WAVESPEED_API_KEY")),
        "evolink_key_loaded": bool(os.environ.get("EVOLINK_API_KEY")),
        "bfl_key_loaded": bool(os.environ.get("BFL_API_KEY")),
        "flux_klein_url_set": bool(os.environ.get("FLUX_KLEIN_URL")),
        "ffmpeg_available": shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None,
        "python": PYTHON_CMD,
    }


@app.get("/api/assets")
def assets(db: Annotated[Session, Depends(get_session)]) -> dict:
    meshes = sorted(MESH_DIR.glob("*.json"))
    cards = list_cards(db, ROOT, CARDS_DIR, MESH_DIR)
    return {
        "cards": [card.dict() for card in cards],
        "meshes": [read_mesh_info(path).dict() for path in meshes if path.name != "index.json"],
    }


@app.get("/api/cards")
def get_cards(
    request: Request, db: Annotated[Session, Depends(get_session)]
) -> dict:
    # Public list is the store shelf. Owned unpublished cards stay off this
    # endpoint and show on the creator board instead.
    if _operator_request(request):
        cards = list_cards(db, ROOT, CARDS_DIR, MESH_DIR)
        return {"cards": [card.dict() for card in cards]}
    return {"cards": list_motion_shelf(db, ROOT, CARDS_DIR, MESH_DIR)}


@app.get("/api/cards/{card_id}/play")
def get_card_play(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    """Player play media for one published motion card."""
    payload = get_motion_play(db, ROOT, CARDS_DIR, MESH_DIR, card_id)
    if payload is None:
        raise HTTPException(status_code=404, detail=f"Card not found: {card_id}")
    return payload


@app.post("/api/cards")
def post_card(
    request: CreateCardRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    card = create_card(db, ROOT, CARDS_DIR, MESH_DIR, request)
    return card.dict()


@app.put("/api/cards/{card_id}")
def put_card(
    card_id: str,
    request: UpdateCardRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    card = update_card(db, ROOT, CARDS_DIR, MESH_DIR, card_id, request)
    if request.model_id is not None:
        patch_flow_draft_model(card_id, request.model_id)
    return card.dict()


@app.put("/api/models/{model_id}/cards/order")
def put_model_card_order(
    model_id: str,
    request: ReorderCardsRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    cards = reorder_model_cards(db, ROOT, CARDS_DIR, MESH_DIR, model_id, request.card_ids)
    return {"cards": [card.dict() for card in cards]}


@app.delete("/api/cards/{card_id}")
def remove_card(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    delete_card(db, ROOT, CARDS_DIR, MESH_DIR, card_id)
    return {"ok": True, "id": card_id}


@app.post("/api/cards/{card_id}/photos")
async def post_card_photo(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    photo = await upload_card_photo(db, ROOT, CARDS_DIR, MESH_DIR, card_id, file)
    return photo.dict()


@app.delete("/api/cards/{card_id}/photos/{photo_id}")
def remove_card_photo(
    card_id: str,
    photo_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    delete_card_photo(db, ROOT, CARDS_DIR, MESH_DIR, card_id, photo_id)
    return {"ok": True, "id": photo_id}


@app.post("/api/cards/{card_id}/trailer")
async def post_card_trailer(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    card = await upload_card_trailer(db, ROOT, CARDS_DIR, MESH_DIR, card_id, file)
    return card.dict()


@app.delete("/api/cards/{card_id}/trailer")
def remove_card_trailer(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    card = delete_card_trailer(db, ROOT, CARDS_DIR, MESH_DIR, card_id)
    return card.dict()


@app.post("/api/cards/{card_id}/trailer-poster")
async def post_card_trailer_poster(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    card = await upload_card_trailer_poster(db, ROOT, CARDS_DIR, MESH_DIR, card_id, file)
    return card.dict()


@app.delete("/api/cards/{card_id}/trailer-poster")
def remove_card_trailer_poster(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    card = delete_card_trailer_poster(db, ROOT, CARDS_DIR, MESH_DIR, card_id)
    return card.dict()


@app.post("/api/cards/{card_id}/motion-poster")
async def post_card_motion_poster(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    card = await upload_card_motion_poster(db, ROOT, CARDS_DIR, MESH_DIR, card_id, file)
    return card.dict()


@app.delete("/api/cards/{card_id}/motion-poster")
def remove_card_motion_poster(
    card_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    card = delete_card_motion_poster(db, ROOT, CARDS_DIR, MESH_DIR, card_id)
    return card.dict()


@app.get("/api/photo-scratch")
def get_published_photo_scratch(
    request: Request, db: Annotated[Session, Depends(get_session)]
) -> dict:
    if _operator_request(request):
        cards = list_photo_scratch_cards(db, ROOT)
        return {"cards": [card.dict() for card in cards]}
    return {"cards": list_photo_shelf(db)}


@app.get("/api/photo-scratch/variations")
def get_photo_scratch_variations() -> dict:
    """Pose, lighting, and frame-position options for the review step before generate."""
    return photo_scratch_variation_catalog()


class PhotoScratchVariationOptionBody(BaseModel):
    label: str
    text: str


class PhotoScratchVariationCatalogBody(BaseModel):
    poses: list[PhotoScratchVariationOptionBody]
    scenes: list[PhotoScratchVariationOptionBody]
    placements: list[PhotoScratchVariationOptionBody]


@app.put("/api/photo-scratch/variations")
def put_photo_scratch_variations(request: PhotoScratchVariationCatalogBody) -> dict:
    """Create, update, or delete pose, lighting, and position options."""
    try:
        return save_photo_scratch_variation_catalog(request.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/photo-scratch/{photo_id}/play")
def get_photo_scratch_play(
    photo_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    """Player play media for one published photo card."""
    payload = get_photo_play(db, ROOT, photo_id)
    if payload is None:
        raise HTTPException(status_code=404, detail=f"Photo card not found: {photo_id}")
    return payload


# ── Photo-scratch slot endpoints ──────────────────────────────────────────────

class GeneratePhotoScratchRequest(BaseModel):
    theme: str = ""
    count: int = Field(default=10, ge=1, le=10)
    provider: str = "xai"
    image_model: str = "grok-imagine"
    layer: Literal["background", "bikini", "clothes"] = "background"
    image: str = ""  # Flow source image path — required for bikini/clothes
    slot_id: str = ""  # When set, generate only this one slot (one-by-one)
    prompt: str = ""  # Optional override; empty = built-in default for the layer
    # When True (batch default), only fill slots missing approved+pending for the layer.
    fill_empty_only: bool = True
    # Operator review: pose / lighting / position chosen before create.
    # Empty fields shuffle from the saved catalog.
    variations: list[dict[str, str]] = Field(default_factory=list)
    # One-slot tile generation approves immediately. A 10-photo run leaves each
    # image pending so it can be reviewed as it appears.
    approve: bool = True


class SetSlotPromptRequest(BaseModel):
    layer: Literal["background", "bikini", "clothes"]
    prompt: str = ""


class SetClothesRefRequest(BaseModel):
    image: str = ""  # Workspace path or URL; empty clears the reference
    slot_id: str = ""  # Empty = apply to every slot


class SetSlotPriceRequest(BaseModel):
    card_price: int | None = Field(default=None, ge=0, le=CARD_PRICE_MAX)


class SetSlotStatusRequest(BaseModel):
    status: CardStatus


def _existing_photo_set(
    set_id: str, db: Annotated[Session, Depends(get_session)]
) -> None:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    require_or_ensure_photo_set(db, ROOT, set_id)


def _photo_slots_payload(db: Session, set_id: str, theme: str) -> list[dict]:
    slots = list_photo_scratch_slots(PHOTO_SETS_DIR, set_id, theme)
    # Disk slots are the build pipeline. Catalog status exists only after
    # publish-game; slots without a photo_scratch_cards row have no status.
    published = published_slot_statuses(db, set_id)
    payload = []
    for slot in slots:
        data = slot.model_dump()
        if slot.id in published:
            data["status"] = published[slot.id]
        payload.append(data)
    return payload


@app.get("/api/photo-sets")
def get_photo_sets(
    db: Annotated[Session, Depends(get_session)], model: str = ""
) -> dict:
    return {"sets": [info.model_dump() for info in list_photo_sets(db, ROOT, model)]}


@app.post("/api/photo-sets")
def post_photo_set(
    request: CreatePhotoSetRequest, db: Annotated[Session, Depends(get_session)]
) -> dict:
    return create_photo_set(db, ROOT, request).model_dump()


@app.patch("/api/photo-sets/{set_id}", dependencies=[Depends(_existing_photo_set)])
def patch_photo_set(
    set_id: str,
    request: UpdatePhotoSetRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    return update_photo_set(db, ROOT, set_id, request).model_dump()


@app.delete("/api/photo-sets/{set_id}", dependencies=[Depends(_existing_photo_set)])
def remove_photo_set(set_id: str, db: Annotated[Session, Depends(get_session)]) -> dict:
    delete_photo_set(db, ROOT, set_id)
    return {"ok": True, "id": set_id}


@app.get("/api/photo-sets/{set_id}", dependencies=[Depends(_existing_photo_set)])
def get_photo_scratch_slots(
    set_id: str,
    db: Annotated[Session, Depends(get_session)],
    theme: str = "",
) -> dict:
    return {
        "set": get_photo_set(db, ROOT, set_id).model_dump(),
        "slots": _photo_slots_payload(db, set_id, theme),
    }


@app.get("/api/cards/{set_id}/photo-scratch")
def get_photo_scratch_slots_legacy(
    set_id: str, db: Annotated[Session, Depends(get_session)], theme: str = ""
) -> dict:
    """Old read-only URL; the player app still reads slot prices here by photo set id.

    Unknown ids get empty slots, as before, rather than a 404.
    """
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    return {"slots": _photo_slots_payload(db, set_id, theme)}


@app.post("/api/photo-sets/{set_id}/publish-game", dependencies=[Depends(_existing_photo_set)])
def publish_photo_scratch_game_endpoint(set_id: str, slot_id: str = "") -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if slot_id and not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    return publish_photo_scratch_game(
        ROOT,
        PHOTO_SETS_DIR,
        set_id,
        MESH_DIR,
        slot_id=slot_id or None,
        themes_dir=THEMES_DIR,
    )


class PhotoScratchSymbolPointsRequest(BaseModel):
    points: list[dict[str, float]] = Field(
        min_length=PHOTO_SYMBOL_POINT_COUNT, max_length=PHOTO_SYMBOL_POINT_COUNT
    )


@app.post("/api/photo-sets/{set_id}/{slot_id}/match", dependencies=[Depends(_existing_photo_set)])
def create_photo_scratch_slot_match(
    set_id: str,
    slot_id: str,
    theme: str = "",
    relock: bool = False,
    scale: float = 1.0,
    tx: float = 0.0,
    ty: float = 0.0,
    confirm_adjust: bool = False,
    as_is: bool = False,
) -> dict:
    """Register bikini + top on the game canvas (optional AI re-dress / manual nudge).

    ``as_is=true`` uses the approved layers untouched (Dress Flow PNGs).
    """
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    if scale <= 0.1 or scale > 3.0:
        raise HTTPException(status_code=400, detail="scale must be between 0.1 and 3.0")
    if abs(tx) > 500 or abs(ty) > 500:
        raise HTTPException(status_code=400, detail="tx/ty must be within ±500 px")
    if as_is and (
        relock
        or confirm_adjust
        or scale != 1.0
        or tx != 0.0
        or ty != 0.0
    ):
        raise HTTPException(
            status_code=400,
            detail="as_is cannot be combined with relock, nudge or confirm_adjust",
        )

    def _run_match() -> None:
        if as_is:
            use_photo_scratch_slot_layers_as_is(
                ROOT, PHOTO_SETS_DIR, set_id, slot_id, theme
            )
            return
        match_photo_scratch_slot(
            ROOT,
            PHOTO_SETS_DIR,
            set_id,
            slot_id,
            theme,
            relock=relock,
            nudge_scale=scale,
            nudge_tx=tx,
            nudge_ty=ty,
            confirm_adjust=confirm_adjust,
        )

    job = enqueue(
        "photo-scratch-match",
        [
            "photo-scratch-match",
            set_id,
            slot_id,
            "as-is" if as_is else "relock" if relock else "pass",
        ],
        _run_match,
    )
    return job.public()


@app.post("/api/photo-sets/{set_id}/{slot_id}/confirm-adjust", dependencies=[Depends(_existing_photo_set)])
def confirm_photo_scratch_adjust(
    set_id: str, slot_id: str, theme: str = ""
) -> PhotoScratchSlot:
    """Mark Match alignment as good (Picture Flow Adjust step → Cutout)."""
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    return confirm_photo_scratch_slot_adjust(PHOTO_SETS_DIR, set_id, slot_id, theme)


@app.post("/api/photo-sets/{set_id}/{slot_id}/cutout", dependencies=[Depends(_existing_photo_set)])
def create_photo_scratch_slot_cutout(set_id: str, slot_id: str, theme: str = "") -> dict:
    """Cut bikini + top to RGBA (girl without background) for the playable game."""
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")

    def _run_cutout() -> None:
        cutout_photo_scratch_slot(ROOT, PHOTO_SETS_DIR, set_id, slot_id, theme)

    job = enqueue(
        "photo-scratch-cutout",
        ["photo-scratch-cutout", set_id, slot_id],
        _run_cutout,
    )
    return job.public()


@app.post("/api/photo-sets/{set_id}/{slot_id}/zoom", dependencies=[Depends(_existing_photo_set)])
def create_photo_scratch_slot_zoom(
    set_id: str,
    slot_id: str,
    theme: str = "",
    scale: float = 1.0,
    tx: float = 0.0,
    ty: float = 0.0,
    confirm: bool = False,
    apply: bool = False,
) -> PhotoScratchSlot:
    """Scale cutouts about canvas center (Picture Flow Zooming → Mesh)."""
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    if scale <= 0.1 or scale > 3.0:
        raise HTTPException(status_code=400, detail="scale must be between 0.1 and 3.0")
    if abs(tx) > 500 or abs(ty) > 500:
        raise HTTPException(status_code=400, detail="tx/ty must be within ±500 px")
    return zoom_photo_scratch_slot(
        PHOTO_SETS_DIR,
        set_id,
        slot_id,
        theme,
        scale=scale,
        tx=tx,
        ty=ty,
        confirm=confirm,
        apply=apply,
    )


@app.post("/api/photo-sets/{set_id}/{slot_id}/mesh", dependencies=[Depends(_existing_photo_set)])
def create_photo_scratch_slot_mesh(set_id: str, slot_id: str, theme: str = "") -> dict:
    """Generate a static photo-scratch mesh for one slot (from TOP/bikini still)."""
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    def _run_mesh() -> None:
        generate_photo_scratch_slot_mesh(ROOT, PHOTO_SETS_DIR, set_id, slot_id, theme)

    job = enqueue(
        "photo-scratch-mesh",
        ["photo-scratch-mesh", set_id, slot_id],
        _run_mesh,
    )
    return job.public()


@app.get("/api/photo-sets/{set_id}/{slot_id}/symbol-points", dependencies=[Depends(_existing_photo_set)])
def get_photo_scratch_slot_symbols(set_id: str, slot_id: str) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    points = read_photo_scratch_slot_symbols(PHOTO_SETS_DIR, set_id, slot_id)
    return {
        "points": points,
        "required": PHOTO_SYMBOL_POINT_COUNT,
        "complete": len(points) == PHOTO_SYMBOL_POINT_COUNT,
    }


@app.post("/api/photo-sets/{set_id}/{slot_id}/symbol-points", dependencies=[Depends(_existing_photo_set)])
def save_photo_scratch_slot_symbols(
    set_id: str, slot_id: str, request: PhotoScratchSymbolPointsRequest
) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    slot = write_photo_scratch_slot_symbols(PHOTO_SETS_DIR, set_id, slot_id, request.points)
    return slot.model_dump()


@app.patch("/api/photo-sets/{set_id}/clothes-ref", dependencies=[Depends(_existing_photo_set)])
def patch_photo_scratch_clothes_ref(
    set_id: str, request: SetClothesRefRequest, theme: str = ""
) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    slot_id = request.slot_id.strip()
    if slot_id and not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    image = request.image.strip()
    if image and not image.startswith(("http://", "https://")):
        if image.startswith(("/cards/", "/photo-scratch/")):
            workspace_path(f"public/{image.lstrip('/')}", must_exist=True)
        else:
            workspace_path(image, must_exist=True)
    slots = set_photo_scratch_clothes_ref(
        PHOTO_SETS_DIR, set_id, image, slot_id or None, theme
    )
    return {"slots": [slot.model_dump() for slot in slots]}


@app.patch("/api/photo-sets/{set_id}/{slot_id}/prompt", dependencies=[Depends(_existing_photo_set)])
def patch_photo_scratch_slot_prompt(
    set_id: str, slot_id: str, request: SetSlotPromptRequest, theme: str = ""
) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    slot = set_photo_scratch_slot_prompt(
        PHOTO_SETS_DIR, set_id, slot_id, request.layer, request.prompt, theme
    )
    return slot.model_dump()


@app.patch("/api/photo-sets/{set_id}/{slot_id}/price", dependencies=[Depends(_existing_photo_set)])
def patch_photo_scratch_slot_price(
    set_id: str,
    slot_id: str,
    request: SetSlotPriceRequest,
    db: Annotated[Session, Depends(get_session)],
    theme: str = "",
) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    # DB first: a failed flush must not leave the slot index ahead of the catalog.
    set_published_card_price(db, set_id, slot_id, request.card_price)
    slot = set_photo_scratch_slot_price(
        PHOTO_SETS_DIR, set_id, slot_id, request.card_price, theme
    )
    data = slot.model_dump()
    status = published_slot_statuses(db, set_id).get(slot_id)
    if status:
        data["status"] = status
    return data


@app.patch("/api/photo-sets/{set_id}/{slot_id}/status", dependencies=[Depends(_existing_photo_set)])
def patch_photo_scratch_slot_status(
    set_id: str,
    slot_id: str,
    request: SetSlotStatusRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    if not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    info = set_published_card_status(db, ROOT, set_id, slot_id, request.status)
    if info is None:
        raise HTTPException(
            status_code=404,
            detail="Publish this photo as a game before setting its status.",
        )
    return info.dict()


@app.post("/api/photo-sets/{set_id}/generate", dependencies=[Depends(_existing_photo_set)])
def generate_photo_scratch(set_id: str, request: GeneratePhotoScratchRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", set_id):
        raise HTTPException(status_code=400, detail="Invalid photo set id")
    layer = request.layer
    source_image = request.image.strip()
    slot_id = request.slot_id.strip()
    if slot_id and not re.fullmatch(r"slot_\d{2}", slot_id):
        raise HTTPException(status_code=400, detail="Invalid slot_id")
    if layer in ("bikini", "clothes") and source_image:
        if not source_image.startswith(("http://", "https://")):
            # Validate early so the job queue doesn't silently fail.
            workspace_path(source_image, must_exist=True)
    custom_prompt = request.prompt.strip()
    chosen: list[dict[str, str]] = []
    for item in request.variations:
        slot_key = str(item.get("slot_id") or "").strip()
        if not re.fullmatch(r"slot_\d{2}", slot_key):
            raise HTTPException(status_code=400, detail="Invalid slot_id")
        pose = str(item.get("pose") or "").strip()
        scene = str(item.get("scene") or "").strip()
        placement = str(item.get("placement") or "").strip()
        if max(len(pose), len(scene), len(placement)) > 400:
            raise HTTPException(status_code=400, detail="Variation text is too long")
        chosen.append(
            {"slot_id": slot_key, "pose": pose, "scene": scene, "placement": placement}
        )
    job = enqueue(
        "generate-photo-scratch-layer",
        ["generate-photo-scratch-layer", set_id, layer, slot_id or "all"],
        lambda: run_generate_photo_scratch_layer(
            set_id=set_id,
            layer_type=layer,
            theme=request.theme,
            count=1 if slot_id else request.count,
            provider=request.provider,
            image_model=request.image_model,
            source_image=source_image,
            slot_id=slot_id,
            prompt=custom_prompt,
            fill_empty_only=False if slot_id else request.fill_empty_only,
            variations=chosen,
            approve=request.approve,
        ),
    )
    return job.public()


# Static action routes MUST come before the dynamic {layer} route so FastAPI
# does not swallow "approve-layer" / "reject-layer" as a layer parameter value.
@app.post("/api/photo-sets/{set_id}/{slot_id}/approve-layer", dependencies=[Depends(_existing_photo_set)])
def approve_photo_scratch_layer_endpoint(
    set_id: str,
    slot_id: str,
    layer: Literal["background", "bikini", "clothes"] = "background",
    theme: str = "",
    choice: str = "",
) -> dict:
    slot = approve_photo_scratch_layer(PHOTO_SETS_DIR, set_id, slot_id, layer, theme, choice)
    return slot.model_dump()


@app.post("/api/photo-sets/{set_id}/{slot_id}/reject-layer", dependencies=[Depends(_existing_photo_set)])
def reject_photo_scratch_layer_endpoint(
    set_id: str,
    slot_id: str,
    layer: Literal["background", "bikini", "clothes"] = "background",
    theme: str = "",
) -> dict:
    slot = reject_photo_scratch_layer(PHOTO_SETS_DIR, set_id, slot_id, layer, theme)
    return slot.model_dump()


# Keep old bg endpoints as aliases for backwards compatibility.
@app.post("/api/photo-sets/{set_id}/{slot_id}/approve-bg", dependencies=[Depends(_existing_photo_set)])
def approve_photo_scratch_bg_endpoint(set_id: str, slot_id: str, theme: str = "") -> dict:
    slot = approve_photo_scratch_bg(PHOTO_SETS_DIR, set_id, slot_id, theme)
    return slot.model_dump()


@app.post("/api/photo-sets/{set_id}/{slot_id}/reject-bg", dependencies=[Depends(_existing_photo_set)])
def reject_photo_scratch_bg_endpoint(set_id: str, slot_id: str, theme: str = "") -> dict:
    slot = reject_photo_scratch_bg(PHOTO_SETS_DIR, set_id, slot_id, theme)
    return slot.model_dump()


@app.post("/api/photo-sets/{set_id}/{slot_id}/{layer}", dependencies=[Depends(_existing_photo_set)])
async def upload_photo_scratch_layer_endpoint(
    set_id: str,
    slot_id: str,
    layer: str,
    theme: str = "",
    file: UploadFile = File(...),
) -> dict:
    slot = await upload_photo_scratch_layer(ROOT, PHOTO_SETS_DIR, set_id, slot_id, layer, file, theme)
    return slot.model_dump()


@app.delete("/api/photo-sets/{set_id}/{slot_id}/{layer}", dependencies=[Depends(_existing_photo_set)])
def delete_photo_scratch_layer_endpoint(
    set_id: str, slot_id: str, layer: str, theme: str = ""
) -> dict:
    slot = delete_photo_scratch_layer(PHOTO_SETS_DIR, set_id, slot_id, layer, theme)
    return slot.model_dump()


def _operator_request(request: Request) -> bool:
    return operator_secret_ok(provided_operator_secret(request.headers))


@app.get("/api/models")
def get_models(request: Request, db: Annotated[Session, Depends(get_session)]) -> dict:
    from backend.models_store import PLAYER_MODEL_STATUSES
    from backend.services.promoter import lp_public_url

    models = list_models(db, MODELS_DIR)
    # Deprecated stays in this public list so collection and profile links can
    # resolve the creator. Store and swipe must skip anyone who is not published.
    # Unpublished stays on the operator catalog only.
    if not _operator_request(request):
        models = [model for model in models if model.status in PLAYER_MODEL_STATUSES]
    return {
        "models": [model.dict() for model in models],
        "lpPublicUrl": lp_public_url(),
    }


@app.post("/api/models")
def post_model(
    request: CreateModelRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = create_model(db, MODELS_DIR, request)
    return model.dict()


@app.put("/api/models/{model_id}")
def put_model(
    model_id: str,
    request: UpdateModelRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = update_model(db, MODELS_DIR, model_id, request)
    return model.dict()


@app.delete("/api/models/{model_id}")
def remove_model(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    delete_model(db, ROOT, MODELS_DIR, CARDS_DIR, MESH_DIR, model_id)
    return {"ok": True, "id": model_id}


@app.get("/api/models/{model_id}/gallery/{image_id}.png")
def get_model_gallery_image(
    model_id: str,
    image_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> FileResponse:
    get_model(db, MODELS_DIR, model_id)
    return FileResponse(
        gallery_image_file(MODELS_DIR, model_id, image_id),
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@app.get("/api/models/{model_id}/gallery")
def get_model_gallery(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    get_model(db, MODELS_DIR, model_id)
    return {"images": list_gallery(MODELS_DIR, model_id), "couples": list_couples(MODELS_DIR, model_id)}


@app.post("/api/models/{model_id}/gallery/couples")
def post_model_gallery_couple(
    model_id: str,
    request: AddModelGalleryCoupleRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    get_model(db, MODELS_DIR, model_id)
    return add_gallery_couple(
        models_dir=MODELS_DIR,
        model_id=model_id,
        first=request.first,
        second=request.second,
        third=request.third,
    )


@app.delete("/api/models/{model_id}/gallery/couples/{couple_id}")
def remove_model_gallery_couple(
    model_id: str,
    couple_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    get_model(db, MODELS_DIR, model_id)
    delete_gallery_couple(models_dir=MODELS_DIR, model_id=model_id, couple_id=couple_id)
    return {"ok": True}


@app.post("/api/models/{model_id}/gallery")
def post_model_gallery(
    model_id: str,
    request: AddModelGalleryRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    get_model(db, MODELS_DIR, model_id)
    return add_gallery_image(
        models_dir=MODELS_DIR,
        model_id=model_id,
        src=request.src,
        prompt=request.prompt,
        kind=request.kind,
        theme=request.theme,
    )


@app.delete("/api/models/{model_id}/gallery/{image_id}")
def remove_model_gallery_image(
    model_id: str,
    image_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    get_model(db, MODELS_DIR, model_id)
    delete_gallery_image(models_dir=MODELS_DIR, model_id=model_id, image_id=image_id)
    return {"ok": True}


@app.post("/api/models/{model_id}/avatar")
async def post_model_avatar(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_avatar(db, MODELS_DIR, model_id, file)
    return model.dict()


@app.post("/api/models/{model_id}/flag")
async def post_model_flag(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_flag_svg(db, MODELS_DIR, model_id, file)
    return model.dict()


@app.delete("/api/models/{model_id}/flag")
def remove_model_flag(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = delete_model_flag_svg(db, MODELS_DIR, model_id)
    return model.dict()


@app.post("/api/models/{model_id}/pack-face")
async def post_model_pack_face(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_video(db, MODELS_DIR, model_id, "pack-face", file)
    return model.dict()


@app.post("/api/models/{model_id}/pack-face-2")
async def post_model_pack_face_2(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_video(db, MODELS_DIR, model_id, "pack-face-2", file)
    return model.dict()


@app.post("/api/models/{model_id}/swipe")
async def post_model_swipe(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_video(db, MODELS_DIR, model_id, "swipe", file)
    return model.dict()


@app.post("/api/models/{model_id}/ultra-card-trailer")
async def post_model_ultra_card_trailer(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_video(db, MODELS_DIR, model_id, "ultra-card-trailer", file)
    return model.dict()


@app.post("/api/models/{model_id}/swipe-poster")
async def post_model_swipe_poster(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_swipe_poster(db, MODELS_DIR, model_id, file)
    return model.dict()


@app.post("/api/models/{model_id}/pack-face-poster")
async def post_model_pack_face_poster(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_poster(db, MODELS_DIR, model_id, "pack-face-poster", file)
    return model.dict()


@app.post("/api/models/{model_id}/pack-face-2-poster")
async def post_model_pack_face_2_poster(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_poster(db, MODELS_DIR, model_id, "pack-face-2-poster", file)
    return model.dict()


@app.post("/api/models/{model_id}/ultra-card-trailer-poster")
async def post_model_ultra_card_trailer_poster(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_poster(
        db, MODELS_DIR, model_id, "ultra-card-trailer-poster", file
    )
    return model.dict()


@app.post("/api/models/{model_id}/cover")
async def post_model_cover(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_poster(db, MODELS_DIR, model_id, "cover", file)
    return model.dict()


@app.post("/api/models/{model_id}/main-picture")
async def post_model_main_picture(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_poster(db, MODELS_DIR, model_id, "main-picture", file)
    return model.dict()


@app.post("/api/models/{model_id}/profile-dress")
async def post_model_profile_dress(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_profile_dress(db, MODELS_DIR, model_id, file)
    return model.dict()


@app.post("/api/models/{model_id}/themes/{theme_id}/avatar")
async def post_model_theme_avatar(
    model_id: str,
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_theme_avatar(db, MODELS_DIR, model_id, theme_id, file)
    return model.dict()


@app.delete("/api/models/{model_id}/themes/{theme_id}/avatar")
def remove_model_theme_avatar(
    model_id: str,
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = delete_model_theme_avatar(db, MODELS_DIR, model_id, theme_id)
    return model.dict()


@app.post("/api/models/{model_id}/themes/{theme_id}/movie-sticker")
async def post_model_theme_movie_sticker(
    model_id: str,
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_theme_movie_sticker(
        db, MODELS_DIR, THEMES_DIR, model_id, theme_id, file
    )
    return model.dict()


@app.post("/api/models/{model_id}/themes/{theme_id}/movie-sticker-poster")
async def post_model_theme_movie_sticker_poster(
    model_id: str,
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    model = await upload_model_theme_movie_sticker_poster(
        db, MODELS_DIR, THEMES_DIR, model_id, theme_id, file
    )
    return model.dict()


@app.delete("/api/models/{model_id}/themes/{theme_id}/movie-sticker")
def remove_model_theme_movie_sticker(
    model_id: str,
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = delete_model_theme_movie_sticker(db, MODELS_DIR, THEMES_DIR, model_id, theme_id)
    return model.dict()


@app.get("/api/collection")
def get_collection(
    request: Request,
    db: Annotated[Session, Depends(get_session)],
    model: str = "",
    theme: str = "",
) -> dict:
    draft_themes: dict[str, str] = {}
    for flow in list_flows():
        card_id = str(flow.get("card_id") or "").strip()
        draft = flow.get("draft")
        theme_name = ""
        if isinstance(draft, dict):
            theme_name = str(draft.get("theme") or "").strip()
        if card_id and theme_name:
            draft_themes[card_id] = theme_name
    player = not _operator_request(request)
    return build_collection_catalog(
        ROOT,
        CARDS_DIR,
        MESH_DIR,
        MODELS_DIR,
        THEMES_DIR,
        draft_themes=draft_themes,
        model_filter=model or None,
        theme_filter=theme or None,
        allowed_theme_ids=running_theme_ids(db),
        player_catalog=player,
        photo_cards=list_photo_scratch_cards(db, ROOT, player_catalog=player),
    )


@app.get("/api/theme-sessions")
def get_theme_sessions(db: Annotated[Session, Depends(get_session)]) -> dict:
    sessions = list_theme_sessions(db, seasons_dir=SEASONS_DIR)
    return {"sessions": [session.model_dump(mode="json") for session in sessions]}


@app.post("/api/theme-sessions")
def post_theme_session(
    request: CreateThemeSessionRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    session = create_theme_session(db, request, seasons_dir=SEASONS_DIR)
    return session.model_dump(mode="json")


@app.put("/api/theme-sessions/{session_id}")
def put_theme_session(
    session_id: str,
    request: UpdateThemeSessionRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    session = update_theme_session(db, session_id, request, seasons_dir=SEASONS_DIR)
    return session.model_dump(mode="json")


def _roster_json(roster) -> dict:
    return {
        "invites": [invite.model_dump(mode="json") for invite in roster.invites],
        "available": [choice.model_dump(mode="json") for choice in roster.available],
    }


@app.get("/api/theme-sessions/{session_id}/invites")
def get_theme_session_invites(
    session_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    return _roster_json(season_roster(db, session_id))


@app.post("/api/theme-sessions/{session_id}/invites")
def post_theme_session_invites(
    session_id: str,
    request: AddSeasonInfluencerRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    """Add one published influencer to this season and email them when an address exists."""
    roster = add_season_influencer(db, session_id, request.model_id, request.email)
    return _roster_json(roster)


@app.post("/api/theme-sessions/{session_id}/invites/{invite_id}/send")
def post_theme_session_invite_send(
    session_id: str,
    invite_id: str,
    db: Annotated[Session, Depends(get_session)],
    request: SendSeasonInfluencerRequest | None = None,
) -> dict:
    """Send or resend one season invite. A new address is saved when the email is sent."""
    email = request.email if request is not None else None
    roster = send_season_influencer(db, session_id, invite_id, email)
    return _roster_json(roster)


@app.delete("/api/theme-sessions/{session_id}/invites/{invite_id}")
def delete_theme_session_invite(
    session_id: str,
    invite_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    roster = remove_season_influencer(db, session_id, invite_id)
    return _roster_json(roster)


@app.get("/api/season-invites/respond")
def get_season_invite_response(
    db: Annotated[Session, Depends(get_session)],
    token: str = "",
    decision: str = "",
) -> HTMLResponse:
    """Show the invite choice. Opening the link does not join or leave the queue."""
    page = preview_season_invite(db, token, decision)
    return HTMLResponse(page)


@app.post("/api/season-invites/respond")
def post_season_invite_response(
    db: Annotated[Session, Depends(get_session)],
    token: Annotated[str, Form()] = "",
    decision: Annotated[str, Form()] = "",
) -> HTMLResponse:
    """Record the choice from the confirmation page."""
    page = respond_to_season_invite(db, token, decision)
    return HTMLResponse(page)


@app.put("/api/theme-sessions/{session_id}/themes")
def put_theme_session_themes(
    session_id: str,
    request: SetThemeSessionThemesRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    session = set_theme_session_themes(db, session_id, request, seasons_dir=SEASONS_DIR)
    return session.model_dump(mode="json")


@app.put("/api/theme-sessions/{session_id}/schedule")
def put_theme_session_schedule(
    session_id: str,
    request: SetThemeSessionWindowRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    sessions = set_theme_session_window(db, session_id, request, seasons_dir=SEASONS_DIR)
    return {"sessions": [session.model_dump(mode="json") for session in sessions]}


@app.delete("/api/theme-sessions/{session_id}")
def remove_theme_session(
    session_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    sessions = delete_theme_session(db, session_id, seasons_dir=SEASONS_DIR)
    return {"sessions": [session.model_dump(mode="json") for session in sessions]}


@app.post("/api/theme-sessions/{session_id}/poster")
async def post_theme_session_poster(
    session_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    session = await upload_season_poster(db, SEASONS_DIR, session_id, file)
    return session.model_dump(mode="json")


@app.delete("/api/theme-sessions/{session_id}/poster")
def remove_theme_session_poster(
    session_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    session = delete_season_poster(db, SEASONS_DIR, session_id)
    return session.model_dump(mode="json")


@app.get("/api/gallery/backgrounds")
def get_gallery_backgrounds(request: Request) -> dict:
    if not _operator_request(request):
        raise HTTPException(status_code=401, detail="operator-unauthorized")
    from backend.services.theme_backgrounds import list_theme_backgrounds

    return {"images": list_theme_backgrounds(THEMES_DIR)}

@app.post("/api/gallery/backgrounds")
def post_gallery_background(
    request: CreateThemeBackgroundRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    from backend.services.theme_backgrounds import create_theme_backgrounds, plan_theme_backgrounds

    plans = plan_theme_backgrounds(
        db,
        THEMES_DIR,
        theme_id=request.theme_id,
        image_model=request.image_model,
        prompt=request.prompt,
        count=request.count,
    )
    first = plans[0]
    job = enqueue(
        "gallery-background",
        ["gallery-background", first.theme_id, first.model_id, str(len(plans))],
        lambda plans=plans: create_theme_backgrounds(THEMES_DIR, plans),
    )
    return job.public()


@app.post("/api/gallery/backgrounds/upload")
async def upload_gallery_background(
    db: Annotated[Session, Depends(get_session)],
    theme_id: str = Form(...),
    file: UploadFile = File(...),
) -> dict:
    from backend.services.theme_backgrounds import save_uploaded_theme_background

    return save_uploaded_theme_background(db, THEMES_DIR, theme_id, await file.read())


@app.delete("/api/gallery/backgrounds/{theme_id}/{image_id}")
def delete_gallery_background(theme_id: str, image_id: str) -> dict:
    from backend.services.theme_backgrounds import delete_theme_background

    delete_theme_background(THEMES_DIR, theme_id, image_id)
    return {"ok": True, "id": image_id}


class ClearGalleryBackgroundsRequest(BaseModel):
    slots: list[dict[str, str]] = Field(default_factory=list, max_length=200)


@app.post("/api/gallery/backgrounds/clear")
def clear_gallery_card_backgrounds(
    request: ClearGalleryBackgroundsRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    from backend.photo_scratch_store import clear_photo_scratch_backgrounds

    cleared = clear_photo_scratch_backgrounds(db, request.slots)
    return {"ok": True, "cleared": cleared}


@app.get("/api/gallery/biquinis")
def get_gallery_biquinis() -> dict:
    from backend.services.theme_backgrounds import list_theme_biquinis

    return {"images": list_theme_biquinis(THEMES_DIR)}


@app.post("/api/gallery/biquinis")
def post_gallery_biquini(
    request: CreateThemeBackgroundRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    from backend.services.theme_backgrounds import create_theme_biquinis, plan_theme_biquinis

    plans = plan_theme_biquinis(
        db,
        THEMES_DIR,
        theme_id=request.theme_id,
        image_model=request.image_model,
        prompt=request.prompt,
        count=request.count,
    )
    first = plans[0]
    job = enqueue(
        "gallery-biquini",
        ["gallery-biquini", first.theme_id, first.model_id, str(len(plans))],
        lambda plans=plans: create_theme_biquinis(THEMES_DIR, plans),
    )
    return job.public()


@app.post("/api/gallery/biquinis/upload")
async def upload_gallery_biquini(
    db: Annotated[Session, Depends(get_session)],
    theme_id: str = Form(...),
    file: UploadFile = File(...),
) -> dict:
    from backend.services.theme_backgrounds import save_uploaded_theme_biquini

    return save_uploaded_theme_biquini(db, THEMES_DIR, theme_id, await file.read())


@app.delete("/api/gallery/biquinis/{theme_id}/{image_id}")
def delete_gallery_biquini(theme_id: str, image_id: str) -> dict:
    from backend.services.theme_backgrounds import delete_theme_biquini

    delete_theme_biquini(THEMES_DIR, theme_id, image_id)
    return {"ok": True, "id": image_id}


@app.get("/api/gallery/dresses")
def get_gallery_dresses() -> dict:
    from backend.services.theme_backgrounds import list_theme_dresses

    return {"images": list_theme_dresses(THEMES_DIR)}


@app.post("/api/gallery/dresses")
def post_gallery_dress(
    request: CreateThemeBackgroundRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    from backend.services.theme_backgrounds import create_theme_dresses, plan_theme_dresses

    plans = plan_theme_dresses(
        db,
        THEMES_DIR,
        theme_id=request.theme_id,
        image_model=request.image_model,
        prompt=request.prompt,
        count=request.count,
    )
    first = plans[0]
    job = enqueue(
        "gallery-dress",
        ["gallery-dress", first.theme_id, first.model_id, str(len(plans))],
        lambda plans=plans: create_theme_dresses(THEMES_DIR, plans),
    )
    return job.public()


@app.post("/api/gallery/dresses/upload")
async def upload_gallery_dress(
    db: Annotated[Session, Depends(get_session)],
    theme_id: str = Form(...),
    file: UploadFile = File(...),
) -> dict:
    from backend.services.theme_backgrounds import save_uploaded_theme_dress

    return save_uploaded_theme_dress(db, THEMES_DIR, theme_id, await file.read())


@app.delete("/api/gallery/dresses/{theme_id}/{image_id}")
def delete_gallery_dress(theme_id: str, image_id: str) -> dict:
    from backend.services.theme_backgrounds import delete_theme_dress

    delete_theme_dress(THEMES_DIR, theme_id, image_id)
    return {"ok": True, "id": image_id}


@app.get("/api/themes")
def get_themes(
    db: Annotated[Session, Depends(get_session)],
    model: str = "",
) -> dict:
    from backend.models_store import get_model, resolve_model_theme_movie_sticker

    themes = list_themes(db, THEMES_DIR, lotties_dir=LOTTIES_DIR)
    model_info = None
    filter_id = model.strip()
    if filter_id:
        try:
            model_info = get_model(db, MODELS_DIR, filter_id)
        except HTTPException:
            model_info = None

    theme_payload: list[dict] = []
    for theme in themes:
        payload = theme.dict()
        if model_info is not None:
            clip, poster = resolve_model_theme_movie_sticker(
                model_info,
                theme.id,
                theme_movie_sticker=theme.movie_sticker,
                theme_movie_sticker_poster=theme.movie_sticker_poster,
            )
            payload["movie_sticker"] = clip
            payload["movie_sticker_poster"] = poster
        theme_payload.append(payload)

    return {
        "themes": theme_payload,
        "default_bgm": find_default_bgm(PUBLIC),
    }


@app.post("/api/themes")
def post_theme(
    request: CreateThemeRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = create_theme(db, THEMES_DIR, request, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.put("/api/themes/order")
def put_themes_order(
    request: ReorderThemesRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    themes = reorder_themes(db, THEMES_DIR, request.theme_ids, lotties_dir=LOTTIES_DIR)
    return {"themes": [theme.dict() for theme in themes]}


@app.put("/api/themes/{theme_id}")
def put_theme(
    theme_id: str,
    request: UpdateThemeRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = update_theme(db, THEMES_DIR, theme_id, request, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.delete("/api/themes/{theme_id}")
def remove_theme(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    delete_theme(db, THEMES_DIR, theme_id)
    return {"ok": True, "id": theme_id}


@app.post("/api/themes/{theme_id}/poster")
async def post_theme_poster(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_poster(db, THEMES_DIR, theme_id, file, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.delete("/api/themes/{theme_id}/poster")
def remove_theme_poster(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = delete_theme_poster(db, THEMES_DIR, theme_id, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.post("/api/themes/{theme_id}/movie-sticker")
async def post_theme_movie_sticker(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_movie_sticker(
        db, THEMES_DIR, theme_id, file, lotties_dir=LOTTIES_DIR
    )
    return theme.dict()


@app.post("/api/themes/{theme_id}/movie-sticker-poster")
async def post_theme_movie_sticker_poster(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_movie_sticker_poster(
        db, THEMES_DIR, theme_id, file, lotties_dir=LOTTIES_DIR
    )
    return theme.dict()


@app.delete("/api/themes/{theme_id}/movie-sticker")
def remove_theme_movie_sticker(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = delete_theme_movie_sticker(db, THEMES_DIR, theme_id, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.post("/api/themes/{theme_id}/photo-sticker")
async def post_theme_photo_sticker(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_photo_sticker(
        db, THEMES_DIR, theme_id, file, lotties_dir=LOTTIES_DIR
    )
    return theme.dict()


@app.delete("/api/themes/{theme_id}/photo-sticker")
def remove_theme_photo_sticker(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = delete_theme_photo_sticker(db, THEMES_DIR, theme_id, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.post("/api/themes/{theme_id}/intro")
async def post_theme_intro(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_intro(db, THEMES_DIR, theme_id, file, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.delete("/api/themes/{theme_id}/intro")
def remove_theme_intro(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = delete_theme_intro(db, THEMES_DIR, theme_id, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.post("/api/bgm/default")
async def post_default_bgm(file: UploadFile = File(...)) -> dict:
    url = await upload_default_bgm(PUBLIC, file)
    return {"default_bgm": url}


@app.delete("/api/bgm/default")
def remove_default_bgm() -> dict:
    delete_default_bgm(PUBLIC)
    return {"ok": True, "default_bgm": None}


@app.post("/api/themes/{theme_id}/bgm")
async def post_theme_bgm(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_bgm(db, THEMES_DIR, theme_id, file, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.delete("/api/themes/{theme_id}/bgm")
def remove_theme_bgm(
    theme_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    theme = delete_theme_bgm(db, THEMES_DIR, theme_id, lotties_dir=LOTTIES_DIR)
    return theme.dict()


@app.get("/api/generation-models")
def get_generation_models(
    db: Annotated[Session, Depends(get_session)],
    role: str | None = None,
) -> dict:
    models = list_generation_models(db, role=role)
    return {
        "models": [model.dict() for model in models],
        "adapters": [adapter.dict() for adapter in adapter_payloads()],
    }


@app.post("/api/generation-models")
def post_generation_model(
    request: CreateGenerationModelRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = create_generation_model(db, request)
    return model.dict()


@app.post("/api/generation-models/lookup")
def post_generation_model_lookup(request: LookupProviderModelsRequest) -> dict:
    return {"models": lookup_provider_models(request)}


@app.post("/api/generation-models/check")
def post_generation_model_check(request: CheckProviderModelRequest) -> dict:
    return check_provider_model(request)


@app.put("/api/generation-models/{role}/{model_id}")
def put_generation_model(
    role: str,
    model_id: str,
    request: UpdateGenerationModelRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    model = update_generation_model(db, role, model_id, request)
    return model.dict()


@app.delete("/api/generation-models/{role}/{model_id}")
def remove_generation_model(
    role: str,
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    delete_generation_model(db, role, model_id)
    return {"ok": True, "id": model_id, "role": role}


@app.get("/api/symbol-groups")
def get_symbol_groups(db: Annotated[Session, Depends(get_session)]) -> dict:
    groups = list_symbol_groups(db, LOTTIES_DIR)
    return {"groups": [group.dict() for group in groups]}


@app.post("/api/symbol-groups")
def post_symbol_group(
    request: CreateSymbolGroupRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    group = create_symbol_group(db, LOTTIES_DIR, request)
    return group.dict()


@app.put("/api/symbol-groups/{group_id}")
def put_symbol_group(
    group_id: str,
    request: UpdateSymbolGroupRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    group = update_symbol_group(db, LOTTIES_DIR, group_id, request)
    return group.dict()


@app.put("/api/symbol-groups/{group_id}/seasons")
def put_symbol_group_seasons(
    group_id: str,
    request: SetGroupSeasonsRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    sessions = assign_group_seasons(db, group_id, request, seasons_dir=SEASONS_DIR)
    return {"sessions": [session.model_dump(mode="json") for session in sessions]}


@app.post("/api/symbol-groups/{group_id}/default")
def post_default_symbol_group(
    group_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    group = set_default_symbol_group(db, LOTTIES_DIR, group_id)
    return group.dict()


@app.post("/api/symbol-groups/{group_id}/bubbles/{slot}")
async def post_symbol_group_bubble(
    group_id: str,
    slot: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    group = await upload_group_bubble(db, LOTTIES_DIR, group_id, slot, file)
    return group.dict()


@app.get("/api/bubble-sounds")
def get_bubble_sounds() -> dict:
    return {"sounds": [sound.dict() for sound in list_bubble_sounds(PUBLIC)]}


@app.post("/api/bubble-sounds/{slot}")
async def post_bubble_sound(slot: str, file: UploadFile = File(...)) -> dict:
    sounds = await replace_bubble_sound(PUBLIC, slot, file)
    return {"sounds": [sound.dict() for sound in sounds]}


@app.post("/api/themes/{theme_id}/bubbles/{slot}")
async def post_theme_bubble(
    theme_id: str,
    slot: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
) -> dict:
    theme = await upload_theme_bubble(db, THEMES_DIR, LOTTIES_DIR, theme_id, slot, file)
    return theme.dict()


@app.delete("/api/symbol-groups/{group_id}")
def remove_symbol_group(
    group_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    delete_symbol_group(db, LOTTIES_DIR, group_id)
    return {"ok": True, "id": group_id}


@app.get("/api/symbols")
def get_symbols(
    db: Annotated[Session, Depends(get_session)],
    group_id: str | None = None,
) -> dict:
    symbols = list_symbols(db, LOTTIES_DIR, group_id=group_id)
    return {"symbols": [symbol.dict() for symbol in symbols]}


@app.put("/api/symbols/{symbol_id}")
def put_symbol(
    symbol_id: str,
    request: UpdateSymbolRequest,
    db: Annotated[Session, Depends(get_session)],
    group_id: str | None = None,
) -> dict:
    symbol = update_symbol(db, LOTTIES_DIR, symbol_id, request, group_id=group_id)
    return symbol.dict()


@app.post("/api/symbols/{symbol_id}/lottie")
async def post_symbol_lottie(
    symbol_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
    group_id: str | None = None,
) -> dict:
    symbol = await upload_symbol_lottie(db, LOTTIES_DIR, symbol_id, file, group_id=group_id)
    return symbol.dict()


@app.get("/api/symbols/{symbol_id}/json")
def get_symbol_json(
    symbol_id: str,
    db: Annotated[Session, Depends(get_session)],
    group_id: str | None = None,
) -> dict:
    payload = read_symbol_json(db, LOTTIES_DIR, symbol_id, group_id=group_id)
    return payload.dict()


@app.put("/api/symbols/{symbol_id}/json")
def put_symbol_json(
    symbol_id: str,
    request: RewriteSymbolJsonRequest,
    db: Annotated[Session, Depends(get_session)],
    group_id: str | None = None,
) -> dict:
    symbol = rewrite_symbol_json(db, LOTTIES_DIR, symbol_id, request, group_id=group_id)
    return symbol.dict()


@app.post("/api/jobs/cards/{card_id}/compress")
def compress_card_videos(card_id: str, request: CompressCardRequest) -> dict:
    def action(
        card_id: str = card_id,
        write_webm: bool = request.write_webm,
        compress_preset: str = request.compress_preset,
    ) -> None:
        compress_card(
            ROOT,
            CARDS_DIR,
            card_id,
            write_webm=write_webm,
            compress_preset=compress_preset,
        )

    job = enqueue(
        "compress-card",
        ["backend.cards.compress_card", card_id, request.compress_preset],
        action,
    )
    return job.public()


@app.post("/api/jobs/cards/hd-variants")
def backfill_hd_variants(
    db: Annotated[Session, Depends(get_session)],
    card_id: str | None = None,
) -> dict:
    """Build missing HD video twins for published cards from .video-backups/."""
    if card_id:
        card_ids = [safe_card_id(card_id)]
    else:
        card_ids = [
            card.id
            for card in list_cards(db, ROOT, CARDS_DIR, MESH_DIR)
            if card.id != "original" and not card.background_hd
        ]

    def action(card_ids: list[str] = card_ids) -> None:
        print(f"HD backfill: {len(card_ids)} card(s)")
        for target in card_ids:
            result = backfill_card_hd_variants(ROOT, CARDS_DIR, target)
            status = "ok" if result["available"] else f"skipped ({result['reason']})"
            print(f"HD backfill {target}: {status}")

    job = enqueue("hd-variants", ["backend.cards.backfill_card_hd_variants", card_id or "all"], action)
    return job.public()


@app.post("/api/files/upload")
async def upload_file(
    request: Request,
    x_file_name: str | None = Header(default=None),
) -> UploadedFileInfo:
    data = await request.body()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    original_name = Path(unquote(x_file_name or "")).name
    safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", original_name).strip("._")
    if not safe_name:
        safe_name = "upload.bin"

    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    target = UPLOADS_DIR / f"{uuid.uuid4().hex[:8]}-{safe_name}"
    target.write_bytes(data)
    return UploadedFileInfo(path=relative(target), size_bytes=len(data))


@app.get("/api/files/preview")
def preview_file(path: str) -> FileResponse:
    target = workspace_path(path, must_exist=True)
    if not target.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {path}")
    # Work-dir clips and stills (picture-N.png) are rewritten in place — never
    # let the browser keep a stale frame.
    in_flow_work = (ROOT / ".tmp" / "video-flow") in target.parents
    headers = (
        {"Cache-Control": "no-store, max-age=0"}
        if in_flow_work or target.suffix.lower() in {".mp4", ".webm", ".mov"}
        else None
    )
    return FileResponse(target, headers=headers)


@app.post("/api/mesh/garment")
def save_garment_mask(request: SaveGarmentRequest) -> dict:
    """Persist a hand-edited per-vertex scratchable mask back into a mesh JSON.

    The app stores scratchability as a static per-vertex `garment` array
    (cols*rows) that parseTrackedMesh ANDs into per-frame visibility. The
    dashboard mask editor paints this array, so saving only rewrites that field
    and leaves the tracked geometry untouched.
    """
    import json

    name = Path(request.file).name
    if not name.endswith(".json") or name == "index.json":
        raise HTTPException(status_code=400, detail=f"Invalid mesh file: {request.file}")
    path = resolve_mesh_json_path(request.file)

    data = json.loads(path.read_text())
    mesh = data.get("mesh") or {}
    cols = int(mesh.get("cols") or 0)
    rows = int(mesh.get("rows") or 0)
    expected = cols * rows
    if expected <= 0:
        raise HTTPException(status_code=400, detail="Mesh is missing grid dimensions")
    if len(request.garment) != expected:
        raise HTTPException(
            status_code=400,
            detail=f"garment length {len(request.garment)} does not match grid {cols}x{rows} ({expected})",
        )

    data["garment"] = [1 if int(flag) else 0 for flag in request.garment]
    data["garmentSource"] = "dashboard-editor"
    data["garmentEditedAt"] = now()
    # Static photo meshes store vis = garment so Fix mesh updates the drawn lattice.
    if data.get("generator") == "photo-scratch-static":
        for frame in data.get("frames") or []:
            if isinstance(frame, dict):
                frame["vis"] = list(data["garment"])
    path.write_text(json.dumps(data, separators=(",", ":")) + "\n")
    return {
        "ok": True,
        "file": name,
        "sum": int(sum(data["garment"])),
        "total": expected,
    }


@app.post("/api/jobs/mesh/auto-garment")
def auto_garment_mask_job(request: AutoGarmentMaskRequest) -> dict:
    """SegFormer auto-detect of scratchable body/clothes cells for a mesh JSON."""
    path = resolve_mesh_json_path(request.file)
    job = enqueue(
        "auto-garment-mask",
        ["auto-garment-mask", path.name],
        lambda path=path, request=request: run_generate_garment_mask(
            path,
            mask_source=request.mask_source,
            threshold=request.threshold,
            pixel_dilate=request.pixel_dilate,
            grid_dilate=request.grid_dilate,
            union_existing=request.union_existing,
        ),
    )
    return job.public()


@app.post("/api/jobs/generate-mesh")
def generate_mesh(request: GenerateMeshRequest) -> dict:
    input_video = workspace_path(request.input_video, must_exist=True)
    output_json = workspace_path(request.output_json)
    output_json.parent.mkdir(parents=True, exist_ok=True)

    env = {
        "PYTORCH_ENABLE_MPS_FALLBACK": "1",
        # Use the locally cached SegFormer / tracker weights. Without these the
        # in-process job tries to reach huggingface.co and fails when offline.
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        # Match CLI mesh defaults (MPS on Apple Silicon). Set MESH_DEVICE=cpu in
        # .env if Metal crashes on your hardware (generic DEVICE is ignored).
        "DEVICE": default_mesh_device(),
        "INPUT_VIDEO": relative(input_video),
        "OUTPUT_JSON": relative(output_json),
        "TRACKER": request.tracker,
        "DEBUG_OVERLAY": "1" if request.debug_overlay else "",
        "COMPARE_TRACKERS": "1" if request.compare_trackers else "0",
    }
    optional = {
        "FPS": request.fps,
        "GRID_COLS": request.grid_cols,
        "GRID_ROWS": request.grid_rows,
        "LOOP_CLOSE": request.loop_close,
        "EXTRA_DRIVER_POINTS": request.extra_driver_points,
    }
    env.update({key: str(value) for key, value in optional.items() if value is not None})
    job = enqueue(
        "generate-mesh",
        ["backend.services.mesh_tracking.generate_mesh"],
        lambda env=env: run_generate_mesh(env),
    )
    return job.public()


@app.post("/api/jobs/grok-edit")
def grok_edit(request: GrokEditRequest) -> dict:
    video = request.video if request.video.startswith(("http://", "https://")) else workspace_path(request.video, must_exist=True)
    out = workspace_path(request.out)
    job = enqueue(
        "grok-edit",
        ["backend.services.grok.edit_video"],
        lambda video=video, out=out, request=request: edit_video(
            video=video,
            prompt=request.prompt,
            out=out,
            model=request.model,
            resolution=request.resolution,
            video_field=request.video_field,
            enhance=request.enhance,
            prepare_compatible=request.prepare_compatible,
        ),
    )
    return job.public()


@app.post("/api/jobs/image-to-video")
def image_to_video(request: ImageToVideoRequest) -> dict:
    image = request.image if request.image.startswith(("http://", "https://")) else workspace_path(request.image, must_exist=True)
    out = workspace_path(request.out)
    job = enqueue(
        "image-to-video",
        ["backend.services.grok.image_to_video"],
        lambda image=image, out=out, request=request: run_image_to_video(
            image=image,
            prompt=request.prompt,
            out=out,
            model=request.model,
            resolution=request.resolution,
            image_field=request.image_field,
            endpoint=request.endpoint,
        ),
    )
    return job.public()


@app.post("/api/jobs/image-dress-flow")
def image_dress_flow(request: ImageDressFlowRequest) -> dict:
    image = request.image if request.image.startswith(("http://", "https://")) else workspace_path(request.image, must_exist=True)
    base_out = workspace_path(request.base_video_out)
    out = workspace_path(request.out)
    job = enqueue(
        "image-dress-flow",
        ["backend.services.grok.image_dress_flow"],
        lambda image=image, base_out=base_out, out=out, request=request: run_image_dress_flow(
            image=image,
            motion_prompt=request.motion_prompt,
            dress_prompt=request.dress_prompt,
            base_video_out=base_out,
            out=out,
            enhance_dress_prompt=request.enhance_dress_prompt,
            model=request.model,
            resolution=request.resolution,
            image_field=request.image_field,
            video_field=request.video_field,
            endpoint=request.endpoint,
        ),
    )
    return job.public()


def video_flow_draft_kwargs(request: VideoFlowRequest, *, image: Path | str) -> dict:
    return {
        "image": image,
        "theme": request.theme,
        "background_motion_prompt": request.background_motion_prompt,
        "foreground_motion_prompt": request.foreground_motion_prompt,
        "dress_prompt": request.dress_prompt,
        "dress_reference_image": request.dress_reference_image,
        "card_id": request.card_id,
        "card_label": request.card_label,
        "model_id": request.model_id,
        "model": request.model,
        "resolution": request.resolution,
        "image_field": request.image_field,
        "endpoint": request.endpoint,
        "video_field": request.video_field,
        "enhance_dress_prompt": request.enhance_dress_prompt,
        "tracker": request.tracker,
        "write_webm": request.write_webm,
        "compress_preset": request.compress_preset,
        "source_mode": request.source_mode if "source_mode" in request.model_fields_set else None,
        "source_prompt": request.source_prompt if "source_prompt" in request.model_fields_set else None,
        "face_image": request.face_image if "face_image" in request.model_fields_set else None,
        "bikini_image": request.bikini_image if "bikini_image" in request.model_fields_set else None,
        "base_image": request.base_image if "base_image" in request.model_fields_set else None,
        "mesh_tune": request.mesh_tune.model_dump(),
        "ai_provider": request.provider,
        "source_image_model": request.image_model,
        "background_video_model": request.background_video_model,
        "dress_video_model": request.dress_video_model,
        "picture_prompt": request.picture_prompt,
        "picture_prompts": request.picture_prompts,
        "picture_variation_count": request.picture_variation_count,
        "overlap_prompt": request.overlap_prompt if "overlap_prompt" in request.model_fields_set else None,
        "overlap_prompt_enabled": (
            request.overlap_prompt_enabled
            if "overlap_prompt_enabled" in request.model_fields_set
            else None
        ),
        "picture_compare_mode": (
            request.picture_compare_mode if "picture_compare_mode" in request.model_fields_set else None
        ),
        "picture_models": request.picture_models if "picture_models" in request.model_fields_set else None,
    }


@app.post("/api/jobs/generate-source-image")
def generate_source_image_job(request: GenerateSourceImageRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", request.card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    if request.mode == "face_swap":
        if not request.base_image.strip() or not request.face_image.strip():
            raise HTTPException(status_code=400, detail="Face swap requires base_image and face_image")
        base_image = (
            request.base_image
            if request.base_image.startswith(("http://", "https://"))
            else workspace_path(request.base_image, must_exist=True)
        )
        face_image = (
            request.face_image
            if request.face_image.startswith(("http://", "https://"))
            else workspace_path(request.face_image, must_exist=True)
        )
    else:
        base_image = ""
        face_image = (
            workspace_path(request.face_image, must_exist=True)
            if request.face_image.strip()
            and not request.face_image.startswith(("http://", "https://"))
            else request.face_image.strip()
        )
    job = enqueue(
        "generate-source-image",
        ["generate-source-image", request.card_id, request.mode],
        lambda request=request, base_image=base_image, face_image=face_image: run_generate_source_image(
            card_id=request.card_id,
            mode=request.mode,
            prompt=request.prompt,
            face_image=face_image,
            base_image=base_image,
            aspect_ratio=request.aspect_ratio,
            provider=request.provider,
            image_model=request.image_model,
        ),
    )
    return job.public()


@app.get("/api/video-flow")
def get_video_flows() -> dict:
    return {"flows": list_flows()}


@app.get("/api/video-flow/{card_id}/state")
def get_video_flow_state(card_id: str) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    # Polls hit this every few seconds — skip ffprobe so the sync handler
    # cannot block the event loop (and starve operator session checks).
    return flow_state(card_id, probe_videos=False)


@app.post("/api/video-flow/{card_id}/draft")
def save_video_flow_draft(card_id: str, request: VideoFlowRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    if request.card_id != card_id:
        raise HTTPException(status_code=400, detail="card_id in body must match URL")
    image = request.image if request.image.startswith(("http://", "https://")) else workspace_path(request.image, must_exist=False)
    draft = save_flow_draft(**video_flow_draft_kwargs(request, image=image))
    return {"draft": draft}


@app.get("/api/video-flow/{card_id}/draft")
def get_video_flow_draft(card_id: str) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    draft = read_flow_draft(card_id)
    if not draft:
        raise HTTPException(status_code=404, detail="No saved draft for this flow")
    return {"draft": draft}


@app.post("/api/video-flow/{card_id}/import-clips")
def import_video_flow_clips(card_id: str, request: VideoFlowImportClipsRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    background = workspace_path(request.background, must_exist=True)
    foreground = workspace_path(request.foreground, must_exist=True)
    try:
        result = import_manual_clips(
            card_id=card_id,
            card_label=request.card_label,
            background=background,
            foreground=foreground,
            model_id=request.model_id.strip() or None,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.post("/api/video-flow/{card_id}/import-picture")
def import_video_flow_picture(card_id: str, request: VideoFlowImportPictureRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    image = workspace_path(request.image, must_exist=True)
    try:
        result = import_picture_still(card_id=card_id, image=image)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.post("/api/video-flow/{card_id}/import-dress")
def import_video_flow_dress(card_id: str, request: VideoFlowImportDressRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    foreground = workspace_path(request.foreground, must_exist=True)
    try:
        result = import_dress_clip(card_id=card_id, foreground=foreground)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.post("/api/video-flow/{card_id}/approve")
def approve_video_flow_step(card_id: str, request: VideoFlowStepAction) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    try:
        result = approve_flow_step(
            card_id,
            request.step,
            mesh_tracker=request.mesh_tracker,
            picture_choice=request.picture_choice,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.post("/api/video-flow/{card_id}/feedback")
def post_video_flow_feedback(card_id: str, request: VideoFlowFeedbackRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    message = request.message.strip()
    if not message:
        raise HTTPException(status_code=400, detail="Feedback is empty")
    try:
        record_game_feedback(card_id, message)
    except RuntimeError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"ok": True}


@app.post("/api/video-flow/{card_id}/reject")
def reject_video_flow_step(card_id: str, request: VideoFlowStepAction) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    result = reject_flow_step(card_id, request.step)
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.post("/api/video-flow/{card_id}/boomerang")
def post_video_flow_boomerang(card_id: str, request: VideoFlowBoomerangRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    try:
        if request.skip:
            result = skip_boomerang_step(card_id, card_label=request.card_label)
        else:
            result = apply_boomerang_step(
                card_id,
                card_label=request.card_label,
                seconds=request.seconds,
            )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.post("/api/video-flow/{card_id}/boomerang/reset")
def post_video_flow_boomerang_reset(
    card_id: str, request: VideoFlowBoomerangResetRequest
) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    try:
        result = reset_boomerang_step(card_id, card_label=request.card_label)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    cancel_stale_video_flow_jobs(card_id)
    return result


@app.get("/api/video-flow/{card_id}/symbol-points")
def get_symbol_points(card_id: str) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    mesh_path = MESH_DIR / f"{card_id}.json"
    if not mesh_path.exists():
        raise HTTPException(status_code=404, detail="Mesh not found")
    points = read_symbol_points(mesh_path)
    return {
        "points": points,
        "required": SYMBOL_POINT_COUNT,
        "complete": len(points) == SYMBOL_POINT_COUNT,
    }


@app.post("/api/video-flow/{card_id}/symbol-points")
def save_symbol_points(card_id: str, request: SymbolPointsRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    mesh_path = MESH_DIR / f"{card_id}.json"
    if not mesh_path.exists():
        raise HTTPException(status_code=404, detail="Mesh not found — generate mesh first")
    try:
        write_symbol_points(
            mesh_path,
            [{"u": point.u, "v": point.v} for point in request.points],
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        return approve_flow_step(card_id, "symbols")
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/jobs/video-flow/step")
def video_flow_step_job(request: VideoFlowStepRequest) -> dict:
    # Mesh / symbols / compress only need the published card — source image is optional.
    # Picture needs her photo too. A blank path used to become the project folder,
    # so re-running after a girl change ignored the new photo.
    # Resolve that fallback before the staleness checks. A blank or "/" image
    # would otherwise skip them, or compare Path("/") instead of her main picture.
    image_required = request.step in ("picture", "background", "dress", "card")
    raw_image = request.image.strip()
    if not raw_image or raw_image == "/":
        raw_image = main_picture_workspace_path(request.model_id)
    try:
        validate_step_enqueue(
            request.card_id, request.step, force=request.force, image=raw_image
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if raw_image.startswith(("http://", "https://")):
        image = raw_image
    elif raw_image:
        if raw_image == "/":
            if image_required:
                raise HTTPException(
                    status_code=400,
                    detail="Pick her photo in Setup before running this step.",
                )
            image = ""
        else:
            resolved = workspace_path(raw_image, must_exist=False)
            if resolved == ROOT or resolved.is_dir() or (image_required and not resolved.is_file()):
                raise HTTPException(
                    status_code=400,
                    detail="Pick her photo in Setup. The source image is missing or is the project folder.",
                )
            image = resolved
    elif image_required:
        raise HTTPException(
            status_code=400,
            detail="Pick her photo in Setup before running this step.",
        )
    else:
        image = ""
    dress_reference = request.dress_reference_image.strip()
    if dress_reference and not dress_reference.startswith(("http://", "https://")):
        dress_reference = str(workspace_path(dress_reference, must_exist=True))
    save_flow_draft(**video_flow_draft_kwargs(request, image=image or request.image))
    job = enqueue(
        "video-flow-step",
        ["video-flow-step", request.step, request.card_id],
        lambda image=image, dress_reference=dress_reference, request=request: run_video_flow_step(
            step=request.step,
            image=image,
            theme=request.theme,
            background_motion_prompt=request.background_motion_prompt,
            foreground_motion_prompt=request.foreground_motion_prompt,
            dress_prompt=request.dress_prompt,
            card_id=request.card_id,
            card_label=request.card_label,
            model=request.model,
            resolution=request.resolution,
            image_field=request.image_field,
            endpoint=request.endpoint,
            video_field=request.video_field,
            enhance_dress_prompt=request.enhance_dress_prompt,
            tracker=request.tracker,
            write_webm=request.write_webm,
            dress_reference_image=dress_reference,
            mesh_tune=request.mesh_tune.model_dump(),
            force=request.force,
            provider=request.provider,
            background_video_model=request.background_video_model,
            dress_video_model=request.dress_video_model,
            compress_preset=request.compress_preset,
            model_id=request.model_id,
            picture_prompt=request.picture_prompt,
            picture_prompts=request.picture_prompts,
            picture_variation_count=request.picture_variation_count,
            picture_compare_mode=request.picture_compare_mode,
            picture_models=request.picture_models,
            overlap_prompt=request.overlap_prompt if "overlap_prompt" in request.model_fields_set else None,
            overlap_prompt_enabled=(
                request.overlap_prompt_enabled
                if "overlap_prompt_enabled" in request.model_fields_set
                else None
            ),
        ),
    )
    return job.public()


@app.post("/api/jobs/video-flow/mesh-candidate")
def video_flow_mesh_candidate_job(request: MeshCandidateRequest) -> dict:
    if not re.fullmatch(r"[a-z0-9_]+", request.card_id):
        raise HTTPException(status_code=400, detail="Invalid card id")
    job = enqueue(
        "video-flow-mesh-candidate",
        ["video-flow-mesh-candidate", request.tracker, request.card_id],
        lambda request=request: run_mesh_candidate_generation(
            card_id=request.card_id,
            card_label=request.card_label,
            tracker=request.tracker,
            mesh_tune=request.mesh_tune.model_dump(),
            force=request.force,
        ),
    )
    return job.public()


@app.post("/api/jobs/video-flow")
def video_flow_job(request: VideoFlowRequest) -> dict:
    image = request.image if request.image.startswith(("http://", "https://")) else workspace_path(request.image, must_exist=True)
    job = enqueue(
        "video-flow",
        ["backend.services.video_flow.video_flow"],
        lambda image=image, request=request: run_video_flow(
            image=image,
            background_motion_prompt=request.background_motion_prompt,
            foreground_motion_prompt=request.foreground_motion_prompt,
            dress_prompt=request.dress_prompt,
            card_id=request.card_id,
            card_label=request.card_label,
            model=request.model,
            resolution=request.resolution,
            image_field=request.image_field,
            endpoint=request.endpoint,
            video_field=request.video_field,
            enhance_dress_prompt=request.enhance_dress_prompt,
            tracker=request.tracker,
            write_webm=request.write_webm,
        ),
    )
    return job.public()


class FoilPackageRequest(BaseModel):
    name: str = ""
    kind: str = ""


@app.get("/api/jobs/models/{model_id}/foil-packages")
def get_foil_packages(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    from backend.services.foil_packages import list_packages

    model = get_model(db, MODELS_DIR, model_id)
    return {"packages": list_packages(model.id)}


@app.delete("/api/jobs/models/{model_id}/foil-packages")
def delete_foil_package(
    model_id: str,
    request: FoilPackageRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    from backend.services.foil_packages import delete_package

    model = get_model(db, MODELS_DIR, model_id)
    delete_package(model.id, request.name)
    return {"ok": True}


@app.post("/api/jobs/models/{model_id}/foil-packages/use")
def use_foil_package(
    model_id: str,
    request: FoilPackageRequest,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    """Render one saved package onto foil 1 or foil 2."""
    from backend.services.foil_n8n import FOIL_KINDS
    from backend.services.foil_packages import apply_package, resolve_package

    if request.kind not in FOIL_KINDS:
        raise HTTPException(status_code=400, detail="kind must be pack-face or pack-face-2")
    model = get_model(db, MODELS_DIR, model_id)
    resolve_package(model.id, request.name)
    job = enqueue(
        "foil-package",
        ["foil-package", model.id, request.kind, request.name],
        lambda model_id=model.id, name=request.name, kind=request.kind: apply_package(
            model_id=model_id,
            name=name,
            kind=kind,
            models_dir=MODELS_DIR,
        ),
    )
    return job.public()


@app.get("/api/jobs/foil-n8n/status")
def foil_n8n_status() -> dict:
    from backend.services.foil_n8n import webhook_status

    return webhook_status()


@app.post("/api/jobs/models/{model_id}/foil-n8n")
async def post_foil_n8n(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
    kind: str = Form(...),
    start: float = Form(0),
    name: str = Form(""),
    code: str = Form(""),
    keyer: str = Form(""),
) -> dict:
    """Trim an uploaded clip to 4 seconds and run the foil n8n workflow."""
    import secrets

    from backend.services.foil_n8n import run_foil_pack_n8n, save_source
    from backend.services.foil_packages import pack_folder_base
    from backend.services.influencer_n8n import normalize_keyer, require_label

    if start != start or start < 0 or start > 60 * 60:
        raise HTTPException(status_code=400, detail="start must be between 0 and 3600 seconds")
    model = get_model(db, MODELS_DIR, model_id)
    influencer_name = require_label(name or model.influencerName or model.label or model.id, "Name")
    influencer_code = require_label(code or model.id, "Code")
    folder_base = pack_folder_base(influencer_name, running_season_acronym(db))
    chosen_keyer = normalize_keyer(keyer)
    source = save_source(ROOT, model.id, kind, file.filename or "", await file.read())
    job_id = uuid.uuid4().hex[:12]
    token = secrets.token_urlsafe(24)
    job = enqueue(
        "foil-n8n",
        ["foil-n8n", model.id, kind, f"{start:.3f}", influencer_name, influencer_code, folder_base],
        lambda source=source, model_id=model.id, kind=kind, start=start, influencer_name=influencer_name, influencer_code=influencer_code, folder_base=folder_base, job_id=job_id, token=token: run_foil_pack_n8n(
            models_dir=MODELS_DIR,
            model_id=model_id,
            kind=kind,
            source=source,
            start=start,
            name=influencer_name,
            code=influencer_code,
            job_id=job_id,
            progress_token=token,
            folder_base=folder_base,
        ),
        job_id=job_id,
        progress_token=token,
        key_provider=chosen_keyer,
        folder_base=folder_base,
    )
    return job.public()


@app.post("/api/internal/influencer-run")
async def post_internal_influencer_run(
    request: Request,
    db: Annotated[Session, Depends(get_session)],
) -> dict:
    """n8n's form asks the Mac to run the creator steps. Docker cannot start After Effects."""
    import asyncio
    import secrets

    from backend.services.foil_packages import pack_folder_base
    from backend.services.influencer_n8n import FORM_RUN_TOKEN, normalize_keyer, require_label, run_form_steps

    token = request.headers.get("x-progress-token", "")
    if not token or not secrets.compare_digest(token, FORM_RUN_TOKEN):
        raise HTTPException(status_code=404, detail="Job not found")
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Body must be JSON") from exc
    name = require_label(str(payload.get("name") or ""), "Name")
    card = require_label(str(payload.get("id") or payload.get("code") or ""), "Id")
    clip_path = Path(str(payload.get("clip") or ""))
    if not clip_path.is_file():
        raise HTTPException(status_code=400, detail="Clip file was not found")
    folder_base = str(payload.get("folderBase") or payload.get("folder_base") or "").strip()
    if not folder_base:
        folder_base = pack_folder_base(name, running_season_acronym(db))
    try:
        line = await asyncio.to_thread(
            run_form_steps,
            clip=clip_path,
            name=name,
            card_id=card,
            key_provider=normalize_keyer(str(payload.get("keyer") or "")),
            folder_base=folder_base,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {"ok": True, "line": line}


@app.post("/api/jobs/models/{model_id}/influencer-n8n")
async def post_influencer_n8n(
    model_id: str,
    db: Annotated[Session, Depends(get_session)],
    file: UploadFile = File(...),
    name: str = Form(""),
    card_id: str = Form(""),
    keyer: str = Form(""),
) -> dict:
    """Send an influencer name, id, and clip through the n8n creator steps."""
    import secrets

    from backend.services.foil_packages import pack_folder_base
    from backend.services.influencer_n8n import (
        normalize_keyer,
        require_label,
        run_influencer_n8n,
        save_clip,
    )

    model = get_model(db, MODELS_DIR, model_id)
    influencer_name = require_label(name or (model.influencerName or ""), "Name")
    influencer_id = require_label(card_id or model.id, "Id")
    folder_base = pack_folder_base(influencer_name, running_season_acronym(db))
    chosen_keyer = normalize_keyer(keyer)
    clip = save_clip(ROOT, model.id, file.filename or "", await file.read())
    job_id = uuid.uuid4().hex[:12]
    token = secrets.token_urlsafe(24)
    job = enqueue(
        "influencer-n8n",
        ["influencer-n8n", model.id, influencer_id, influencer_name, folder_base],
        lambda clip=clip, influencer_name=influencer_name, influencer_id=influencer_id, folder_base=folder_base, job_id=job_id, token=token: run_influencer_n8n(
            clip=clip,
            name=influencer_name,
            card_id=influencer_id,
            job_id=job_id,
            progress_token=token,
            folder_base=folder_base,
        ),
        job_id=job_id,
        progress_token=token,
        key_provider=chosen_keyer,
        folder_base=folder_base,
    )
    return job.public()


def _progress_job(job_id: str, token: str) -> Job:
    import secrets

    with jobs_lock:
        job = jobs.get(job_id)
        if job is None or not token or not secrets.compare_digest(token, job.progress_token):
            raise HTTPException(status_code=404, detail="Job not found")
        return job


@app.post("/api/jobs/{job_id}/progress")
async def post_job_progress(job_id: str, request: Request) -> dict:
    """Live line from the n8n workflow, shown on the page that is waiting."""
    import secrets

    from backend.services.influencer_n8n import note_progress

    token = request.headers.get("x-progress-token", "")
    job = _progress_job(job_id, token)
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Progress body must be JSON") from exc
    line = str(payload.get("line") or "").strip()
    if line:
        with jobs_lock:
            job.logs.append(line)
        note_progress(job_id, line)
    return {"ok": True}


@app.post("/api/jobs/{job_id}/progress/run")
async def post_job_progress_run(job_id: str, request: Request) -> dict:
    """n8n asks the Mac to run the steps when the workflow cannot launch After Effects."""
    import asyncio

    from backend.services.influencer_n8n import (
        host_progress_url_for,
        note_progress,
        run_hosted_steps,
    )

    token = request.headers.get("x-progress-token", "")
    job = _progress_job(job_id, token)
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Progress body must be JSON") from exc
    name = str(payload.get("name") or "")
    card = str(payload.get("id") or payload.get("card_id") or "")
    kind = str(payload.get("kind") or "")
    pack_model_id = str(payload.get("model_id") or "")
    folder_base = str(payload.get("folderBase") or payload.get("folder_base") or "").strip() or job.folder_base
    clip_path = Path(str(payload.get("clip") or ""))
    if not clip_path.is_file():
        raise HTTPException(status_code=400, detail="Clip file was not found")

    def report_line(line: str) -> None:
        text = line.strip()
        if not text:
            return
        with jobs_lock:
            job.logs.append(text)
        note_progress(job_id, text)

    try:
        line = await asyncio.to_thread(
            run_hosted_steps,
            clip=clip_path,
            name=name,
            card_id=card,
            progress_url=host_progress_url_for(job_id),
            progress_token=token,
            kind=kind,
            model_id=pack_model_id,
            models_dir=MODELS_DIR,
            report_line=report_line,
            key_provider=job.key_provider or "byebg",
            folder_base=folder_base,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {"ok": True, "line": line}


@app.get("/api/jobs")
def list_jobs() -> dict:
    with jobs_lock:
        ordered = sorted(jobs.values(), key=lambda item: item.created_at, reverse=True)
        return {"jobs": [job.public() for job in ordered]}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    with jobs_lock:
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        return job.public()


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str) -> dict:
    with jobs_lock:
        job = jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        job.status = "cancelled"
    return job.public()
