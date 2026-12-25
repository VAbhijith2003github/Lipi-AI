from app.rag.retriever import get_document_retriever, RELEVANCE_THRESHOLD, document_filter
from app.rag.vectorstore import get_vectorstore

def retrieve_chunks(document_id: str, user_id: str, question: str, document_version_id: str = "original"):
    metadata_filter = document_filter(document_id, user_id, document_version_id)
    vectorstore = get_vectorstore()
    try:
        ranked = vectorstore.similarity_search_with_relevance_scores(question, k=5, filter=metadata_filter)
        docs = []
        for doc, score in ranked:
            if score >= RELEVANCE_THRESHOLD:
                doc.metadata["retrieval_score"] = float(score)
                docs.append(doc)
        return docs
    except (AttributeError, NotImplementedError):
        # Older LangChain/Qdrant adapters do not expose normalized relevance
        # scores. Preserve owner/document isolation rather than silently doing
        # an unfiltered search.
        return get_document_retriever(document_id, user_id, document_version_id).invoke(question)

def delete_qdrant_vectors(document_id: str, user_id: str):
    from qdrant_client.http import models
    vectorstore = get_vectorstore()
    vectorstore.client.delete(
        collection_name=vectorstore.collection_name,
        points_selector=models.FilterSelector(filter=document_filter(document_id, user_id)),
        wait=True,
    )
