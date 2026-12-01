from __future__ import annotations

import csv
import re
import unicodedata
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, status
from loguru import logger
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api_errors import ApiException
from app.database import get_db
from app.models import DictionaryWord, GameResult, User
from app.schemas import (
    DictionaryImportRequest,
    DictionaryImportResponse,
    DictionaryWordEditResponse,
    DictionaryWordsRequest,
    DictionaryWordsStatsResponse,
    UserManagementRequest,
    UserManagementResponse,
)
from app.security import get_current_user, get_current_user_from_header


router = APIRouter(
    prefix="/admin",
    tags=["admin"],
    dependencies=[Depends(get_current_user)],
)
user_management_router = APIRouter(tags=["admin"])

_WORDS_DIRECTORY = Path(__file__).resolve().parents[1] / "migrations" / "words"
_CSV_FILENAME = re.compile(r"^[A-Za-z0-9_-]+\.csv$")


@router.post(
    "/dictionary/",
    response_model=DictionaryImportResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Add dictionary words",
)
async def add_dictionary_words(
    payload: DictionaryImportRequest,
    user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> DictionaryImportResponse:
    if user.username != "administrator":
        raise ApiException(
            status_code=status.HTTP_403_FORBIDDEN,
            code="admin_required",
            message="Only the admin user can add dictionary words.",
        )

    words = [
        {
            "word_text": item.word,
            "definition": item.description,
            "language_code": item.language,
            "letter_count": len(item.word),
        }
        for item in payload.dictionary
    ]
    statement = (
        insert(DictionaryWord)
        .values(words)
        .on_conflict_do_nothing(
            index_elements=[
                DictionaryWord.language_code,
                DictionaryWord.word_text,
            ]
        )
    )

    try:
        result = await session.execute(statement)
        await session.commit()
    except SQLAlchemyError as exc:
        await session.rollback()
        logger.exception("Could not add dictionary words")
        raise ApiException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="service_unavailable",
            message="Dictionary words could not be added at this time.",
        ) from exc

    return DictionaryImportResponse(added=result.rowcount or 0) # pyright: ignore[reportAttributeAccessIssue]


@router.post(
    "/dict_file/",
    response_model=DictionaryImportResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Import dictionary words from a server CSV file",
)
async def add_dictionary_words_from_file(
    filename: Annotated[str, Query(min_length=5, max_length=80)],
    language: Annotated[Literal["ru", "en"], Query()],
    user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> DictionaryImportResponse:
    if user.username != "administrator":
        raise ApiException(
            status_code=status.HTTP_403_FORBIDDEN,
            code="admin_required",
            message="Only the admin user can add dictionary words.",
        )

    if not _CSV_FILENAME.fullmatch(filename):
        raise ApiException(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="bad_request",
            message="The filename must be a CSV file name without a directory path.",
        )

    words_directory = _WORDS_DIRECTORY / ("en" if language == "en" else "")
    resolved_directory = words_directory.resolve()
    path = (resolved_directory / filename).resolve()
    if path.parent != resolved_directory:
        raise ApiException(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="bad_request",
            message="The filename must be a CSV file name without a directory path.",
        )
    if not path.is_file():
        raise ApiException(
            status_code=status.HTTP_404_NOT_FOUND,
            code="not_found",
            message="The requested dictionary file was not found.",
        )

    words: list[dict[str, str | int]] = []
    try:
        with path.open(encoding="utf-8-sig", newline="") as source:
            reader = csv.reader(
                source,
                delimiter=";",
                skipinitialspace=True,
                strict=True,
            )
            for line_number, fields in enumerate(reader, start=1):
                if len(fields) != 2:
                    raise ValueError(
                        f"Line {line_number} must contain two semicolon-separated columns."
                    )
                word = unicodedata.normalize("NFC", fields[0].strip())
                definition = fields[1].strip()
                if not word or len(word) > 100:
                    raise ValueError(
                        f"Line {line_number} must contain a word of 1 to 100 characters."
                    )
                if not definition:
                    raise ValueError(f"Line {line_number} has an empty clue.")
                words.append(
                    {
                        "word_text": word,
                        "definition": definition,
                        "language_code": language,
                        "letter_count": len(word),
                    }
                )
    except UnicodeDecodeError as exc:
        raise ApiException(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="bad_request",
            message="The dictionary file must use UTF-8 encoding.",
        ) from exc
    except (OSError, csv.Error, ValueError) as exc:
        raise ApiException(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="bad_request",
            message=f"Could not parse the dictionary CSV: {exc}",
        ) from exc

    if not words:
        raise ApiException(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="bad_request",
            message="The dictionary file is empty.",
        )

    statement = (
        insert(DictionaryWord)
        .values(words)
        .on_conflict_do_nothing(
            index_elements=[
                DictionaryWord.language_code,
                DictionaryWord.word_text,
            ]
        )
    )
    try:
        result = await session.execute(statement)
        await session.commit()
    except SQLAlchemyError as exc:
        await session.rollback()
        logger.exception("Could not import dictionary words from {}", filename)
        raise ApiException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="service_unavailable",
            message="Dictionary words could not be added at this time.",
        ) from exc

    return DictionaryImportResponse(added=result.rowcount or 0) # pyright: ignore[reportAttributeAccessIssue]


