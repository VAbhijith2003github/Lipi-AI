import json
import logging
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from app.database import get_db
from app.core.deps import get_current_user
from app.models.schemas import UserModel, ChatSessionCreate, ChatSessionResponse, ChatMessageResponse, ChatQueryRequest, QueryResponse
from app.services import chat_service
from app.services.document_service import get_document
from app.services.retrieval_service import retrieve_chunks
from app.services.llm_service import generate_answer
from app.services.usage_service import reserve_ai_call

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chat", tags=["chat"])

@router.post("/sessions", response_model=ChatSessionResponse)
def create_session(
    request: ChatSessionCreate,
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    doc = get_document(db, request.document_id, current_user.id)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    
    if doc.status != "ready":
        raise HTTPException(409, "This document is unavailable for chat")
    if request.document_version_id and not any(version.id == request.document_version_id for version in doc.versions):
        raise HTTPException(404, "Document version not found")
    session = chat_service.create_chat_session(db, current_user.id, request.document_id, request.title, request.document_version_id)
    return session

@router.get("/sessions", response_model=list[ChatSessionResponse])
def get_sessions(
    document_id: str | None = None,
    document_version_id: str | None = None,
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    sessions = chat_service.get_chat_sessions(db, current_user.id, document_id=document_id, document_version_id=document_version_id)
    return sessions

@router.get("/sessions/{session_id}", response_model=list[ChatMessageResponse])
def get_session_history(
    session_id: str,
    db: Session = Depends(get_db),
    current_user: UserModel = Depends(get_current_user)
):
    history = chat_service.get_chat_history(db, session_id, current_user.id)
    if history is None:
        raise HTTPException(status_code=404, detail="Session not found")
    return history

def prepare_query(db, user, session_id, question):
    session = chat_service.get_chat_session(db, session_id, user.id)
    if not session:
        raise HTTPException(404, "Session not found")
    doc = get_document(db, session.document_id, user.id)
    if not doc or doc.status != "ready":
        raise HTTPException(409, "This document is unavailable for chat")
    history = chat_service.get_chat_history(db, session_id, user.id)
    chunks = retrieve_chunks(session.document_id, user.id, question, session.document_version_id or "original")
    if chunks and not reserve_ai_call(db, user.id):
        raise HTTPException(429, "Monthly AI request quota exceeded")
    return history, chunks


@router.post("/sessions/{session_id}/query", response_model=QueryResponse)
def query_session(session_id: str, request: ChatQueryRequest, db: Session = Depends(get_db), current_user: UserModel = Depends(get_current_user)):
    history, chunks = prepare_query(db, current_user, session_id, request.question)
    try:
        answer = generate_answer(chunks, request.question, history)
        chat_service.save_exchange(db, session_id, request.question, answer)
        return answer
    except Exception:
        logger.exception("Chat generation failed")
        raise HTTPException(502, "The response could not be completed. Please try again.")


@router.post("/sessions/{session_id}/query/stream")
def query_session_stream(session_id: str, request: ChatQueryRequest, db: Session = Depends(get_db), current_user: UserModel = Depends(get_current_user)):
    history, chunks = prepare_query(db, current_user, session_id, request.question)

    def event(name, data):
        return f"event: {name}\ndata: {json.dumps(data)}\n\n"

    def stream():
        try:
            answer = generate_answer(chunks, request.question, history)
            chat_service.save_exchange(db, session_id, request.question, answer)
        except Exception:
            logger.exception("Streaming chat failed")
            yield event("error", {"message": "The response could not be completed. Please try again."})
            return
        yield event("sources", {"sources": [source.model_dump(mode="json") for source in answer.sources]})
        yield event("token", {"text": answer.answer})
        yield event("completed", {"answer": answer.answer})

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
