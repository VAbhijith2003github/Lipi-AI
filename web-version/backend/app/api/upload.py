import os
import tempfile
import uuid

from fastapi import APIRouter, UploadFile, File, Depends, HTTPException, status
from sqlalchemy.orm import Session
from app.database import get_db
from app.core.deps import get_current_user
from app.services.document_service import create_document_record
from app.services.job_service import enqueue_job
from app.models.schemas import DocumentResponse, UserModel
from app.config import settings
from app.services.usage_service import release_storage, reserve_storage

router = APIRouter()

UPLOAD_CHUNK_SIZE = 1024 * 1024

@router.post("/upload", response_model=DocumentResponse, status_code=status.HTTP_202_ACCEPTED)
async def upload_document(
    file: UploadFile = File(...), 
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are supported")
    
    max_size = settings.max_upload_size_mb * 1024 * 1024
    staging_dir = os.path.join(tempfile.gettempdir(), "lipi-upload-staging")
    os.makedirs(staging_dir, exist_ok=True)
    staged_path = os.path.join(staging_dir, f"{uuid.uuid4().hex}.pdf")
    storage_bytes = 0
    header = b""
    try:
        with open(staged_path, "xb") as destination:
            while chunk := await file.read(UPLOAD_CHUNK_SIZE):
                storage_bytes += len(chunk)
                if storage_bytes > max_size:
                    raise HTTPException(status_code=413, detail=f"PDF files must be at most {settings.max_upload_size_mb} MB")
                if len(header) < 1024:
                    header += chunk[:1024 - len(header)]
                destination.write(chunk)
        if b"%PDF-" not in header:
            raise HTTPException(status_code=400, detail="The uploaded file is not a valid PDF")
    except Exception:
        if os.path.exists(staged_path):
            os.remove(staged_path)
        raise

    if not reserve_storage(db, current_user.id, storage_bytes):
        os.remove(staged_path)
        raise HTTPException(status_code=413, detail="Storage quota exceeded. Delete a document or version before uploading.")

    doc_id = f"doc_{uuid.uuid4().hex[:12]}"
    try:
        db_doc = create_document_record(
            db=db, doc_id=doc_id, filename=file.filename, user_id=current_user.id,
            storage_bytes=storage_bytes, status="processing",
        )
        enqueue_job(db, "ingest", db_doc.id, current_user.id, {"source_path": staged_path})
    except Exception:
        if os.path.exists(staged_path):
            os.remove(staged_path)
        release_storage(db, current_user.id, storage_bytes)
        db.rollback()
        raise HTTPException(status_code=500, detail="Could not queue the uploaded document for processing")
    
    return DocumentResponse(
        document_id=db_doc.id,
        filename=db_doc.filename,
        cloud_url=db_doc.cloudinary_secure_url,
        page_count=db_doc.page_count,
        chunk_count=db_doc.chunk_count,
        created_at=db_doc.created_at,
        status=db_doc.status,
        processing_progress=db_doc.processing_progress,
        processing_stage=db_doc.processing_stage,
        failure_reason=db_doc.failure_reason,
    )
