"""
upload.py — File Upload Endpoint

PURPOSE:
This route handles the POST /upload endpoint. When the user selects a PDF
or text file in the Electron app, the frontend sends it here.

FLOW:
  1. Receive the file from the frontend.
  2. Validate file type and size.
  3. Save it temporarily to the 'uploads/' directory.
  4. Pass it to the RAG ingestion pipeline (ingest.py) which:
     - Reads the file
     - Splits it into chunks
     - Embeds the chunks using Ollama
     - Stores the vectors in Chroma DB
  5. Return a success message with the number of chunks created.
"""

import json
import os
import pathlib
import shutil
import asyncio
import tempfile
from uuid import uuid4
from typing import Literal
import urllib.error
import urllib.request

from fastapi import APIRouter, Form, HTTPException, UploadFile, File
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from pydantic import BaseModel

from app.config import (
    CHROMA_PERSIST_DIR,
    OLLAMA_BASE_URL,
    OLLAMA_CHAT_MODEL,
    OLLAMA_EMBED_MODEL,
    UPLOAD_DIR,
)
from app.rag.ingest import ingest_document
from app.rag.ollama_guard import ollama_semaphore
from app.desktop_security import read_settings, save_settings_file, gemini_key

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

# Maximum allowed upload size (100 MB). Prevents OOM on huge files.
MAX_UPLOAD_BYTES = 100 * 1024 * 1024  # 100 MB

REQUIRED_MODELS = {OLLAMA_EMBED_MODEL, OLLAMA_CHAT_MODEL}


# ---------------------------------------------------------------------------

router = APIRouter()

# Global lock to serialize document ingestion processes
ingestion_lock = asyncio.Lock()


# ---------------------------------------------------------------------------
# Upload endpoint
# ---------------------------------------------------------------------------

@router.post("/upload")
async def upload_document(
    file: UploadFile = File(...),
    extractor: Literal["pymupdf", "docling"] = Form("pymupdf"),
    mode: Literal["ollama", "gemini"] = Form("ollama"),
    document_id: str | None = Form(None),
):
    display_name = pathlib.PureWindowsPath(file.filename or "").name
    extension = pathlib.Path(display_name).suffix.lower()
    if extension not in {".pdf", ".txt", ".md"}:
        raise HTTPException(400, "Unsupported file type.")

    content = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "The file exceeds the 100 MB upload limit.")
    api_key = gemini_key() if mode == "gemini" else None
    if mode == "gemini" and not api_key:
        raise HTTPException(400, "Configure a Gemini API key before using cloud mode.")

    storage_id = document_id or f"{uuid4().hex}{extension}"
    if pathlib.Path(storage_id).suffix.lower() != extension:
        raise HTTPException(400, "Document type does not match.")
    destination = upload_path(storage_id)
    async with ingestion_lock:
        try:
            if document_id:
                if not destination.is_file():
                    raise HTTPException(404, "File not found.")
                if destination.read_bytes() != content:
                    raise HTTPException(409, "The uploaded file differs from the stored document.")
                chunks = await index_file(destination, extractor, mode, api_key)
            else:
                with tempfile.TemporaryDirectory(dir=destination.parent) as stage:
                    candidate = pathlib.Path(stage) / storage_id
                    candidate.write_bytes(content)
                    chunks = await index_file(candidate, extractor, mode, api_key)
                    candidate.replace(destination)
        except HTTPException:
            raise
        except Exception as exc:
            print(f"[Upload] Indexing failed ({type(exc).__name__}).")
            raise HTTPException(422, "Could not index the file. Check that the PDF contains readable text and the selected model is available.") from exc

    return {"document_id": storage_id, "filename": display_name, "chunks_created": chunks}


def upload_path(storage_id: str) -> pathlib.Path:
    if not storage_id or storage_id in {".", ".."} or any(c in storage_id for c in "/\\:"):
        raise HTTPException(400, "Invalid document ID.")
    root = pathlib.Path(UPLOAD_DIR).resolve()
    target = (root / storage_id).resolve()
    if target.parent != root:
        raise HTTPException(400, "Invalid document ID.")
    return target


async def index_file(path, extractor, mode, api_key):
    if mode == "ollama":
        async with ollama_semaphore:
            chunks = await run_in_threadpool(ingest_document, str(path), extractor, mode, api_key)
    else:
        chunks = await run_in_threadpool(ingest_document, str(path), extractor, mode, api_key)
    if not chunks:
        raise HTTPException(422, "No readable text was found in the document.")
    return chunks


# ---------------------------------------------------------------------------
# Status endpoint
# ---------------------------------------------------------------------------

@router.get("/status")
async def get_status():
    """
    Return Ollama availability and model presence status for the frontend.
    Called on startup so the UI can decide which mode to offer.
    """
    print("[Status] Checking Ollama availability...")
    try:
        req = urllib.request.Request(
            f"{OLLAMA_BASE_URL}/api/tags",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=3) as res:
            data = json.loads(res.read())

        available_models = {m["name"].split(":")[0] for m in data.get("models", [])}
        available_models_full = {m["name"] for m in data.get("models", [])}
        required_names = {m.split(":")[0] for m in REQUIRED_MODELS}
        models_present = (
            required_names.issubset(available_models)
            or REQUIRED_MODELS.issubset(available_models_full)
        )
        print(f"[Status] Ollama is reachable. Available models: {available_models_full}. Required present: {models_present}.")
        return {
            "ollama_available": True,
            "ollama_models": list(available_models_full),
            "required_models_present": models_present,
            "required_models": list(REQUIRED_MODELS),
        }
    except Exception as e:
        print(f"[Status] Ollama unreachable: {e}")
        return {
            "ollama_available": False,
            "ollama_models": [],
            "required_models_present": False,
            "required_models": list(REQUIRED_MODELS),
        }


# ---------------------------------------------------------------------------
# PDF serve endpoint
# ---------------------------------------------------------------------------

@router.get("/pdf/{document_id}")
async def serve_pdf(document_id: str):
    path = upload_path(document_id)
    if not path.is_file():
        raise HTTPException(404, "File not found.")
    return FileResponse(path, media_type="application/pdf")


@router.post("/clear-data")
async def clear_data():
    from app.rag.retriever import invalidate_chunk_count_cache
    from app.rag.ingest import clear_vector_stores

    async with ingestion_lock, ollama_semaphore:
        failures = await run_in_threadpool(clear_vector_stores)
        for path in pathlib.Path(UPLOAD_DIR).iterdir():
            try:
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink()
            except OSError:
                failures.append("uploaded files")
        invalidate_chunk_count_cache(None)
        if failures:
            raise HTTPException(500, "Some data could not be removed. Close open documents, restart Lipi AI, and retry. Remaining data: " + ", ".join(sorted(set(failures))))
    return {"message": "Uploaded PDFs and embeddings cleared."}


class AppSettings(BaseModel):
    lipi_ai_onboarded: bool = False
    model_mode: Literal["ollama", "gemini"] = "ollama"
    gemini_api_key: str | None = None
    extractor_mode: Literal["pymupdf", "docling"] = "pymupdf"


@router.get("/settings")
async def get_settings():
    return {**read_settings(), "has_gemini_key": bool(gemini_key())}


@router.post("/settings")
async def save_settings(settings: AppSettings):
    try:
        fields = settings.model_dump(exclude={"gemini_api_key"})
        save_settings_file(fields, settings.gemini_api_key)
        return {"has_gemini_key": bool(gemini_key())}
    except (OSError, ValueError) as exc:
        raise HTTPException(500, "Could not save settings securely.") from exc
