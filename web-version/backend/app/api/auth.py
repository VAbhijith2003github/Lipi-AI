from datetime import timedelta
import uuid
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy.orm import Session
from app.database import get_db
from app.models.schemas import UserModel, UserCreate, UserResponse, Token, UserUsageModel
from app.core.security import get_password_hash, verify_password, create_access_token
from app.config import settings
from app.core.deps import get_current_user, require_origin, SESSION_COOKIE

router = APIRouter()

@router.post("/register", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
def register_user(user_in: UserCreate, db: Session = Depends(get_db)):
    email_lower = user_in.email.lower()
    user = db.query(UserModel).filter(UserModel.email == email_lower).first()
    if user:
        raise HTTPException(
            status_code=400,
            detail="The user with this email already exists in the system.",
        )
    
    user = UserModel(
        id=f"usr_{uuid.uuid4().hex[:8]}",
        email=email_lower,
        hashed_password=get_password_hash(user_in.password),
    )
    db.add(user)
    db.add(UserUsageModel(user_id=user.id))
    db.commit()
    db.refresh(user)
    return user

@router.post("/login", response_model=Token)
def login_access_token(db: Session = Depends(get_db), form_data: OAuth2PasswordRequestForm = Depends()):
    email_lower = form_data.username.lower()
    user = db.query(UserModel).filter(UserModel.email == email_lower).first()
    if not user or not verify_password(form_data.password, user.hashed_password):
        raise HTTPException(status_code=400, detail="Incorrect email or password")
        
    access_token_expires = timedelta(minutes=settings.access_token_expire_minutes)
    access_token = create_access_token(
        data={"sub": user.id}, expires_delta=access_token_expires
    )
    return {"access_token": access_token, "token_type": "bearer"}


def cookie_options(request: Request):
    local = request.url.hostname in {"localhost", "127.0.0.1", "::1"} and request.url.scheme == "http"
    return {"httponly": True, "secure": not local, "samesite": "lax" if local else "none", "path": "/"}


@router.post("/session", status_code=204)
def open_session(request: Request, response: Response, db: Session = Depends(get_db), form_data: OAuth2PasswordRequestForm = Depends()):
    require_origin(request)
    token = login_access_token(db, form_data)["access_token"]
    response.set_cookie(SESSION_COOKIE, token, max_age=settings.access_token_expire_minutes * 60, **cookie_options(request))


@router.get("/session", response_model=UserResponse)
def read_session(user: UserModel = Depends(get_current_user)):
    return user


@router.delete("/session", status_code=204)
def close_session(request: Request, response: Response):
    require_origin(request)
    response.delete_cookie(SESSION_COOKIE, **cookie_options(request))
