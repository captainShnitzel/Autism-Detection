"""Offline only. Credentials and identities are disposable test fixtures."""
import io
import json
import sys
import tempfile
import unittest
import uuid
from contextlib import redirect_stdout
from pathlib import Path
from time import time
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from projects import ProjectError
from clinician.records import Store, freeze

try:
    import httpx
    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa
    from clinician import __main__ as launcher
    from clinician import auth
    from clinician.rehearsal import Progress, preflight
    from clinician.server import service
except ImportError:
    launcher = None

ORIGIN = "https://host.example.ts.net:8443"
TESTER = "test-reviewer@example.org"
CLIENT = dict(client_id="practice.apps.googleusercontent.com",
              redirect_uris=[ORIGIN+"/callback"], client_secret="test-value-only")


@unittest.skipUnless(launcher, "Install requirements-clinician.txt for the launcher tests")
class RehearsalLauncher(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name)
        self.client = self.data/"test-client.json"
        self.client.write_text(json.dumps({"web":CLIENT}), encoding="utf-8-sig")
        self.root = self.data/"clinician"
        self.root.mkdir()
        self.live = dict(email="assigned@example.org", origin=ORIGIN,
                         client_id=CLIENT["client_id"], client_secret=CLIENT["client_secret"])
        (self.root/"google.json").write_text(json.dumps(self.live))
        (self.root/"reviewer.account").write_text("google:original")
        (self.root/"reviews.json").write_text("untouched")

    def snapshot(self):
        return {f.name:f.read_bytes() for f in self.root.iterdir()}

    def test_rehearsal_never_reads_live_config_or_queue(self):
        (self.root/"google.json").write_text("unreadable on purpose")
        before = self.snapshot()
        for mode in ("rehearse", "google-test"):
            if mode == "google-test":
                (self.root/"google.json").write_text(json.dumps(self.live))
                before = self.snapshot()
            with patch.object(sys, "argv", ["clinician",mode,"--data-dir",str(self.data)]), \
                 patch.object(launcher,"hostname",return_value=ORIGIN), \
                 patch.object(launcher,"select_json",return_value=self.client), \
                 patch("builtins.input",side_effect=["",TESTER]), \
                 patch.object(launcher,"test_clip") as video, patch.object(launcher,"host") as host, \
                 redirect_stdout(io.StringIO()) as output:
                launcher.main()
            host.assert_called_once()
            directory, origin, synthetic, config = host.call_args.args
            self.assertEqual(directory, Path(video.call_args.args[0]))
            self.assertTrue(synthetic)
            self.assertFalse(directory.exists())
            self.assertEqual(origin, ORIGIN)
            self.assertEqual(config["email"], TESTER if mode=="rehearse" else self.live["email"])
            self.assertEqual(self.snapshot(), before)
            self.assertNotIn(CLIENT["client_secret"], output.getvalue())

    def test_wrong_web_client_redirects_and_missing_secret(self):
        for data in ({"installed":CLIENT}, {"web":None}, {"web":dict(CLIENT, client_secret="")},
                     {"web":dict(CLIENT, redirect_uris=ORIGIN+"/callback")},
                     {"web":dict(CLIENT, redirect_uris=[ORIGIN+"/callback/"])},
                     {"web":dict(CLIENT, redirect_uris=["https://host.example.ts.net/callback"])}):
            self.client.write_text(json.dumps(data))
            with self.assertRaises(ProjectError):
                launcher.read_client(self.client, ORIGIN)

    def test_cancel_and_reviewer_lock(self):
        before = self.snapshot()
        with patch.object(launcher,"select_json",return_value=""), \
             patch("builtins.input",return_value=""), redirect_stdout(io.StringIO()):
            launcher.configure(self.root, ORIGIN)
        with patch.object(launcher,"select_json",return_value=self.client), \
             patch("builtins.input",side_effect=["",TESTER]), redirect_stdout(io.StringIO()):
            with self.assertRaises(ProjectError):
                launcher.configure(self.root, ORIGIN)
        self.assertEqual(before, self.snapshot())

    def test_persistent_setup_and_file_picker_fallback(self):
        fresh = self.data/"new"
        with patch.dict(sys.modules,{"tkinter":None}), \
             patch("builtins.input",side_effect=["",f'"{self.client}"',TESTER.upper()]), \
             redirect_stdout(io.StringIO()) as output:
            launcher.configure(fresh, ORIGIN)
        config = json.loads((fresh/"google.json").read_text())
        self.assertEqual(config,dict(self.live,email=TESTER))
        self.assertFalse((fresh/"reviewer.account").exists())
        self.assertNotIn(CLIENT["client_secret"],output.getvalue())

    def test_meeting_mode_never_needs_google_or_tailscale(self):
        before = self.snapshot()
        with patch.object(sys,"argv",["clinician","practice","--data-dir",str(self.data)]), \
             patch.object(launcher,"hostname",side_effect=AssertionError), \
             patch.object(launcher,"google_settings",side_effect=AssertionError), \
             patch.object(launcher,"test_clip") as video, patch.object(launcher,"host") as host, \
             redirect_stdout(io.StringIO()):
            launcher.main()
        host.assert_called_once_with(Path(video.call_args.args[0]),None,True)
        self.assertFalse(Path(video.call_args.args[0]).exists())
        self.assertEqual(before,self.snapshot())


