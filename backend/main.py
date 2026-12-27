from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from functools import partial
from pathlib import Path
from typing import Annotated, Any

from fastapi import Depends, FastAPI, HTTPException, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.templating import Jinja2Templates
from loguru import logger
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request

from app.admin_api import router as admin_router, user_management_router
from app.api_errors import api_exception_handler, request_validation_exception_handler
from app.config import get_settings
from app.database import engine, get_db, AsyncSessionLocal
from app.game_generation import (
    GameGeneration,
    GameGenerationUnavailable,
    StaleGameGeneration,
    create_redis_client,
)
from app.auth import router as auth_router
from app.continuous_game_api import (
    router as continuous_game_router,
    write_router as continuous_game_write_router,
)
from app.game_sessions import GameSessions
from app.game_segments import GameSegments
from app.game_victories import GameVictories
from app.i18n import load_translations
from app.models import User
from app.periodic_task import AsyncPeriodicTask
from app.security import create_access_token, get_authenticated_user, set_auth_cookies

settings = get_settings()
PENDING_VICTORY_RETRY_INTERVAL_SECONDS = 40


def page_context(**extra: Any) -> dict[str, Any]:
    """Template context shared by all pages: language plus localized strings."""
    return {**load_translations(settings.language).template_context(), **extra}


@asynccontextmanager
async def lifespan(application: FastAPI) -> AsyncGenerator[None, None]:
    """Initialize the individual-session game services for the application."""
    logger.info("Starting {}", settings.app_name)
    periodic_tasks: list[AsyncPeriodicTask] = []
    redis_client = None
    try:
        # Fail fast on a missing or malformed locale file, before any other startup work.
        load_translations(settings.language)
        await check_database_connection()
        application.state.game_settings = settings
        redis_client = create_redis_client(settings.redis_url)
        try:
            application.state.game_generation = await GameGeneration.load_current(
                redis_client
            )
            application.state.game_sessions = GameSessions(application.state.game_generation)
            application.state.game_segments = GameSegments(application.state.game_sessions)
            application.state.game_victories = await GameVictories.create(
                application.state.game_sessions,
                AsyncSessionLocal,
            )
        except (RedisError, GameGenerationUnavailable):
            logger.exception(
                "Application startup failed: Redis generation is unavailable"
            )
            raise
        logger.info(
            "Using game generation {}",
            application.state.game_generation.generation_id,
        )
        periodic_tasks.append(
            AsyncPeriodicTask(
                interval=PENDING_VICTORY_RETRY_INTERVAL_SECONDS,
                task_func=partial(retry_pending_victories, application),
            )
        )

        for task in periodic_tasks:
            task.start()

        yield
    finally:
        try:
            for task in periodic_tasks:
                try:
                    await task.stop()
                except Exception:
                    logger.exception("Error stopping periodic task")
        finally:
            try:
                if redis_client is not None:
                    await redis_client.aclose()
            finally:
                await engine.dispose()
                logger.info("Stopped {}", settings.app_name)


async def check_database_connection() -> None:
    try:
        async with engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
    except SQLAlchemyError:
        logger.exception("Application startup failed: database is unavailable")
        raise


async def retry_pending_victories(application: FastAPI) -> None:
    """Process pending victories from the queue using the generation guard."""
    game_victories: GameVictories = application.state.game_victories
    try:
        await game_victories.retry_pending()
    except StaleGameGeneration:
        logger.warning(
            "Skipping pending-victory retry: worker belongs to stale game generation"
        )
    except (RedisError, SQLAlchemyError):
        logger.exception("Error processing pending victories; will retry next cycle")


app = FastAPI(
    title=settings.app_name,
    lifespan=lifespan,
    exception_handlers={
        StarletteHTTPException: api_exception_handler,
        RequestValidationError: request_validation_exception_handler,
    },
)


@app.middleware("http")
async def renew_auth_cookies(request: Request, call_next):
    """Sliding sessions: write renewed auth cookies onto any response
    (redirects, templates and JSON alike) when the authentication
    dependency marked a renewal on request.state."""
    response = await call_next(request)
    renewal = getattr(request.state, "auth_renewal", None)
    if renewal is not None:
        set_auth_cookies(
            response,
            token=create_access_token(renewal["user_id"]),
            csrf_token=renewal["csrf_token"],
        )
    return response


@app.middleware("http")
async def fence_stale_game_worker(request: Request, call_next):
    game_generation: GameGeneration | None = getattr(
        request.app.state,
        "game_generation",
        None,
    )
    if game_generation is not None:
        try:
            await game_generation.assert_current()
        except StaleGameGeneration:
            logger.warning(
                "Rejected request from worker with stale game generation {}",
                game_generation.generation_id,
            )
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={
                    "error": {
                        "code": "game_state_unavailable",
                        "message": "Game state is temporarily unavailable.",
                        "details": None,
                    }
                },
            )
        except RedisError:
            logger.exception("Rejected request: Redis game state is unavailable")
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={
                    "error": {
                        "code": "game_state_unavailable",
                        "message": "Game state is temporarily unavailable.",
                        "details": None,
                    }
                },
            )
    return await call_next(request)


app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(user_management_router)
app.include_router(continuous_game_router)
app.include_router(continuous_game_write_router)
project_root = Path(__file__).resolve().parents[1]
templates = Jinja2Templates(
    directory=[
        project_root / "frontend" / "templates",
        project_root / "frontend" / "static" / "img",
    ]
)
app.mount(
    "/static",
    StaticFiles(directory=project_root / "frontend" / "static"),
    name="static",
)


@app.get("/", include_in_schema=False)
async def root(
    user: Annotated[User | None, Depends(get_authenticated_user)],
) -> RedirectResponse:
    destination = "/game/" if user is not None else "/login/"
    return RedirectResponse(url=destination, status_code=status.HTTP_303_SEE_OTHER)


@app.get("/login/", response_class=HTMLResponse, include_in_schema=False)
async def login_page(request: Request) -> HTMLResponse:
    return templates.TemplateResponse(
        request=request,
        name="login.html",
        context=page_context(),
    )


@app.get("/register/", response_class=HTMLResponse, include_in_schema=False)
async def register_page(request: Request) -> HTMLResponse:
    return templates.TemplateResponse(
        request=request,
        name="register.html",
        context=page_context(),
    )


@app.get("/game/", response_class=HTMLResponse, include_in_schema=False)
async def game_page(
    request: Request,
    user: Annotated[User | None, Depends(get_authenticated_user)],
) -> Response:
    if user is None:
        return RedirectResponse(url="/login/", status_code=status.HTTP_303_SEE_OTHER)

    return templates.TemplateResponse(
        request=request,
        name="game.html",
        context=page_context(
            username=user.username,
            csrf_cookie_name=settings.csrf_cookie_name,
            frontend_sync_interval=settings.frontend_sync_interval,
        ),
    )


@app.get("/health", tags=["health"])
async def health_check(
    session: Annotated[AsyncSession, Depends(get_db)],
) -> dict[str, str]:
    try:
        await session.execute(text("SELECT 1"))
    except SQLAlchemyError as exc:
        logger.exception("Health check failed: database is unavailable")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Database is unavailable",
        ) from exc

    logger.info("Health check passed")
    return {"status": "ok"}
