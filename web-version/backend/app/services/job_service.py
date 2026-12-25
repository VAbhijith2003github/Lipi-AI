"""Durable database-backed jobs for document ingestion and cleanup.

The runner is intentionally separate from request handlers. A platform can run
``run_pending_jobs`` in a dedicated worker process later without changing APIs.
"""
import os
import tempfile
from pathlib import Path
import uuid
from datetime import datetime

from sqlalchemy import update
from sqlalchemy.orm import Session

from app.database import SessionLocal
from app.models.schemas import BackgroundJobModel, DocumentModel
from app.services.document_service import update_document_progress
from app.services.ingestion_service import process_and_ingest_path
from app.services.retrieval_service import delete_qdrant_vectors
from app.services.ingestion_service import delete_cloudinary_asset
from app.services.usage_service import release_storage


def enqueue_job(db: Session, kind: str, document_id: str, user_id: str, payload: dict) -> BackgroundJobModel:
    job = BackgroundJobModel(
        id=f"job_{uuid.uuid4().hex[:12]}", kind=kind, document_id=document_id,
        user_id=user_id, payload=payload, status="queued",
    )
    db.add(job)
    db.commit()
    db.refresh(job)
    return job


def queue_deletion(db: Session, document_id: str, user_id: str) -> bool:
    updated = db.execute(
        update(DocumentModel)
        .where(DocumentModel.id == document_id, DocumentModel.user_id == user_id,
               DocumentModel.deleted_at.is_(None), DocumentModel.status.in_(("ready", "failed", "delete_failed")))
        .values(status="deleting", processing_stage="Queued for deletion", failure_reason=None)
    )
    if updated.rowcount != 1:
        return False
    enqueue_job(db, "delete", document_id, user_id, {})
    return True


def _update(db: Session, job: BackgroundJobModel, status: str, error: str | None = None):
    job.status = status
    job.error = error
    if status == "processing":
        job.started_at = datetime.utcnow()
    if status in {"completed", "failed"}:
        job.completed_at = datetime.utcnow()
    db.commit()


def _run_ingestion(db: Session, job: BackgroundJobModel):
    doc = db.get(DocumentModel, job.document_id)
    source_path = (job.payload or {}).get("source_path")
    if not doc or not source_path or not os.path.exists(source_path):
        raise RuntimeError("The staged upload is no longer available. Upload the document again.")

    def report(percent: int, stage: str):
        update_document_progress(db, doc.id, "processing", percent, stage)

    completed = False
    try:
        result = process_and_ingest_path(source_path, doc.filename, doc.id, doc.user_id, report)
        update_document_progress(
            db, doc.id, "ready", 100, "Ready", None,
            cloudinary_public_id=result["cloudinary_public_id"],
            cloudinary_secure_url=result["cloudinary_secure_url"],
            cloud_saved=True, page_count=result["page_count"], chunk_count=result["chunk_count"],
        )
        completed = True
    finally:
        if completed and os.path.exists(source_path):
            os.remove(source_path)


def _run_deletion(db: Session, job: BackgroundJobModel):
    doc = db.get(DocumentModel, job.document_id)
    if not doc or doc.deleted_at:
        return
    delete_qdrant_vectors(doc.id, doc.user_id)
    staging_root = (Path(tempfile.gettempdir()) / "lipi-upload-staging").resolve()
    for ingest_job in db.query(BackgroundJobModel).filter_by(document_id=doc.id, kind="ingest"):
        if source_path := (ingest_job.payload or {}).get("source_path"):
            staged_file = Path(source_path).resolve()
            if staged_file.parent == staging_root:
                staged_file.unlink(missing_ok=True)
    if doc.cloudinary_public_id:
        delete_cloudinary_asset(doc.cloudinary_public_id)
    for version in list(doc.versions):
        delete_cloudinary_asset(version.cloudinary_public_id)
    bytes_to_release = doc.storage_bytes + sum(version.storage_bytes for version in doc.versions)
    user_id = doc.user_id
    # Preserve an audit row and the job's foreign-key target; user-facing queries
    # exclude records with deleted_at set.
    doc.chat_sessions.clear()
    doc.annotations.clear()
    doc.versions.clear()
    doc.cloudinary_public_id = None
    doc.cloudinary_secure_url = None
    doc.cloud_saved = False
    doc.status = "deleted"
    doc.deleted_at = datetime.utcnow()
    release_storage(db, user_id, bytes_to_release, commit=False)


def run_pending_jobs(limit: int = 1):
    """Claim and execute a small number of queued jobs. Safe to call repeatedly."""
    db = SessionLocal()
    try:
        jobs = db.query(BackgroundJobModel).filter(BackgroundJobModel.status == "queued").order_by(BackgroundJobModel.created_at).limit(limit).all()
        for job in jobs:
            claimed = db.execute(update(BackgroundJobModel)
                .where(BackgroundJobModel.id == job.id, BackgroundJobModel.status == "queued")
                .values(status="processing", attempts=BackgroundJobModel.attempts + 1, started_at=datetime.utcnow()))
            db.commit()
            if claimed.rowcount != 1:
                continue
            try:
                if job.kind == "ingest":
                    _run_ingestion(db, job)
                elif job.kind == "delete":
                    _run_deletion(db, job)
                else:
                    raise RuntimeError(f"Unknown job type: {job.kind}")
                _update(db, job, "completed")
            except Exception as exc:
                db.rollback()
                job = db.get(BackgroundJobModel, job.id)
                if job.kind == "ingest":
                    update_document_progress(db, job.document_id, "failed", 0, "Indexing failed", "We could not index this document. Please retry.")
                elif job.kind == "delete":
                    doc = db.get(DocumentModel, job.document_id)
                    if doc and not doc.deleted_at:
                        doc.status = "delete_failed"
                        doc.processing_stage = "Deletion failed"
                        doc.failure_reason = "Some document data could not be removed. Retry deletion."
                _update(db, job, "failed", str(exc))
    finally:
        db.close()
