from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import Response
from sqlalchemy.orm import Session
from typing import List
from app.database import get_db
from app.core.deps import get_current_user
from app.models.schemas import UserModel, DocumentModel, DocumentResponse, DocumentStatusResponse, DocumentUpdate, BulkDocumentRequest, BackgroundJobModel
from app.services.document_service import get_document, get_all_documents, rename_document, update_document_progress
from app.services.ingestion_service import download_cloudinary_asset
from app.services.job_service import enqueue_job, queue_deletion
from app.services.annotation_service import get_version, list_versions

router = APIRouter()

@router.get("/documents", response_model=List[DocumentResponse])
def get_documents(
    search: str | None = Query(default=None, max_length=100),
    sort: str = Query(default="newest", pattern="^(newest|oldest|name|size|pages)$"),
    status_filter: str | None = Query(default=None, alias="status"),
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    docs = get_all_documents(db, current_user.id, search=search, sort=sort, status=status_filter)
    return [
        DocumentResponse(
            document_id=doc.id,
            filename=doc.filename,
            cloud_url=doc.cloudinary_secure_url,
            page_count=doc.page_count,
            chunk_count=doc.chunk_count,
            created_at=doc.created_at,
            status=doc.status,
            processing_progress=doc.processing_progress,
            processing_stage=doc.processing_stage,
            failure_reason=doc.failure_reason,
        ) for doc in docs
    ]

@router.get("/documents/{document_id}/status", response_model=DocumentStatusResponse)
def get_document_status(document_id: str, db: Session = Depends(get_db), current_user: UserModel = Depends(get_current_user)):
    doc = db.query(DocumentModel).filter_by(id=document_id, user_id=current_user.id).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    return DocumentStatusResponse(document_id=doc.id, status=doc.status, progress=doc.processing_progress, stage=doc.processing_stage, failure_reason=doc.failure_reason, retryable=doc.status == "failed")

@router.patch("/documents/{document_id}", response_model=DocumentResponse)
def update_document(document_id: str, update: DocumentUpdate, db: Session = Depends(get_db), current_user: UserModel = Depends(get_current_user)):
    filename = update.filename.strip()
    if not filename.lower().endswith(".pdf"):
        filename = f"{filename}.pdf"
    doc = rename_document(db, document_id, current_user.id, filename)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    return DocumentResponse(document_id=doc.id, filename=doc.filename, cloud_url=None, page_count=doc.page_count, chunk_count=doc.chunk_count, created_at=doc.created_at, status=doc.status, processing_progress=doc.processing_progress, processing_stage=doc.processing_stage, failure_reason=doc.failure_reason)

@router.post("/documents/{document_id}/retry", response_model=DocumentStatusResponse, status_code=status.HTTP_202_ACCEPTED)
def retry_document(document_id: str, db: Session = Depends(get_db), current_user: UserModel = Depends(get_current_user)):
    doc = get_document(db, document_id, current_user.id)
    if not doc or doc.status != "failed":
        raise HTTPException(status_code=409, detail="This document cannot be retried")
    failed_job = db.query(BackgroundJobModel).filter(
        BackgroundJobModel.document_id == doc.id,
        BackgroundJobModel.kind == "ingest",
        BackgroundJobModel.status == "failed",
    ).order_by(BackgroundJobModel.created_at.desc()).first()
    source_path = (failed_job.payload or {}).get("source_path") if failed_job else None
    import os
    if not source_path or not os.path.exists(source_path):
        raise HTTPException(status_code=409, detail="The original upload is no longer available. Please upload it again.")
    enqueue_job(db, "ingest", doc.id, current_user.id, {"source_path": source_path})
    doc = update_document_progress(db, doc.id, "processing", 0, "Queued for retry", None)
    return DocumentStatusResponse(document_id=doc.id, status=doc.status, progress=doc.processing_progress, stage=doc.processing_stage, failure_reason=None, retryable=False)

@router.get("/documents/{document_id}", response_model=DocumentResponse)
def get_document_by_id(
    document_id: str,
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    doc = get_document(db, document_id, current_user.id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
        
    return DocumentResponse(
        document_id=doc.id,
        filename=doc.filename,
        cloud_url=doc.cloudinary_secure_url,
        page_count=doc.page_count,
        chunk_count=doc.chunk_count,
        created_at=doc.created_at,
        status=doc.status,
        processing_progress=doc.processing_progress,
        processing_stage=doc.processing_stage,
        failure_reason=doc.failure_reason,
    )

@router.get("/documents/{document_id}/file")
def get_document_file(
    document_id: str,
    version_id: str | None = Query(default=None),
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user),
):
    doc = get_document(db, document_id, current_user.id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    version = get_version(db, version_id, doc.id) if version_id else None
    if version_id and not version:
        raise HTTPException(status_code=404, detail="Document version not found")
    try:
        return Response(
            content=download_cloudinary_asset(version.cloudinary_public_id if version else doc.cloudinary_public_id),
            media_type="application/pdf",
            headers={"Content-Disposition": f'inline; filename="{version.filename if version else doc.filename}"'},
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Could not retrieve the PDF from cloud storage") from exc


@router.delete("/documents/{document_id}", status_code=status.HTTP_202_ACCEPTED)
def delete_document(
    document_id: str, 
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    doc = get_document(db, document_id, current_user.id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    if doc.status != "deleting" and not queue_deletion(db, doc.id, current_user.id):
        raise HTTPException(409, "Wait until indexing finishes before deleting.")
    return {"status": "accepted", "message": "Document deletion has been queued"}

@router.post("/documents/bulk-delete", status_code=status.HTTP_202_ACCEPTED)
def bulk_delete_documents(request: BulkDocumentRequest, db: Session = Depends(get_db), current_user: UserModel = Depends(get_current_user)):
    accepted = []
    for document_id in dict.fromkeys(request.document_ids):
        if queue_deletion(db, document_id, current_user.id):
            accepted.append(document_id)
    return {"accepted_document_ids": accepted}
