import uuid
from sqlalchemy.orm import Session
from app.models.schemas import ChatSessionModel, ChatMessageModel, QueryResponse

def create_chat_session(db: Session, user_id: str, document_id: str, title: str = "New Chat", document_version_id: str | None = None) -> ChatSessionModel:
    session_id = f"session_{uuid.uuid4().hex[:8]}"
    db_session = ChatSessionModel(
        id=session_id,
        user_id=user_id,
        document_id=document_id,
        document_version_id=document_version_id,
        title=title
    )
    db.add(db_session)
    db.commit()
    db.refresh(db_session)
    return db_session

def get_chat_sessions(db: Session, user_id: str, document_id: str | None = None, document_version_id: str | None = None):
    q = db.query(ChatSessionModel).filter(ChatSessionModel.user_id == user_id)
    if document_id:
        q = q.filter(ChatSessionModel.document_id == document_id)
    if document_id or document_version_id is not None:
        q = q.filter(ChatSessionModel.document_version_id == document_version_id)
    return q.order_by(ChatSessionModel.created_at.desc()).all()

def get_chat_session(db: Session, session_id: str, user_id: str):
    return db.query(ChatSessionModel).filter(
        ChatSessionModel.id == session_id,
        ChatSessionModel.user_id == user_id
    ).first()

def get_chat_history(db: Session, session_id: str, user_id: str):
    # Verify session belongs to user
    session = get_chat_session(db, session_id, user_id)
    if not session:
        return None
    return db.query(ChatMessageModel).filter(ChatMessageModel.session_id == session_id).order_by(ChatMessageModel.created_at.asc()).all()

def save_exchange(db: Session, session_id: str, question: str, answer: QueryResponse):
    db.add_all([
        ChatMessageModel(id=f"msg_{uuid.uuid4().hex}", session_id=session_id, role="user", content=question),
        ChatMessageModel(
            id=f"msg_{uuid.uuid4().hex}", session_id=session_id, role="model", content=answer.answer,
            sources=[source.model_dump(mode="json") for source in answer.sources],
        ),
    ])
    db.commit()
