from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone
from typing import Annotated
from uuid import UUID

import jwt
from fastapi import Cookie, Depends, Header, Request, Response, status
from loguru import logger
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api_errors import ApiException
from app.config import get_settings
from app.database import get_db
from app.models import User


def create_csrf_token(secret_key: str | None = None) -> str:
    secret = (
        secret_key or get_settings().jwt_secret.get_secret_value()
    ).encode("utf-8")
    nonce = secrets.token_urlsafe(32)
    signature = hmac.new(secret, nonce.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{nonce}.{signature}"


def is_valid_csrf_token(token: str, secret_key: str | None = None) -> bool:
    nonce, separator, supplied_signature = token.rpartition(".")
    if not separator or not nonce or not supplied_signature:
        return False
    try:
        nonce_bytes = nonce.encode("ascii")
    except UnicodeEncodeError:
        return False
    secret = (
        secret_key or get_settings().jwt_secret.get_secret_value()
    ).encode("utf-8")
    expected_signature = hmac.new(
        secret,
        nonce_bytes,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(supplied_signature, expected_signature)


def create_access_token(user_id: UUID) -> str:
    settings = get_settings()
    issued_at = datetime.now(timezone.utc)
    expires_at = issued_at + timedelta(minutes=settings.access_token_expire_minutes)
    return jwt.encode(
        {
            "sub": str(user_id),
            "iat": issued_at,
            "exp": expires_at,
        },
        settings.jwt_secret.get_secret_value(),
        algorithm=settings.jwt_algorithm,
    )


def set_auth_cookies(response: Response, *, token: str, csrf_token: str) -> None:
    """Write the auth + CSRF cookies with the full session lifetime."""
    settings = get_settings()
    max_age = settings.access_token_expire_minutes * 60
    secure = settings.app_env.casefold() != "development"
    response.set_cookie(
        key=settings.auth_cookie_name,
        value=token,
        max_age=max_age,
        httponly=True,
        secure=secure,
        samesite=settings.auth_cookie_samesite,
        path="/",
    )
    response.set_cookie(
        key=settings.csrf_cookie_name,
        value=csrf_token,
        max_age=max_age,
        httponly=False,
        secure=secure,
        samesite=settings.auth_cookie_samesite,
        path="/",
    )


def should_renew_auth_cookie(claims: dict | None) -> bool:
    """Sliding sessions: renew once less than half the lifetime remains."""
    if not claims:
        return False
    expires_at = claims.get("exp")
    if not isinstance(expires_at, (int, float)):
        return False
    remaining = expires_at - datetime.now(timezone.utc).timestamp()
    return remaining < get_settings().access_token_expire_minutes * 60 / 2


async def get_authenticated_user(
    request: Request,
    session: Annotated[AsyncSession, Depends(get_db)],
    token: Annotated[
        str | None,
        Cookie(alias=get_settings().auth_cookie_name),
    ] = None,
    csrf_token: Annotated[
        str | None,
        Cookie(alias=get_settings().csrf_cookie_name),
    ] = None,
) -> User | None:
    if token is None:
        return None

    user, claims = await _get_user_for_token(token, session)
    if user is not None and should_renew_auth_cookie(claims):
        # A party game easily outlives the token's fixed lifetime. Handlers
        # that return their own Response (redirects, templates) do not
        # inherit cookies set inside dependencies, so park the renewal on
        # request.state — the middleware in main.py writes the cookies onto
        # whatever response leaves the app.
        request.state.auth_renewal = {
            "user_id": user.id,
            "csrf_token": csrf_token if csrf_token is not None else create_csrf_token(),
        }
    return user


async def get_authenticated_user_from_header(
    session: Annotated[AsyncSession, Depends(get_db)],
    authorization: Annotated[
        str | None,
        Header(alias="Authorization"),
    ] = None,
) -> User | None:
    if authorization is None:
        return None
    parts = authorization.split()
    if len(parts) != 2 or parts[0].casefold() != "bearer":
        return None
    user, _claims = await _get_user_for_token(parts[1], session)
    return user


async def _get_user_for_token(
    token: str,
    session: AsyncSession,
) -> tuple[User | None, dict | None]:
    settings = get_settings()
    try:
        claims = jwt.decode(
            token,
            settings.jwt_secret.get_secret_value(),
            algorithms=[settings.jwt_algorithm],
            options={"require": ["exp", "iat", "sub"]},
        )
        subject = claims.get("sub")
        if not isinstance(subject, str):
            return None, None
        user_id = UUID(subject)
    except (jwt.InvalidTokenError, ValueError):
        return None, None

    try:
        user = await session.scalar(select(User).where(User.id == user_id))
    except SQLAlchemyError as exc:
        logger.exception("Database error while validating an authenticated user")
        raise ApiException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="service_unavailable",
            message="Authentication service is temporarily unavailable.",
        ) from exc

    if user is None or not user.is_active:
        return None, claims
    return user, claims


async def get_current_user(
    user: Annotated[User | None, Depends(get_authenticated_user)],
) -> User:
    if user is None:
        raise ApiException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="authentication_required",
            message="A valid authentication cookie is required.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


async def get_current_user_from_header(
    user: Annotated[
        User | None,
        Depends(get_authenticated_user_from_header),
    ],
) -> User:
    if user is None:
        raise ApiException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="authentication_required",
            message="A valid bearer token is required.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


async def require_csrf_token(
    csrf_cookie: Annotated[
        str | None,
        Cookie(alias=get_settings().csrf_cookie_name),
    ] = None,
    csrf_header: Annotated[
        str | None,
        Header(alias="X-CSRF-Token"),
    ] = None,
) -> None:
    if csrf_cookie is None or csrf_header is None:
        raise ApiException(
            status_code=status.HTTP_403_FORBIDDEN,
            code="csrf_validation_failed",
            message="A valid CSRF token is required.",
        )
    try:
        cookie_bytes = csrf_cookie.encode("ascii")
        header_bytes = csrf_header.encode("ascii")
    except UnicodeEncodeError:
        cookie_bytes = b""
        header_bytes = b""

    if not hmac.compare_digest(cookie_bytes, header_bytes) or not is_valid_csrf_token(
        csrf_header
    ):
        raise ApiException(
            status_code=status.HTTP_403_FORBIDDEN,
            code="csrf_validation_failed",
            message="A valid CSRF token is required.",
        )
