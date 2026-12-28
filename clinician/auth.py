"""Google OpenID Connect. Only the host assigns review roles."""
from base64 import urlsafe_b64encode
import hashlib
from pathlib import Path
import re
import secrets
from time import time
from urllib.parse import urlencode

import httpx
import jwt
from projects import ProjectError

from .records import FULL_ROLES, PRIMARY, check

AUTH = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN = "https://oauth2.googleapis.com/token"
KEYS = "https://www.googleapis.com/oauth2/v3/certs"


class OtherAccount(ProjectError):
    """A valid Google identity that does not match the approved address."""


def grant():
    return secrets.token_urlsafe(32)


def roster(config):
    """The original single-reviewer configuration remains valid."""
    roles = {PRIMARY:config.get("email")}
    roles.update({role:config[role] for role in FULL_ROLES if role in config})
    check(all(isinstance(value,str) and re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+",value)
              for value in roles.values()),"Use a primary Google address for each reviewer.")
    roles = {role:value.lower() for role,value in roles.items()}
    check(len(set(roles.values()))==len(roles),"Each reviewer must use a different Google account.")
    return roles


def account_pin(pin, role):
    return pin if role==PRIMARY else pin.with_name("reviewer."+role+".account")


def verified_identity(token, config, nonce, keys):
    # Use trusted Google keys only. Never use a URL or an algorithm from a received token.
    kid = jwt.get_unverified_header(token)["kid"]
    key = next(k for k in keys if k["kid"]==kid and k["kty"]=="RSA" and k["alg"]=="RS256")
    claims = jwt.decode(token,jwt.PyJWK.from_dict(key).key,algorithms=["RS256"],
                        audience=config["client_id"],issuer=["accounts.google.com","https://accounts.google.com"],
                        options={"require":["exp","iat","aud","iss","sub","nonce","email","email_verified"]})
    check(claims["nonce"]==nonce and claims.get("azp",config["client_id"])==config["client_id"]
          and claims["email_verified"] is True
          and (claims["email"].lower().endswith("@gmail.com") or bool(claims.get("hd")))
          and bool(claims["sub"]),"Sign-in denied.",403)
    for role,address in roster(config).items():
        if claims["email"].lower()==address:
            return "google:"+claims["sub"],role
    raise OtherAccount("Sign-in denied.",403)


def verified(token, config, nonce, keys):
    return verified_identity(token,config,nonce,keys)[0]


class Auth:
    def __init__(self, origin, config=None, pin=None, *, owner_only=False):
        self.origin = origin
        self.secure = origin.startswith("https://")
        self.config = config
        self.roles = tuple(roster(config)) if config else (PRIMARY,)
        self.owner_only = owner_only
        self.pin = Path(pin) if pin else None
        self.cookie = "__Host-gr" if self.secure else "gr-local"
        self.sessions, self.pending = {}, {}
        self.invite = None if config else grant()
        self.until = time()+900

    def set_cookie(self, response, name, value, seconds):
        response.set_cookie(self.cookie+name,value,max_age=seconds,path="/",httponly=True,
                            secure=self.secure,samesite="lax" if name else "strict")

    def login(self, response, user, role=PRIMARY):
        now = time()
        self.sessions = {k:v for k,v in self.sessions.items() if v["expires"]>now}
        sid = grant()
        self.sessions[sid] = dict(user=user,role=role,csrf=grant(),expires=now+8*3600,last=now)
        self.set_cookie(response,"",sid,8*3600)

    def session(self, request):
        sid = request.cookies.get(self.cookie)
        item = self.sessions.get(sid)
        now = time()
        if not item or item["expires"]<=now or now-item["last"]>3600:
            self.sessions.pop(sid,None)
            return None
        item["last"]=now
        return item

    def start(self, response):
        now = time()
        self.pending = {k:v for k,v in self.pending.items() if v[0]>now}
        check(len(self.pending)<128,"Too many sign-in requests.",429)
        state, nonce, browser, verifier = grant(),grant(),grant(),grant()
        self.pending[state]=(now+600,browser,nonce,verifier)
        self.set_cookie(response,"-login",browser,600)
        challenge = urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        response.headers["location"]=AUTH+"?"+urlencode(dict(
            client_id=self.config["client_id"],redirect_uri=self.origin+"/callback",response_type="code",
            scope="openid email",state=state,nonce=nonce,code_challenge=challenge,code_challenge_method="S256",
            prompt="select_account"))

    async def finish(self, request):
        saved = self.pending.pop(request.query_params.get("state"),None)
        check(saved and saved[0]>time() and saved[1]==request.cookies.get(self.cookie+"-login"),
              "Sign-in expired.",403)
        async with httpx.AsyncClient(timeout=12,trust_env=False) as client:
            res = await client.post(TOKEN,data=dict(client_id=self.config["client_id"],
                client_secret=self.config["client_secret"],code=request.query_params["code"],
                grant_type="authorization_code",redirect_uri=self.origin+"/callback",code_verifier=saved[3]))
            res.raise_for_status()
            certs = await client.get(KEYS)
            certs.raise_for_status()
        user,role = verified_identity(res.json()["id_token"],self.config,saved[2],certs.json()["keys"])
        if self.owner_only and role!="owner":
            raise OtherAccount("Sign-in denied.",403)
        pin = account_pin(self.pin,role)
        for other in (PRIMARY,*FULL_ROLES):
            other_pin = account_pin(self.pin,other)
            if other!=role and other_pin.exists():
                check(other_pin.read_text(encoding="utf8")!=user,"Account already assigned.",403)
        # A re-assigned email cannot take over a previous reviewer's identity.
        try:
            with pin.open("x",encoding="utf8") as f:
                f.write(user)
        except FileExistsError:
            check(pin.read_text(encoding="utf8")==user,"Account has changed.",403)
        return user,role