@unittest.skipUnless(launcher, "Install requirements-clinician.txt for the sign-in tests")
class RehearsalFlow(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = Store(self.root)
        self.cid = "c"*64
        sample = self.root/"demo.mp4"
        sample.write_bytes(b"practice")
        body = freeze(dict(projectId=self.cid, alias="Demo_0", detector="0.2.31", aiRevision="2.1",
                           frames=[0,100,200], durationMs=300, records=[
                               dict(id="P01",source="P",status="Marked",key="smile",startMs=0,endMs=100)
                           ]), self.cid)
        self.db.queue(body, sample)
        self.cfg = dict(CLIENT, email=TESTER, origin=ORIGIN)
        self.progress = Progress()
        self.app,_ = service(self.root, ORIGIN, self.cfg, True, progress=self.progress)
        self.client = httpx.AsyncClient(base_url=ORIGIN,transport=httpx.ASGITransport(app=self.app))
        self.addAsyncCleanup(self.client.aclose)

    async def test_checks_are_isolated_and_fail_closed(self):
        with self.assertRaises(ProjectError):
            service(self.root,ORIGIN,self.cfg,False,progress=self.progress)
        with self.assertRaises(ProjectError):
            await preflight(self.app,ORIGIN,[])
        link_app,_ = service(self.root,ORIGIN,synthetic=True)
        with self.assertRaises(ProjectError):
            await preflight(link_app,ORIGIN,self.db.listing())

    async def test_verified_rejection_login_edit_reload_logout(self):
        client = self.client
        key = rsa.generate_private_key(public_exponent=65537,key_size=2048)
        public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
        async_client = httpx.AsyncClient

        async def sign_in(address, subject):
            start = await client.get("/login")
            q = parse_qs(urlsplit(start.headers["location"]).query)
            self.assertEqual(q["scope"],["openid email"])
            self.assertEqual(q["redirect_uri"],[ORIGIN+"/callback"])
            now = int(time())
            claims = dict(sub=subject,email=address,email_verified=True,hd="example.org",
                          iss="https://accounts.google.com",aud=CLIENT["client_id"],
                          nonce=q["nonce"][0],iat=now,exp=now+300)
            token = jwt.encode(claims,key,algorithm="RS256",headers={"kid":"trial"})
            def exchange(req):
                if str(req.url)==auth.KEYS:
                    return httpx.Response(200,json={"keys":[dict(public,kid="trial",alg="RS256")]})
                self.assertEqual(str(req.url),auth.TOKEN)
                form = parse_qs(req.content.decode())
                self.assertEqual(form["redirect_uri"],q["redirect_uri"])
                self.assertTrue(form["code_verifier"])
                return httpx.Response(200,json={"id_token":token})
            def offline(**kwargs):
                return async_client(transport=httpx.MockTransport(exchange),**kwargs)
            with patch.object(auth.httpx,"AsyncClient",side_effect=offline):
                return await client.get("/callback",params={"state":q["state"][0],"code":"practice-code"})

        with redirect_stdout(io.StringIO()) as output:
            await preflight(self.app,ORIGIN,self.db.listing())
            await client.get("/callback?state=invalid&code=not-valid")
            self.assertNotIn("different verified",output.getvalue())
            denied = await sign_in("someone@example.org","other")
            self.assertEqual(denied.headers["location"],"/?denied")
            self.assertIn("different verified",output.getvalue())
            self.assertEqual((await client.get("/videos")).status_code,401)
            self.assertFalse((self.root/"reviewer.account").exists())
            allowed = await sign_in(TESTER,"abc")
            self.assertEqual(allowed.headers["location"],"/")
            self.assertEqual((await client.get("/videos")).status_code,200)
            self.assertEqual((await client.get("/media/"+self.cid)).content,b"practice")
            path = "/videos/"+self.cid
            csrf = (await client.get("/session")).json()["csrf"]
            headers = {"origin":ORIGIN,"x-review-csrf":csrf}
            payload = dict(revision=0,requestId=str(uuid.uuid4()),change=dict(action="reject",id="P01"))
            self.assertEqual((await client.post(path,json=payload,headers=headers)).status_code,200)
            self.assertNotIn("read back",output.getvalue())
            state = (await client.get(path)).json()
            self.assertEqual(state["decisions"]["P01"]["action"],"reject")
            self.assertIn("read back",output.getvalue())
            self.assertEqual((await client.post("/logout",headers=headers)).status_code,200)
            self.assertEqual((await client.get("/media/"+self.cid)).status_code,401)
            self.assertEqual((await sign_in(TESTER,"replacement")).headers["location"],"/?denied")
        for private in (TESTER, "someone@example.org",CLIENT["client_secret"],"practice-code",csrf):
            self.assertNotIn(private,output.getvalue())
