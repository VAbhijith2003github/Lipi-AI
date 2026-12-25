import gc
import hashlib
import json
import os
import threading

from langchain_chroma import Chroma
from langchain_core.documents import Document

from app.rag.text_splitter import StructureAwareChunker
from app.rag.embeddings import get_embedder
from app.config import CHROMA_PERSIST_DIR, CHROMA_COLLECTION_NAME, CHUNK_SIZE, CHUNK_OVERLAP, DOCLING_DEVICE
from app.trace import session_tracer

_index_lock = threading.Lock()

# ---------------------------------------------------------------------------
# Docling CPU-only singleton
# ---------------------------------------------------------------------------
_docling_converter = None
_docling_lock = threading.Lock()

# Process-wide lock serialising all ChromaDB write operations.
# ChromaDB uses SQLite which supports concurrent reads but not concurrent
# writes. Without this lock, simultaneous ingest + chat retrieval threads
# can both try to write/read the same collection file, causing SQLite
# "database is locked" errors and crashes.
_chroma_write_lock = threading.Lock()

def _get_docling_converter():
    global _docling_converter
    if _docling_converter is not None:
        return _docling_converter
    with _docling_lock:
        if _docling_converter is not None:
            return _docling_converter
        print(f"[Docling] Initialising DocumentConverter (device={DOCLING_DEVICE.upper()}, first use)…")
        try:
            from docling.document_converter import DocumentConverter, PdfFormatOption
            from docling.datamodel.pipeline_options import (
                PdfPipelineOptions,
                AcceleratorOptions,
                AcceleratorDevice,
            )

            # Map config string → AcceleratorDevice enum
            _device_map = {
                "cpu":  AcceleratorDevice.CPU,
                "cuda": AcceleratorDevice.CUDA,
                "mps":  AcceleratorDevice.MPS,
            }
            device = _device_map.get(DOCLING_DEVICE, AcceleratorDevice.CPU)
            if DOCLING_DEVICE not in _device_map:
                print(f"[Docling] Unknown DOCLING_DEVICE='{DOCLING_DEVICE}'; falling back to CPU.")

            pipeline_options = PdfPipelineOptions()
            pipeline_options.do_ocr = True
            pipeline_options.do_table_structure = True
            pipeline_options.accelerator_options = AcceleratorOptions(
                num_threads=4,
                device=device,
            )

            _docling_converter = DocumentConverter(
                format_options={"pdf": PdfFormatOption(pipeline_options=pipeline_options)}
            )
            print(f"[Docling] DocumentConverter ready (device={device.name}).")
        except Exception as init_err:
            print(f"[Docling] WARNING — could not configure pipeline: {init_err}. Falling back to default.")
            from docling.document_converter import DocumentConverter
            _docling_converter = DocumentConverter()
        return _docling_converter


# ---------------------------------------------------------------------------
# Collection index helpers
# ---------------------------------------------------------------------------
def _index_path() -> str:
    return os.path.join(os.path.normpath(CHROMA_PERSIST_DIR), "collection_index.json")

def _load_index() -> dict:
    path = _index_path()
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {}

def _save_index(filename: str, mode: str, content_id: str) -> None:
    path = _index_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with _index_lock:
        idx = _load_index()
        idx[f"{mode}:{filename}"] = content_id
        temporary = path + ".tmp"
        with open(temporary, "w", encoding="utf-8") as f:
            json.dump(idx, f, indent=2)
        os.replace(temporary, path)

# ---------------------------------------------------------------------------
# Collection factory (LangChain Chroma)
# ---------------------------------------------------------------------------
def get_vectorstore(filename: str = None, content_id: str = None, mode: str = "ollama", api_key: str = None) -> Chroma:
    """
    Get or create the LangChain Chroma vectorstore for a given document.
    """
    if not filename:
        path = os.path.join(os.path.normpath(CHROMA_PERSIST_DIR), mode)
    else:
        if content_id:
            dir_key = content_id
        else:
            idx = _load_index()
            dir_key = idx.get(f"{mode}:{filename}", idx.get(filename, hashlib.md5(filename.encode("utf-8")).hexdigest()))

        old_path = os.path.join(os.path.normpath(CHROMA_PERSIST_DIR), "docs", dir_key)
        path = os.path.join(os.path.normpath(CHROMA_PERSIST_DIR), "docs", mode, dir_key)
        if os.path.exists(old_path) and not os.path.exists(path):
            try:
                import shutil
                os.makedirs(os.path.dirname(path), exist_ok=True)
                shutil.move(old_path, path)
                print(f"[Ingest] Migrated legacy index '{dir_key}' → {mode}/ namespace.")
            except Exception as move_err:
                print(f"[Ingest] WARNING — migration of '{dir_key}' failed: {move_err}. Will re-index.")

    os.makedirs(path, exist_ok=True)
    embedder = get_embedder(mode=mode, api_key=api_key)
    
    vectorstore = Chroma(
        collection_name=CHROMA_COLLECTION_NAME,
        embedding_function=embedder,
        persist_directory=path
    )
    return vectorstore

