import os
import re

from langchain_core.messages import AIMessage, HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from pydantic import BaseModel, Field, StrictInt

from app.config import settings
from app.models.schemas import QueryResponse, SourceSchema
from app.rag.prompts import get_rag_prompt

CHAT_MODEL = "gemini-3.5-flash"
ABSENT = "This information is not mentioned or provided in the document."


class SupportedClaim(BaseModel):
    text: str = Field(description="A single answer claim, without any page labels")
    source_ids: list[StrictInt] = Field(description="IDs of passages that actually support this claim")


class GroundedAnswer(BaseModel):
    """Return only the answer facts and the source passages that support them."""

    claims: list[SupportedClaim] = Field(description="Answer claims, or an empty list when the document does not support an answer")


def resolve_answer(docs, result: GroundedAnswer) -> QueryResponse:
    claims = []
    used = {}
    for claim in result.claims:
        text = re.sub(r"\[(?:p\.|page)\s*\d+[^\]\n]*\]", "", claim.text, flags=re.I).strip()
        if not text or ABSENT.lower() in text.lower() or not claim.source_ids:
            continue
        if any(source_id < 1 or source_id > len(docs) for source_id in claim.source_ids):
            continue
        sources = []
        for source_id in dict.fromkeys(claim.source_ids):
            doc = docs[source_id - 1]
            page = doc.metadata.get("page")
            if not isinstance(page, int) or page < 1:
                continue
            sources.append(SourceSchema(
                document_id=doc.metadata.get("document_id", ""),
                filename=doc.metadata.get("filename", ""),
                page=page,
                content=doc.page_content,
                document_version_id=doc.metadata.get("document_version_id", "original"),
                score=doc.metadata.get("retrieval_score"),
            ))
        if not sources:
            continue
        pages = dict.fromkeys(source.page for source in sources)
        claims.append(f"{text} " + " ".join(f"[p. {page}]" for page in pages))
        for source in sources:
            used.setdefault((source.document_id, source.document_version_id, source.page), source)
    return QueryResponse(answer="\n\n".join(claims) or ABSENT, sources=list(used.values()))


def generate_answer(docs, question: str, chat_history=None) -> QueryResponse:
    if not docs:
        return QueryResponse(answer=ABSENT, sources=[])
    llm = ChatGoogleGenerativeAI(
        model=CHAT_MODEL, google_api_key=settings.google_api_key or os.environ.get("GOOGLE_API_KEY"),
        temperature=0, max_retries=3, timeout=110, transport="rest",
    )
    context = "\n\n".join(f"[Source {i}]\n{doc.page_content}" for i, doc in enumerate(docs, 1))
    messages = [
        (HumanMessage if msg.role == "user" else AIMessage)(content=msg.content)
        for msg in (chat_history or [])[-12:]
    ]
    messages.extend(get_rag_prompt().format_messages(context=context, question=question))
    response = llm.invoke(messages, generation_config={"response_mime_type": "application/json"})
    return resolve_answer(docs, GroundedAnswer.model_validate_json(response.content))
