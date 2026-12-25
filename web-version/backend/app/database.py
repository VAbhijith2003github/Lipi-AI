from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import sessionmaker
from app.config import settings
from app.models.schemas import Base

# Setup SQLAlchemy engine
connect_args = {"check_same_thread": False} if settings.database_url.startswith("sqlite") else {}
engine = create_engine(settings.database_url, connect_args=connect_args)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

def _ensure_column(table_name: str, column_name: str, definition: str):
    columns = {column["name"] for column in inspect(engine).get_columns(table_name)}
    if column_name not in columns:
        with engine.begin() as connection:
            connection.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {column_name} {definition}"))


def init_db():
    Base.metadata.create_all(bind=engine)
    # The project predates a migration framework. Keep these additive changes safe for existing SQLite/Postgres installs.
    _ensure_column("documents", "storage_bytes", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column("documents", "status", "VARCHAR NOT NULL DEFAULT 'ready'")
    _ensure_column("documents", "processing_progress", "INTEGER NOT NULL DEFAULT 100")
    _ensure_column("documents", "processing_stage", "VARCHAR")
    _ensure_column("documents", "failure_reason", "TEXT")
    _ensure_column("documents", "deleted_at", "TIMESTAMP")
    _ensure_column("document_versions", "storage_bytes", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column("chat_sessions", "document_version_id", "VARCHAR")
    _ensure_column("chat_messages", "sources", "JSON")
    with engine.begin() as connection:
        connection.execute(text('UPDATE chat_messages SET sources = \'[]\' WHERE sources IS NULL'))

        connection.execute(text("""
            UPDATE documents SET status = 'delete_failed', processing_stage = 'Deletion failed',
                failure_reason = 'Some document data could not be removed. Retry deletion.'
            WHERE status = 'deleting'
                AND EXISTS (SELECT 1 FROM background_jobs AS job
                            WHERE job.document_id = documents.id AND job.kind = 'delete' AND job.status = 'failed')
                AND NOT EXISTS (SELECT 1 FROM background_jobs AS job
                                WHERE job.document_id = documents.id AND job.kind = 'delete'
                                    AND job.status IN ('queued', 'processing'))
        """))

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