# ---------------------------------------------------------------------------
# Ingestion pipeline
# ---------------------------------------------------------------------------
def _stream_md5(file_path: str) -> str:
    md5 = hashlib.md5()
    with open(file_path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            md5.update(chunk)
    return md5.hexdigest()

def ingest_document(file_path: str, extractor: str = "pymupdf", mode: str = "ollama", api_key: str = None, force: bool = False) -> int:
    """Extract, chunk, embed, and store a document in Chroma via LangChain."""
    ext = os.path.splitext(file_path)[1].lower()
    filename = os.path.basename(file_path)

    with session_tracer.log_event("ingest.hash", file=filename) as ev:
        content_hash = _stream_md5(file_path)
        ev["content_hash"] = content_hash

    from app.config import OLLAMA_BASE_URL, OLLAMA_EMBED_MODEL
    embed_config = (OLLAMA_BASE_URL, OLLAMA_EMBED_MODEL) if mode == "ollama" else ("gemini-embedding-001", 768)
    index_fields = (filename, content_hash, extractor, mode, embed_config, CHUNK_SIZE, CHUNK_OVERLAP)
    index_id = hashlib.sha256(repr(index_fields).encode()).hexdigest()
    vectorstore = get_vectorstore(filename, content_id=index_id, mode=mode, api_key=api_key)
    metadata = vectorstore._collection.metadata or {}
    count = vectorstore._collection.count()
    if not force and count > 0 and metadata.get("complete_chunks") == count:
        embeddings = vectorstore._collection.peek(limit=1).get("embeddings")
        if embeddings is not None and len(embeddings) > 0:
            _save_index(filename, mode, index_id)
            print(f"[Ingest] Reusing {count} chunks for '{filename}' ({mode}).")
            return count

    page_chunks = None
    text = ""

    with session_tracer.log_event("ingest.extract_text", file=filename, extractor=extractor, ext=ext) as ev:
        if ext == ".pdf":
            if extractor == "docling":
                try:
                    os.environ["TORCHDYNAMO_DISABLE"] = "1"
                    converter = _get_docling_converter()
                    result = converter.convert(file_path)
                    page_chunks = [
                        {"page": number, "text": result.document.export_to_markdown(page_no=number)}
                        for number in sorted(result.document.pages)
                    ]
                    ev["extractor_used"] = "docling"
                    del result
                    gc.collect()
                except Exception as docling_err:
                    print(f"[Docling] Extraction failed: {docling_err}. Falling back to pymupdf…")
                    extractor = "pymupdf"

            if extractor == "pymupdf":
                try:
                    import pymupdf
                    doc = pymupdf.open(file_path)
                    extracted_pages = []
                    for page_num in range(len(doc)):
                        p = doc[page_num]
                        p_text = p.get_text("text")
                        if p_text and p_text.strip():
                            extracted_pages.append({"text": p_text, "page": page_num + 1})
                        
                    doc.close()
                    if extracted_pages:
                        page_chunks = extracted_pages
                        ev["extractor_used"] = "pymupdf"
                    else:
                        raise ValueError("PyMuPDF found no selectable text")
                except Exception as mupdf_err:
                    print(f"PyMuPDF failed: {mupdf_err}. Falling back to pypdf…")
                    try:
                        from pypdf import PdfReader
                        reader = PdfReader(file_path)
                        page_chunks = [{"page": number, "text": page.extract_text() or ""}
                                       for number, page in enumerate(reader.pages, 1)]
                        ev["extractor_used"] = "pypdf"
                    except Exception as pdf_err:
                        print(f"pypdf extraction failed: {pdf_err}")
                        text = ""

            if not page_chunks and not text.strip():
                raise ValueError("Failed to extract any text.")
        elif ext in [".txt", ".md"]:
            with open(file_path, "r", encoding="utf-8", errors="ignore") as f:
                text = f.read()
            ev["extractor_used"] = "plaintext"
        else:
            raise ValueError(f"Unsupported file type: '{ext}'")

    with session_tracer.log_event("ingest.chunk", file=filename) as ev:
        chunker = StructureAwareChunker(CHUNK_SIZE, CHUNK_OVERLAP)
        chunk_objs = chunker.split_document(text=text, page_chunks=page_chunks)
        ev["num_chunks"] = len(chunk_objs)

    if not chunk_objs:
        return 0

    # Convert chunks to LangChain Documents
    documents = []
    for i, item in enumerate(chunk_objs):
        doc = Document(
            page_content=item["text"],
            metadata={
                "source": filename,
                "page": item["metadata"].get("page", 1),
                "section": item["metadata"].get("section", "General"),
                "chunk_index": i,
            }
        )
        documents.append(doc)

    with session_tracer.log_event("ingest.store", file=filename, num_chunks=len(documents)) as ev:
        with _chroma_write_lock:
            vectorstore._collection.modify(metadata={"complete_chunks": 0})
            if count:
                vectorstore._collection.delete(where={"source": filename})

            # We construct IDs manually to match original implementation
            ids = [f"{filename}_{i}" for i in range(len(documents))]

            # Batch size of 10 caps each Ollama embed request at ~6 500 tokens
            # (10 chunks × 650 tokens). The previous value of 50 sent ~32 500
            # tokens per request, which overwhelmed llama-server on 4 GB GPUs
            # and caused "connection forcibly closed" / Compute errors on large PDFs.
            EMBED_BATCH_SIZE = 10
            MAX_RETRIES = 3

            def _add_batch_with_retry(batch_docs, batch_ids, batch_num: int):
                """
                Attempt to embed + store one batch, retrying up to MAX_RETRIES times
                on transient Ollama errors (connection resets, compute errors, timeouts).
                Falls back to single-document inserts if the full batch keeps failing.
                """
                import time
                last_err = None
                for attempt in range(1, MAX_RETRIES + 1):
                    try:
                        vectorstore.add_documents(documents=batch_docs, ids=batch_ids)
                        return  # success
                    except Exception as err:
                        last_err = err
                        err_str = str(err).lower()
                        is_transient = any(k in err_str for k in [
                            "connection", "forcibly closed", "compute error",
                            "timeout", "500", "wsarecv", "wsasend",
                        ])
                        if not is_transient:
                            raise  # non-retryable (e.g. bad model name) — fail immediately
                        wait = 2 ** attempt  # 2 s, 4 s, 8 s
                        print(
                            f"[Ingest] Batch {batch_num} attempt {attempt}/{MAX_RETRIES} "
                            f"failed ({err}). Retrying in {wait}s…"
                        )
                        time.sleep(wait)

                # All retries exhausted → try one-doc-at-a-time as last resort
                print(
                    f"[Ingest] Batch {batch_num} failed after {MAX_RETRIES} retries. "
                    f"Falling back to single-document inserts for this batch…"
                )
                for doc, doc_id in zip(batch_docs, batch_ids):
                    try:
                        vectorstore.add_documents(documents=[doc], ids=[doc_id])
                    except Exception as single_err:
                        print(f"[Ingest] WARNING — could not store chunk '{doc_id}': {single_err}")

            total_batches = (len(documents) + EMBED_BATCH_SIZE - 1) // EMBED_BATCH_SIZE
            for batch_num, i in enumerate(range(0, len(documents), EMBED_BATCH_SIZE), start=1):
                batch_docs = documents[i:i + EMBED_BATCH_SIZE]
                batch_ids = ids[i:i + EMBED_BATCH_SIZE]
                print(f"[Ingest] Embedding batch {batch_num}/{total_batches} ({len(batch_docs)} chunks)…")
                _add_batch_with_retry(batch_docs, batch_ids, batch_num)

            if vectorstore._collection.count() != len(documents):
                raise RuntimeError("Indexing did not store every chunk.")
            vectorstore._collection.modify(metadata={"complete_chunks": len(documents)})
            _save_index(filename, mode, index_id)
            ev["collection_path"] = str(CHROMA_PERSIST_DIR)

    try:
        from app.rag.retriever import invalidate_chunk_count_cache
        invalidate_chunk_count_cache(filename)
    except Exception:
        pass

    return len(documents)


def clear_vector_stores():
    from pathlib import Path
    import chromadb

    root = Path(CHROMA_PERSIST_DIR)
    failures = []
    for database in root.rglob("chroma.sqlite3"):
        try:
            client = chromadb.PersistentClient(path=str(database.parent))
            names = {item if isinstance(item, str) else item.name for item in client.list_collections()}
            if CHROMA_COLLECTION_NAME in names:
                client.delete_collection(CHROMA_COLLECTION_NAME)
            names = {item if isinstance(item, str) else item.name for item in client.list_collections()}
            if CHROMA_COLLECTION_NAME in names:
                failures.append("vector indexes")
        except Exception:
            failures.append("vector indexes")
    try:
        with _index_lock:
            (root / "collection_index.json").unlink(missing_ok=True)
    except OSError:
        failures.append("vector index metadata")
    return failures
