
### Browser sessions

The web UI signs in through the API's HttpOnly session cookie. Deploy the web UI
and API on the same site or forward API routes with a reverse proxy. Leave
`REACT_APP_API_URL` empty for same-origin routing, or set it to the API's public
URL and include the frontend origin in the backend's `CORS_ORIGINS` list.
If a browser blocks cross-site cookies, the UI uses a tab-only session. That
session ends on reload. Existing browser-local sessions require a new sign-in
after upgrading. The bearer-token
endpoint remains available to API clients.
