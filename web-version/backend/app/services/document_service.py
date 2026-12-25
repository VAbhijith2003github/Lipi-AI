from sqlalchemy.orm import Session
from app.models.schemas import DocumentModel

def create_document_record(db: Session, doc_id: str, filename: str, user_id: str, storage_bytes: int = 0, status: str = "processing"):
    db_doc = DocumentModel(
        id=doc_id,
        filename=filename,
        user_id=user_id,
        status=status,
        processing_progress=0,
        processing_stage="Queued for indexing",
        storage_bytes=storage_bytes,
    )
    db.add(db_doc)
    db.commit()
    db.refresh(db_doc)
    return db_doc

def get_document(db: Session, doc_id: str, user_id: str):
    return db.query(DocumentModel).filter(DocumentModel.id == doc_id, DocumentModel.user_id == user_id, DocumentModel.deleted_at.is_(None)).first()

def get_all_documents(db: Session, user_id: str, search: str | None = None, sort: str = "newest", status: str | None = None):
    query = db.query(DocumentModel).filter(DocumentModel.user_id == user_id, DocumentModel.deleted_at.is_(None))
    if search:
        query = query.filter(DocumentModel.filename.ilike(f"%{search}%"))
    if status:
        query = query.filter(DocumentModel.status == status)
    ordering = {
        "oldest": DocumentModel.created_at.asc(),
        "name": DocumentModel.filename.asc(),
        "size": DocumentModel.storage_bytes.desc(),
        "pages": DocumentModel.page_count.desc(),
    }.get(sort, DocumentModel.created_at.desc())
    return query.order_by(ordering).all()

def update_document_progress(db: Session, doc_id: str, status: str, progress: int, stage: str | None = None, failure_reason: str | None = None, **fields):
    doc = db.query(DocumentModel).filter(DocumentModel.id == doc_id).first()
    if not doc:
        return None
    doc.status = status
    doc.processing_progress = max(0, min(100, progress))
    doc.processing_stage = stage
    doc.failure_reason = failure_reason
    for key, value in fields.items():
        setattr(doc, key, value)
    db.commit()
    db.refresh(doc)
    return doc

def rename_document(db: Session, doc_id: str, user_id: str, filename: str):
    doc = get_document(db, doc_id, user_id)
    if not doc:
        return None
    doc.filename = filename
    db.commit()
    db.refresh(doc)
    return doc

def mark_cloud_saved(db: Session, doc_id: str, user_id: str, cloudinary_id: str, cloud_url: str):
    doc = get_document(db, doc_id, user_id)
    if doc:
        doc.cloudinary_public_id = cloudinary_id
        doc.cloudinary_secure_url = cloud_url
        doc.cloud_saved = True
        db.commit()
        db.refresh(doc)
    return doc

def delete_document_record(db: Session, doc_id: str, user_id: str):
    doc = get_document(db, doc_id, user_id)
    if doc:
        db.delete(doc)
        db.commit()
        return True
    return False
