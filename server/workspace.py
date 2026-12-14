from contextlib import closing, contextmanager
from hashlib import sha256
import os
from pathlib import Path
import sqlite3
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, SecretStr, StringConstraints

DATA_DIR = Path(__file__).resolve().parent.parent / ".data"
DEFAULT_ID = "default"
router = APIRouter(prefix="/api")
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
Notes = Annotated[str, StringConstraints(strip_whitespace=True, max_length=3000)]


class Blueprint(BaseModel):
    version: Literal[1] = 1
    nodes: list[dict[str, Any]]
    edges: list[dict[str, Any]]


class BlueprintTitle(BaseModel):
    name: Name


class BlueprintSummary(BlueprintTitle):
    id: str


class BlueprintFile(BlueprintSummary):
    document: Blueprint | None


class BlueprintChange(BaseModel):
    id: str
    document: Blueprint


class ExitSave(BaseModel):
    id: UUID
    changes: list[BlueprintChange]


class ProjectSettings(BaseModel):
    name: Name = "游戏音效项目"
    style: Notes = ""
    requirements: Notes = ""


class ApiSettings(BaseModel):
    deepseek_key: SecretStr | None


class ApiStatus(BaseModel):
    deepseek: Literal["local", "environment", "none"]
    verified: bool = False


@contextmanager
def database():
    DATA_DIR.mkdir(exist_ok=True)
    with closing(sqlite3.connect(DATA_DIR / "workspace.sqlite3")) as connection, connection:
        connection.row_factory = sqlite3.Row
        yield connection


