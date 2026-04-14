# -*- coding: utf-8 -*-
"""
NativeAgents Workspace Backend — FastAPI entry point.

A workspace is an ONM network with workspace-specific mods loaded.
"""

import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import config
from app.routers import browser, events, files, network, workspaces

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Auto-create tables for SQLite (dev mode) — production uses Alembic.
    from app.database import engine, Base, SessionLocal, _is_sqlite
    if _is_sqlite:
        from app import models  # noqa: F401 — ensure all models are registered
        Base.metadata.create_all(bind=engine)
        logger.info("SQLite: auto-created tables")

        # Auto-provision a default workspace for local standalone mode
        _ensure_default_workspace(SessionLocal)

    yield
    # Shutdown: close Playwright browser
    from app.browser import BrowserManager
    await BrowserManager.get().shutdown()


def _ensure_default_workspace(SessionLocal):
    """Create a default workspace if none exists (local/standalone mode)."""
    import secrets
    from datetime import datetime, timezone
    from sqlalchemy import select

    db = SessionLocal()
    try:
        from app.models import Workspace, Channel
        existing = db.execute(select(Workspace).limit(1)).scalar_one_or_none()
        if existing:
            logger.info("Default workspace exists: slug=%s id=%s", existing.slug, existing.id)
            return

        slug = "local"
        token = "local-dev-token"
        now = datetime.now(timezone.utc)

        workspace = Workspace(
            slug=slug,
            name="Local Workspace",
            creator_email="local@localhost",
            password_hash=token,
            settings={},
            status="active",
        )
        db.add(workspace)
        db.flush()

        channel = Channel(
            workspace_id=workspace.id,
            name=f"session-{secrets.token_hex(4)}",
            title="Session 1",
            created_by="local@localhost",
            master_agent=None,
            status="active",
        )
        db.add(channel)
        db.commit()
        logger.info("Created default workspace: slug=%s id=%s token=%s", slug, workspace.id, token)
    except Exception as e:
        db.rollback()
        logger.error("Failed to create default workspace: %s", e)
    finally:
        db.close()


app = FastAPI(
    title="NativeAgents Workspace",
    description="Managed agent collaboration environment built on the NativeAgents Network Model",
    version="0.1.0",
    lifespan=lifespan,
)

# CORS
origins = [o.strip() for o in config.CORS_ORIGINS.split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Routers
app.include_router(browser.router)
app.include_router(events.router)
app.include_router(files.router)
app.include_router(network.router)
app.include_router(workspaces.router)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.get("/.well-known/nativeagents.json")
async def network_manifest():
    """ONM network manifest — standard discovery endpoint."""
    base_url = os.environ.get(
        "WORKSPACE_ENDPOINT",
        f"http://{config.HOST}:{config.PORT}",
    )
    return {
        "onm_version": "1.0",
        "name": "NativeAgents Workspace",
        "transports": [
            {"type": "http", "url": f"{base_url}/v1"},
        ],
        "auth": {
            "methods": ["token"],
        },
        "capabilities": ["channels", "files", "events", "presence"],
        "mods": ["messaging", "file_storage", "browser"],
    }
