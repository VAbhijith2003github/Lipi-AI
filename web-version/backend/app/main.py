import asyncio
from contextlib import suppress

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from app.api import upload, query, save, documents, auth, chat, usage
from app.database import init_db
from app.config import settings
from app.services.job_service import run_pending_jobs

app = FastAPI(title="Lipi Backend API", version="1.0.0")

# Setup CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip() for origin in settings.cors_origins.split(",") if origin.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Initialize database
job_runner_task = None

async def job_runner():
    while True:
        await asyncio.to_thread(run_pending_jobs, 1)
        await asyncio.sleep(settings.ingestion_poll_seconds)

@app.on_event("startup")
async def on_startup():
    global job_runner_task
    init_db()
    job_runner_task = asyncio.create_task(job_runner())

@app.on_event("shutdown")
async def on_shutdown():
    if job_runner_task:
        job_runner_task.cancel()
        with suppress(asyncio.CancelledError):
            await job_runner_task

# Include routers
app.include_router(upload.router, tags=["Documents"])
app.include_router(save.router, tags=["Documents"])
app.include_router(query.router, tags=["Query"])
app.include_router(documents.router, tags=["Documents"])
app.include_router(auth.router, prefix="/auth", tags=["Auth"])
app.include_router(chat.router)
app.include_router(usage.router, tags=["Usage"])

@app.get("/health", tags=["System"])
def health_check():
    return {"status": "ok"}
