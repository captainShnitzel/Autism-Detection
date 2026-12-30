"""Private review service. Never mount the analysis application here."""
import json
import base64
import hmac
import os
import secrets
from pathlib import Path
import sqlite3
import time
from urllib.parse import urlsplit

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse, JSONResponse, RedirectResponse, Response
from starlette.routing import Route

from projects import ProjectError
from .auth import Auth, OtherAccount
from . import recovery
from .records import FULL_ROLES, Store, check

PUBLIC = Path(__file__).with_name("public")
HEADERS = {
    "Cache-Control":"private, no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
        "media-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; "
        "object-src 'none'; frame-ancestors 'none'; form-action 'self'",
    "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff",
    "X-Frame-Options":"DENY","Cross-Origin-Resource-Policy":"same-origin",
    "Permissions-Policy":"camera=(), microphone=(), geolocation=()",
}


async def body(request):
    check(request.headers.get("content-type","").split(";")[0]=="application/json","JSON required.",415)
    data = bytearray()
    async for chunk in request.stream():
        check(len(data)+len(chunk)<=4096,"Request too large.",413)
        data.extend(chunk)
    value = json.loads(data)
    check(isinstance(value,dict))
    return value


def recovery_secret(root):
    # A different data directory or server identity must not unlock old submissions.
    path = Path(root)/"pending.key"
    if not path.exists():
        temp = recovery.temp_path(path.parent)
        try:
            temp.write_bytes(secrets.token_bytes(32))
            recovery.flush(temp)
            try:
                # Do not replace another server's key if it won the startup race.
                os.link(temp, path)
                recovery.sync_dir(path.parent)
            except FileExistsError:
                pass
        finally:
            temp.unlink(missing_ok=True)
    secret = path.read_bytes()
    if len(secret) != 32:
        raise OSError("Invalid pending.key. Check the private review directory.")
    return secret


def edit_key(secret, user, actor, review, clip, fingerprint):
    context = json.dumps(["pending-v1", user, actor, review, clip, fingerprint]).encode()
    return base64.b64encode(hmac.digest(secret, context, "sha256")).decode("ascii")


