from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from jose import jwt, JWTError
from sqlalchemy.orm import Session
from app.database import get_db
from app.models.schemas import UserModel
from app.config import settings
from app.core.security import ALGORITHM

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="auth/login", auto_error=False)

SESSION_COOKIE = "lipi_session"


def require_origin(request: Request):
    allowed = {origin.strip() for origin in settings.cors_origins.split(",")}
    allowed.add(f"{request.url.scheme}://{request.url.netloc}")
    if request.headers.get("origin") not in allowed:
        raise HTTPException(403, "Request origin is not allowed")


def get_current_user(request: Request, token: str | None = Depends(oauth2_scheme), db: Session = Depends(get_db)):
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if not token:
        token = request.cookies.get(SESSION_COOKIE)
        if not token:
            raise credentials_exception
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            require_origin(request)
    try:
        payload = jwt.decode(token, settings.secret_key, algorithms=[ALGORITHM])
        user_id: str = payload.get("sub")
        if user_id is None:
            raise credentials_exception
    except JWTError:
        raise credentials_exception
    
    user = db.query(UserModel).filter(UserModel.id == user_id).first()
    if user is None:
        raise credentials_exception
    return user
