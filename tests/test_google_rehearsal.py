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
SUPERVISOR = "supervisor@example.org"
OWNER = "owner@example.org"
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

    def test_team_settings_private_practice_and_revocation(self):
        before = self.snapshot()
        addresses = f"assigned@example.org {SUPERVISOR.upper()} {OWNER}"
        def setup(line, confirm):
            with patch.object(launcher,"select_json",return_value=self.client), \
                 patch("builtins.input",side_effect=["",line,confirm]), redirect_stdout(io.StringIO()):
                launcher.configure(self.root,ORIGIN,team=True)

        setup(addresses,"n")
        self.assertEqual(before,self.snapshot())
        setup(addresses,"y")
        saved = self.snapshot()
        self.assertEqual(json.loads(saved["google.json"]),dict(self.live,supervisor=SUPERVISOR,owner=OWNER))
        with patch.object(sys,"argv",["clinician","owner-test","--data-dir",str(self.data)]), \
             patch.object(launcher,"hostname",return_value=ORIGIN), \
             patch.object(launcher,"test_clip"), patch.object(launcher,"host") as host, \
             redirect_stdout(io.StringIO()):
            launcher.main()
        self.assertTrue(host.call_args.kwargs["owner_only"])
        folder,_,synthetic,_ = host.call_args.args
        self.assertTrue(synthetic)
        self.assertNotEqual(folder,self.root)
        self.assertFalse(folder.exists())
        self.assertEqual(saved,self.snapshot())
        (self.root/"reviewer.supervisor.account").write_text("google:locked")
        with self.assertRaises(ProjectError):
            setup(addresses.replace(SUPERVISOR.upper(),TESTER),"y")
        setup(addresses.replace(SUPERVISOR.upper(),"-"),"y")
        self.assertNotIn("supervisor",json.loads(self.snapshot()["google.json"]))
        self.assertTrue((self.root/"reviewer.supervisor.account").exists())
        self.assertEqual(before["reviews.json"],self.snapshot()["reviews.json"])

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

    async def sign_in(self, client, address, subject):
        if not hasattr(self,"key"):
            self.key = rsa.generate_private_key(public_exponent=65537,key_size=2048)
        key = self.key
        public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
        async_client = httpx.AsyncClient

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

    async def test_verified_rejection_login_edit_reload_logout(self):
        client = self.client
        with redirect_stdout(io.StringIO()) as output:
            await preflight(self.app,ORIGIN,self.db.listing())
            await client.get("/callback?state=invalid&code=not-valid")
            self.assertNotIn("different verified",output.getvalue())
            denied = await self.sign_in(client,"someone@example.org","other")
            self.assertEqual(denied.headers["location"],"/?denied")
            self.assertIn("different verified",output.getvalue())
            self.assertEqual((await client.get("/videos")).status_code,401)
            self.assertFalse((self.root/"reviewer.account").exists())
            allowed = await self.sign_in(client,TESTER,"abc")
            self.assertEqual(allowed.headers["location"],"/")
            self.assertEqual((await client.get("/videos")).status_code,200)
            self.assertEqual((await client.get("/media/"+self.cid)).content,b"practice")
            path = "/videos/"+self.cid
            csrf = (await client.get("/session")).json()["csrf"]
            headers = {"origin":ORIGIN,"x-review-csrf":csrf}
            payload = dict(revision=0,requestId=str(uuid.uuid4()),change=dict(action="reject",id="P01",reason="no_event"))
            self.assertEqual((await client.post(path,json=payload,headers=headers)).status_code,200)
            self.assertNotIn("read back",output.getvalue())
            state = (await client.get(path)).json()
            self.assertEqual(state["decisions"]["P01"]["action"],"reject")
            self.assertIn("read back",output.getvalue())
            self.assertEqual((await client.post("/logout",headers=headers)).status_code,200)
            self.assertEqual((await client.get("/media/"+self.cid)).status_code,401)
            self.assertEqual((await self.sign_in(client,TESTER,"replacement")).headers["location"],"/?denied")
        for private in (TESTER, "someone@example.org",CLIENT["client_secret"],"practice-code",csrf):
            self.assertNotIn(private,output.getvalue())

    def browser(self, app):
        client = httpx.AsyncClient(base_url=ORIGIN,transport=httpx.ASGITransport(app=app))
        self.addAsyncCleanup(client.aclose)
        return client

    async def test_owner_rehearsal_and_account_pins(self):
        cfg = dict(self.cfg,supervisor=SUPERVISOR,owner=OWNER)
        with self.assertRaises(ProjectError):
            service(self.root,ORIGIN,dict(cfg,owner=SUPERVISOR.upper()))
        with self.assertRaises(ProjectError):
            service(self.root,ORIGIN,cfg,owner_only=True)
        app,_ = service(self.root,ORIGIN,cfg,synthetic=True,owner_only=True)
        browser = self.browser(app)
        for address in (TESTER,SUPERVISOR,"unlisted@example.org"):
            self.assertEqual((await self.sign_in(browser,address,"other")).headers["location"],"/?denied")
            self.assertEqual((await browser.get("/videos")).status_code,401)
        self.assertFalse(list(self.root.glob("*.account")))
        self.assertEqual((await self.sign_in(browser,OWNER,"owner-id")).headers["location"],"/")
        self.assertEqual((await browser.get("/session")).json()["role"],"owner")
        self.assertEqual((await self.sign_in(browser,SUPERVISOR,"sup-id")).headers["location"],"/?denied")
        self.assertEqual((await browser.get("/media/"+self.cid)).status_code,401)
        normal = self.browser(service(self.root,ORIGIN,cfg)[0])
        for address,sub in ((SUPERVISOR,"owner-id"),(OWNER,"new-id")):
            self.assertEqual((await self.sign_in(normal,address,sub)).headers["location"],"/?denied")
        self.assertEqual((await self.sign_in(normal,SUPERVISOR,"sup-id")).headers["location"],"/")
        self.assertEqual((await self.sign_in(normal,SUPERVISOR,"changed")).headers["location"],"/?denied")
        self.assertEqual((await normal.get("/videos")).status_code,401)
        self.assertEqual((await self.sign_in(self.client,SUPERVISOR,"sup-id")).headers["location"],"/?denied")

    async def test_independent_reviews_explicit_edits_and_withdrawal(self):
        cfg = dict(self.cfg,supervisor=SUPERVISOR,owner=OWNER)
        app,_ = service(self.root,ORIGIN,cfg)
        clinician,supervisor,owner = (self.browser(app) for _ in range(3))
        path = "/videos/"+self.cid
        for client,address,role in [(clinician,TESTER,"clinician"),(supervisor,SUPERVISOR.upper(),"supervisor"),
                                    (owner,OWNER,"owner")]:
            result = await self.sign_in(client,address,role+"-id")
            self.assertEqual(result.headers["location"],"/")
            info = (await client.get("/session")).json()
            self.assertNotIn("@",str(info))
            if role=="clinician":
                self.assertNotIn("reviews",info)
            else:
                self.assertEqual(info["role"],role)
                self.assertCountEqual(info["reviews"],("clinician","supervisor","owner"))
            client.headers.update({"origin":ORIGIN,"x-review-csrf":info["csrf"]})
        def command(revision,action,**extra):
            return dict(requestId=str(uuid.uuid4()),revision=revision,change=dict(action=action,id="P01",**extra))
        def target(role, edit=False):
            result = {"x-review-target":role}
            if edit:
                result["x-review-edit"] = role+"/"+self.cid
            return result
        forged = target("supervisor",True)
        for url in (path,"/videos"):
            self.assertEqual((await clinician.get(url,headers=forged)).status_code,403)
        self.assertEqual((await clinician.post(path,json=command(0,"accept"),headers=forged)).status_code,403)
        self.assertEqual((await supervisor.get(path,headers=target("unknown"))).status_code,403)
        self.assertEqual((await clinician.post(path,json=command(0,"accept"))).status_code,200)
        self.assertEqual((await clinician.post(path,json=command(1,"finish"))).status_code,200)
        self.assertTrue((await clinician.get("/videos")).json()[0]["done"])
        for client in (supervisor,owner):
            state = (await client.get(path)).json()
            self.assertEqual((state["revision"],state["decisions"],state["done"]),(0,{},False))
            self.assertNotIn("reviewer",state)
            self.assertNotIn("additionalReviews",state)
            self.assertFalse((await client.get("/videos")).json()[0]["done"])
            self.assertTrue((await client.get(path,headers=target("clinician"))).json()["done"])
        reject = command(0,"reject",reason="no_event")
        for _ in range(2):
            saved = await supervisor.post(path,json=reject)
            self.assertEqual(saved.json()["revision"],1)
        manual = command(0,"add",event=dict(key="smile",startMs=40,endMs=80))
        self.assertEqual((await owner.post(path,json=manual)).status_code,200)
        self.assertEqual(len((await supervisor.get(path,headers=target("owner"))).json()["manual"]),1)
        self.assertEqual((await supervisor.get(path)).json()["manual"],[])
        video = json.loads(self.db.live.read_text())["videos"][0]
        self.assertEqual(video["humanEvents"][0]["sourceIds"],["P01"])
        self.assertEqual(video["additionalReviews"]["supervisor"]["humanEvents"],[])
        self.assertEqual(video["additionalReviews"]["owner"]["humanEvents"],[])
        self.assertEqual(video["additionalReviews"]["owner"]["manual"][0]["durationMs"],40)
        self.assertFalse(video["additionalReviews"]["owner"]["readyForUse"])
        markers = json.loads(self.db.markers.read_text())["videos"]
        self.assertEqual([v["events"] for v in markers], [video["humanEvents"]])
        change = command(2,"reopen")
        self.assertEqual((await supervisor.post(path,json=change,headers=target("clinician"))).status_code,403)
        headers = target("clinician",True)
        self.assertEqual((await supervisor.post(path,json=change,headers=headers)).status_code,200)
        self.assertEqual((await clinician.post(path,json=command(2,"reopen"))).status_code,409)
        self.assertEqual((await supervisor.post(path,json=reject,headers=headers)).status_code,409)
        self.assertEqual((await supervisor.post(path,json=command(3,"reject",reason="wrong_timing"),headers=headers)).status_code,200)
        self.assertEqual((await clinician.get(path)).json()["decisions"]["P01"]["action"],"reject")
        self.assertEqual((await supervisor.get(path)).json()["revision"],1)
        with self.db.db() as db:
            row = db.execute("SELECT * FROM review_history WHERE request=?",(change["requestId"],)).fetchone()
            self.assertEqual((row["actor_role"],row["review_role"],row["reviewer"]),
                             ("supervisor","clinician","google:supervisor-id"))
        self.db.withdraw(self.cid)
        for client in (owner,clinician,supervisor):
            self.assertEqual((await client.get("/videos")).json(),[])
            self.assertEqual((await client.get("/media/"+self.cid)).status_code,404)
            self.assertEqual((await client.post(path,json=command(1,"finish"))).status_code,404)