def initialize_workspace() -> None:
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing_library = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'blueprints'"
        ).fetchone()
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS blueprints (
                id TEXT PRIMARY KEY,
                document TEXT NOT NULL,
                name TEXT NOT NULL
            )
            """
        )
        if "name" not in {column["name"] for column in connection.execute("PRAGMA table_info(blueprints)")}:
            connection.execute("ALTER TABLE blueprints ADD COLUMN name TEXT NOT NULL DEFAULT 'UI 模块'")
        if not existing_library:
            connection.execute(
                "INSERT INTO blueprints (id, document, name) VALUES (?, 'null', ?)",
                (DEFAULT_ID, "UI 模块"),
            )
        connection.execute("CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS exit_saves (id TEXT PRIMARY KEY)")


def read_setting(name: str) -> str:
    with database() as connection:
        row = connection.execute("SELECT value FROM settings WHERE name = ?", (name,)).fetchone()
    return row["value"] if row else ""


def write_setting(name: str, value: str) -> None:
    with database() as connection:
        connection.execute(
            """
            INSERT INTO settings (name, value) VALUES (?, ?)
            ON CONFLICT (name) DO UPDATE SET value = excluded.value
            """,
            (name, value),
        )


def active_deepseek_key(connection: sqlite3.Connection) -> tuple[str, Literal["local", "environment", "none"]]:
    row = connection.execute("SELECT value FROM settings WHERE name = 'deepseek_key'").fetchone()
    saved = row["value"] if row else ""
    if saved:
        return saved, "local"
    environment = os.getenv("DEEPSEEK_API_KEY", "").strip()
    return environment, "environment" if environment else "none"


def deepseek_credentials() -> tuple[str, ApiStatus]:
    with database() as connection:
        key, source = active_deepseek_key(connection)
        verified = connection.execute("SELECT value FROM settings WHERE name = 'deepseek_verified'").fetchone()
    verified_key = bool(key and verified and verified["value"] == sha256(key.encode()).hexdigest())
    return key, ApiStatus(deepseek=source, verified=verified_key)


def set_deepseek_verification(key: str, verified: bool) -> bool:
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        if active_deepseek_key(connection)[0] != key:
            return False
        if verified:
            connection.execute(
                "INSERT OR REPLACE INTO settings (name, value) VALUES ('deepseek_verified', ?)",
                (sha256(key.encode()).hexdigest(),),
            )
        else:
            connection.execute("DELETE FROM settings WHERE name = 'deepseek_verified'")
    return True


@router.get("/blueprints")
def list_blueprints() -> list[BlueprintSummary]:
    with database() as connection:
        rows = connection.execute("SELECT id, name FROM blueprints ORDER BY rowid").fetchall()
    return [BlueprintSummary(id=row["id"], name=row["name"]) for row in rows]


@router.post("/blueprints", status_code=201)
def create_blueprint(title: BlueprintTitle) -> BlueprintFile:
    document = Blueprint(nodes=[], edges=[])
    blueprint = BlueprintFile(id=uuid4().hex, name=title.name, document=document)
    with database() as connection:
        connection.execute(
            "INSERT INTO blueprints (id, document, name) VALUES (?, ?, ?)",
            (blueprint.id, document.model_dump_json(), blueprint.name),
        )
    return blueprint


@router.post("/blueprints/exit-save", status_code=204)
def save_on_exit(batch: ExitSave) -> None:
    with database() as connection:
        inserted = connection.execute("INSERT OR IGNORE INTO exit_saves (id) VALUES (?)", (str(batch.id),))
        if not inserted.rowcount:
            return
        connection.executemany(
            "UPDATE blueprints SET document = ? WHERE id = ?",
            [(change.document.model_dump_json(), change.id) for change in batch.changes],
        )


@router.get("/blueprints/{blueprint_id}")
def read_blueprint_file(blueprint_id: str) -> BlueprintFile:
    with database() as connection:
        row = connection.execute(
            "SELECT id, name, document FROM blueprints WHERE id = ?", (blueprint_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(404, "蓝图不存在")
    document = None if row["document"] == "null" else Blueprint.model_validate_json(row["document"])
    return BlueprintFile(id=row["id"], name=row["name"], document=document)


@router.put("/blueprints/{blueprint_id}")
def save_blueprint_file(blueprint_id: str, blueprint: Blueprint) -> Blueprint:
    with database() as connection:
        updated = connection.execute(
            "UPDATE blueprints SET document = ? WHERE id = ?", (blueprint.model_dump_json(), blueprint_id),
        )
        if not updated.rowcount:
            raise HTTPException(404, "蓝图不存在")
    return blueprint


@router.patch("/blueprints/{blueprint_id}")
def rename_blueprint(blueprint_id: str, title: BlueprintTitle) -> BlueprintSummary:
    with database() as connection:
        updated = connection.execute(
            "UPDATE blueprints SET name = ? WHERE id = ?", (title.name, blueprint_id),
        )
        if not updated.rowcount:
            raise HTTPException(404, "蓝图不存在")
    return BlueprintSummary(id=blueprint_id, name=title.name)


@router.delete("/blueprints/{blueprint_id}", status_code=204)
def delete_blueprint(blueprint_id: str) -> None:
    with database() as connection:
        deleted = connection.execute("DELETE FROM blueprints WHERE id = ?", (blueprint_id,))
        if not deleted.rowcount:
            raise HTTPException(404, "蓝图不存在")


@router.get("/blueprint", include_in_schema=False)
def read_default() -> Blueprint | None:
    return read_blueprint_file(DEFAULT_ID).document


@router.put("/blueprint", include_in_schema=False)
def save_default(blueprint: Blueprint) -> Blueprint:
    return save_blueprint_file(DEFAULT_ID, blueprint)


@router.get("/settings/project")
def read_project_settings() -> ProjectSettings:
    settings = read_setting("project")
    return ProjectSettings.model_validate_json(settings) if settings else ProjectSettings()


@router.put("/settings/project")
def save_project_settings(settings: ProjectSettings) -> ProjectSettings:
    write_setting("project", settings.model_dump_json())
    return settings


@router.get("/settings/api")
def read_api_settings() -> ApiStatus:
    return deepseek_credentials()[1]


@router.put("/settings/api")
def save_api_settings(settings: ApiSettings) -> ApiStatus:
    key = settings.deepseek_key.get_secret_value().strip() if settings.deepseek_key else ""
    if len(key) > 256 or any(character.isspace() or not character.isascii() for character in key):
        raise HTTPException(422, "API 密钥格式无效")
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        previous, _ = active_deepseek_key(connection)
        connection.execute("INSERT OR REPLACE INTO settings (name, value) VALUES ('deepseek_key', ?)", (key,))
        if active_deepseek_key(connection)[0] != previous:
            connection.execute("DELETE FROM settings WHERE name = 'deepseek_verified'")
    return read_api_settings()