@router.post(
    "/words/",
    response_model=DictionaryWordsStatsResponse | DictionaryWordEditResponse,
    summary="Get dictionary statistics or edit a word definition",
)
async def manage_dictionary_words(
    payload: DictionaryWordsRequest,
    user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> DictionaryWordsStatsResponse | DictionaryWordEditResponse:
    if user.username != "administrator":
        raise ApiException(
            status_code=status.HTTP_403_FORBIDDEN,
            code="admin_required",
            message="Only the admin user can manage dictionary words.",
        )

    try:
        if payload.command == "stats":
            rows = await session.execute(
                select(
                    DictionaryWord.is_active,
                    DictionaryWord.language_code,
                    func.count(DictionaryWord.id),
                ).group_by(DictionaryWord.is_active, DictionaryWord.language_code)
            )
            word_counts: dict[str, dict[str, int]] = {
                "active": {},
                "inactive": {},
            }
            for is_active, language, count in rows.all():
                category = "active" if is_active else "inactive"
                word_counts[category][language] = count
            return DictionaryWordsStatsResponse(command="stats", dictionary=word_counts)

        assert payload.word is not None
        assert payload.language is not None
        assert payload.description is not None
        result = await session.execute(
            update(DictionaryWord)
            .where(
                DictionaryWord.word_text == payload.word,
                DictionaryWord.language_code == payload.language,
            )
            .values(definition=payload.description)
        )
        updated = result.rowcount or 0
        if updated == 0:
            raise ApiException(
                status_code=status.HTTP_404_NOT_FOUND,
                code="not_found",
                message="The requested dictionary word was not found.",
            )
        await session.commit()
    except SQLAlchemyError as exc:
        await session.rollback()
        logger.exception("Could not {} dictionary words", payload.command)
        raise ApiException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="service_unavailable",
            message="The requested dictionary operation could not be completed.",
        ) from exc

    return DictionaryWordEditResponse(
        command="edit",
        word=payload.word,
        language=payload.language,
        updated=updated,
    )


@user_management_router.post(
    "/users/manage/",
    response_model=UserManagementResponse,
    summary="Clear game history or delete user accounts",
)
async def manage_users(
    payload: UserManagementRequest,
    user: Annotated[User, Depends(get_current_user)],
    session: Annotated[AsyncSession, Depends(get_db)],
) -> UserManagementResponse:
    if user.username != "administrator":
        raise ApiException(
            status_code=status.HTTP_403_FORBIDDEN,
            code="admin_required",
            message="Only the admin user can manage user accounts.",
        )

    requested_usernames = payload.users
    requested_lower_names = [username.lower() for username in requested_usernames]
    if payload.command == "delete" and "administrator" in requested_lower_names:
        raise ApiException(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="bad_request",
            message="The administrator account cannot be deleted.",
        )

    try:
        result = await session.execute(
            select(User.id, User.username).where(
                func.lower(User.username).in_(requested_lower_names)
            )
        )
        matched_users = result.all()
        user_ids = [user_id for user_id, _ in matched_users]
        matched_names = {username.lower() for _, username in matched_users}
        users_not_found = [
            username
            for username in requested_usernames
            if username.lower() not in matched_names
        ]

        game_results_removed = 0
        users_deleted = 0
        if user_ids:
            history_result = await session.execute(
                delete(GameResult).where(GameResult.winner_user_id.in_(user_ids))
            )
            game_results_removed = history_result.rowcount or 0

            if payload.command == "clear":
                await session.execute(
                    update(User).where(User.id.in_(user_ids)).values(score=0)
                )
            else:
                delete_result = await session.execute(
                    delete(User).where(User.id.in_(user_ids))
                )
                users_deleted = delete_result.rowcount or 0

        await session.commit()
    except SQLAlchemyError as exc:
        await session.rollback()
        logger.exception("Could not {} user accounts", payload.command)
        raise ApiException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="service_unavailable",
            message="The requested user management operation could not be completed.",
        ) from exc

    return UserManagementResponse(
        command=payload.command,
        users_processed=len(user_ids),
        users_deleted=users_deleted,
        game_results_removed=game_results_removed,
        users_not_found=users_not_found,
    )