def service(root, origin, config=None, synthetic=False, *, progress=None, owner_only=False):
    check(progress is None or (synthetic and config),"Progress is for Google practice only.")
    check(not owner_only or (synthetic and config and config.get("owner")),
          "Private team practice requires a configured owner and generated clip.")
    check((config and config.get("email") and config.get("client_id") and config.get("client_secret"))
          or synthetic or origin.startswith("http://127.0.0.1:"),
          "Google sign-in is required for remote review of recordings.")
    store = Store(root)
    store.export()
    secret = recovery_secret(root)
    auth = Auth(origin,config,Path(root)/"reviewer.account",owner_only=owner_only)
    host = urlsplit(origin).netloc.lower()

    async def endpoint(request):
        route = request.url.path
        if route in ("/","/review.css","/review.js","/pending.js"):
            name = "index.html" if route=="/" else route[1:]
            return FileResponse(PUBLIC/name,media_type={"index.html":"text/html","review.css":"text/css",
                "review.js":"text/javascript","pending.js":"text/javascript"}[name])
        if request.method=="POST":
            check(request.headers.get("origin")==origin,"Wrong origin.",403)
        if route=="/login" and config:
            response = RedirectResponse("/",303)
            auth.start(response)
            # Changing accounts must not carry the previous user's privileges forward.
            auth.sessions.pop(request.cookies.get(auth.cookie),None)
            response.delete_cookie(auth.cookie,path="/",secure=auth.secure,httponly=True)
            return response
        if route=="/callback" and config:
            try:
                user,role = await auth.finish(request)
            except OtherAccount:
                if progress and not auth.session(request):
                    progress.once("A different verified Google account was denied.")
                return RedirectResponse("/?denied",303)
            except Exception:
                # Do not log URLs, auth codes, emails, token responses or provider errors.
                if progress:
                    progress.failed()
                return RedirectResponse("/?denied",303)
            response = RedirectResponse("/",303)
            # Land on the public shell. It obtains a strict session via same-origin fetch.
            auth.login(response,user,role)
            response.delete_cookie(auth.cookie+"-login",path="/",secure=auth.secure,httponly=True)
            return response
        if route=="/invite" and not config:
            token = (await body(request)).get("token")
            check(auth.invite and time.time()<auth.until and token==auth.invite,"Invalid invitation.",403)
            auth.invite = None
            response = JSONResponse({"ok":True})
            auth.login(response,"test" if synthetic else "local")
            return response
        session = auth.session(request)
        actor = session["role"] if session else None
        allowed = auth.roles if actor in FULL_ROLES else (actor,)
        if route=="/session":
            info = dict(google=bool(config),test=synthetic,csrf=session["csrf"] if session else None)
            if session and len(allowed)>1:
                info.update(role=actor,reviews=allowed)
            return JSONResponse(info)
        check(session,"Sign in.",401)
        if request.method=="POST":
            check(request.headers.get("x-review-csrf")==session["csrf"],"Invalid session.",403)
        if route=="/logout":
            auth.sessions.pop(request.cookies.get(auth.cookie),None)
            if progress:
                progress.once("Review session signed out.")
            response = JSONResponse({"ok":True})
            response.delete_cookie(auth.cookie,path="/",secure=auth.secure,httponly=True)
            return response
        # The request can select a review, never the identity or its permissions.
        review = request.headers.get("x-review-target",actor)
        check(review in allowed,"Review access denied.",403)
        if route=="/videos":
            if progress:
                progress.once("Google sign-in accepted. Authenticated queue request received.")
            return JSONResponse(await run_in_threadpool(store.listing,review))
        clip = request.path_params["clip"]
        if route.startswith("/media/"):
            path = await run_in_threadpool(store.media,clip)
            # A single byte range suffices for browser seek. Reject multipart range abuse.
            if "," in request.headers.get("range",""):
                return Response(status_code=416)
            if progress:
                progress.once("Browser requested the practice video.")
            return FileResponse(path,media_type="video/mp4")
        if request.method=="POST":
            check(review==actor or request.headers.get("x-review-edit")==review+"/"+clip,
                  "Enable editing for this review first.",403)
            state = await run_in_threadpool(store.save,clip,await body(request),session["user"],review,actor)
            if progress:
                progress.saved((review,state["revision"]))
        else:
            state, fingerprint = await run_in_threadpool(store.load_review,clip,review)
            state["pendingKey"] = edit_key(secret, session["user"], actor, review, clip, fingerprint)
            if progress:
                progress.loaded((review,state["revision"]))
        # Personal identity belongs only in the host audit log.
        state.pop("reviewer",None)
        return JSONResponse(state)

    async def handle(request):
        try:
            # Funnel normally preserves Host. Some proxies substitute the loopback host.
            supplied = request.headers.get("host","").lower()
            check(supplied==host or (auth.secure and supplied=="127.0.0.1:8765"),"Unknown host.",403)
            if not auth.secure:
                check(not any(key in request.headers for key in ("forwarded","x-forwarded-for",
                      "x-forwarded-host","x-forwarded-proto","tailscale-funnel-request")),"Local only.",403)
            response = await endpoint(request)
        except ProjectError as exc:
            response = JSONResponse({"error":str(exc)},status_code=exc.status)
        except (ValueError,TypeError,KeyError,OverflowError,RecursionError):
            response = JSONResponse({"error":"Invalid data."},status_code=400)
        except (OSError,sqlite3.Error) as exc:
            print("Review storage error:", type(exc).__name__,
                  "Check database, free space, backup drive and export locks.", flush=True)
            response = JSONResponse({"error":"Storage unavailable. Retry."},status_code=503)
        response.headers.update(HEADERS)
        return response

    routes = [Route(p,handle,methods=["GET"]) for p in
              ("/","/review.css","/review.js","/pending.js","/session","/videos","/media/{clip}")]
    routes += [Route("/videos/{clip}",handle,methods=["GET","POST"]), Route("/logout",handle,methods=["POST"])]
    if config:
        routes += [Route("/login",handle),Route("/callback",handle)]
    else:
        routes.append(Route("/invite",handle,methods=["POST"]))
    return Starlette(routes=routes),auth
