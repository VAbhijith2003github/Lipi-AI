from qdrant_client.http import models

from app.rag.vectorstore import get_vectorstore

RELEVANCE_THRESHOLD = 0.35


def document_filter(document_id: str, user_id: str, version_id: str | None = None):
    conditions = [
        models.FieldCondition(key="metadata.document_id", match=models.MatchValue(value=document_id)),
        # The API checks ownership in SQL before calling retrieval. Older index
        # entries under that globally unique document ID lack owner metadata.
        models.Filter(should=[
            models.FieldCondition(key="metadata.user_id", match=models.MatchValue(value=user_id)),
            models.IsEmptyCondition(is_empty=models.PayloadField(key="metadata.user_id")),
        ]),
    ]
    if version_id:
        by_version = models.FieldCondition(key="metadata.document_version_id", match=models.MatchValue(value=version_id))
        conditions.append(models.Filter(should=[
            by_version,
            models.IsEmptyCondition(is_empty=models.PayloadField(key="metadata.document_version_id")),
        ]) if version_id == "original" else by_version)
    return models.Filter(must=conditions)


def get_document_retriever(document_id: str, user_id: str, document_version_id: str = "original"):
    return get_vectorstore().as_retriever(
        search_kwargs={"k": 5, "filter": document_filter(document_id, user_id, document_version_id)}
    )
