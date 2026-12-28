"""Generated records only. No live identity service, footage or machine access required."""
import json
import tempfile
import unittest
import uuid
from pathlib import Path
from time import time
from unittest.mock import patch

from projects import ProjectError
from clinician.records import Store,freeze,resolved

try:
    import httpx
    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa
    from clinician.auth import verified
    from clinician.server import service
except ImportError:
    service=None


def fake(cid):
    return freeze({"projectId":cid, "alias":"Demo_2", "durationMs":5000,
            "frames":[0,42,83,127], "detector":"0.2.31","aiRevision":"2.1",
            "records":[dict(id="A01",source="A",status="Likely",original="V-1",key="smile",
                            startMs=120,endMs=550,note="not for distribution"),
                       dict(id="A02",source="A",status="Absent",original="V-2",key="reach",
                            startMs=0,endMs=5000),
                       dict(id="A03",source="A",status="Unclear",original="V-3",key="reach",
                            startMs=200,endMs=600),
                       dict(id="P01",source="P",status="Marked",key="smile",startMs=110,endMs=510)]},cid)


def command(revision=0,action="accept",id="A01",**kwargs):
    return dict(revision=revision,requestId=str(uuid.uuid4()),change=dict(action=action,id=id,**kwargs))


class Files:
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path=Path(tmp.name)
        self.media=self.path/"sensitive-name.mp4"
        self.media.write_bytes(bytes(range(100)))
        self.store=Store(self.path)
        self.id="a"*64
        self.store.queue(fake(self.id),self.media)

    def live(self):
        return json.loads(self.store.live.read_text(encoding="utf8"))["videos"][0]

    def write(self,*args,**kwargs):
        return self.store.save(self.id,command(*args,**kwargs),"test-reviewer")


class Decisions(Files,unittest.TestCase):
    def test_optional_profile_state_is_exported_only_if_reported(self):
        self.assertNotIn("sideViewExpressions",self.live())
        cid="d"*64
        data=dict(fake(cid),projectId=cid,sideViewExpressions="skipped")
        self.store.queue(freeze(data,cid),self.media)
        added=json.loads(self.store.live.read_text(encoding="utf8"))["videos"][-1]
        self.assertEqual(added["sideViewExpressions"],"skipped")
        with self.assertRaises(ProjectError): freeze(dict(data,sideViewExpressions="other"),cid)

    def test_two_sources_one_event_and_undo(self):
        event=dict(key="smile",startMs=140,endMs=520)
        self.write(0,"edit","P01",also="A01",event=event)
        first=self.live()
        self.assertEqual(first["humanEvents"],[])
        self.assertEqual(resolved(first),[dict(event,durationMs=380,sourceIds=["A01","P01"])])
        self.assertEqual(first["records"][0]["startMs"],120)
        self.assertEqual(first["pendingIds"],["A02","A03"])
        self.write(1,"reset","A01")
        self.assertEqual(self.live()["decisions"],{})
        self.write(2,"reject","P01",reason="duplicate")
        self.write(3,"accept","A01")
        self.assertEqual(resolved(self.live())[0]["sourceIds"],["A01"])
        self.write(4,"reject","A02",reason="incorrect_status")
        self.write(5,"reject","A03",reason="insufficient_evidence")
        self.write(6,"finish")
        self.assertEqual(self.live()["humanEvents"][0]["sourceIds"],["A01"])
        self.assertEqual(self.live()["decisions"]["P01"]["action"],"reject")

    def test_add_edit_remove_and_reopen(self):
        self.write(0,"add",event=dict(key="away",startMs=1600,endMs=None))
        row=self.live()["manual"][0]
        self.assertIsNone(row["durationMs"])
        self.write(1,"edit",row["id"],event=dict(key="reach",startMs=3210,endMs=5000))
        self.assertEqual(resolved(self.live())[0]["durationMs"],1790)
        self.assertEqual(self.live()["humanEvents"],[])
        self.write(2,"remove",row["id"])
        self.assertFalse(self.live()["humanEvents"])
        with self.assertRaises(ProjectError): self.write(3,"finish")
        with self.assertRaises(ProjectError): self.write(3,"finish",allowPending=True)
        for rev,name in enumerate(self.live()["pendingIds"],3):
            self.write(rev,"reject",name,reason="insufficient_evidence")
        self.write(7,"finish")
        with self.assertRaises(ProjectError): self.write(8)
        self.write(8,"reopen")
        self.assertFalse(self.live()["done"])

    def test_absence_and_unknown_are_not_positive(self):
        self.write(0,"accept","A02")
        self.write(1,"accept","A03")
        self.assertEqual(resolved(self.live()),[])
        self.write(2,"edit","A03",event=dict(startMs=40,endMs=90,key="away"))
        self.assertEqual(resolved(self.live())[0]["key"],"away")
        self.assertFalse(self.live()["readyForUse"])

    def test_stale_tab_or_duplicate_request(self):
        op=command()
        a=self.store.save(self.id,op,"test")
        self.assertEqual(a,self.store.save(self.id,op,"test"))
        with self.assertRaises(ProjectError) as ctx: self.write(0,"reject",reason="duplicate")
        self.assertEqual(ctx.exception.status,409)
        with self.assertRaises(ProjectError):self.store.save(self.id,op,"other")
        self.assertEqual(Store(self.path).get(self.id)["revision"],1)

    def test_live_file_locked_then_retry(self):
        op=command(action="add",event=dict(key="away",startMs=4500,endMs=4520))
        with patch("clinician.records.atomic",side_effect=PermissionError):
            with self.assertRaises(OSError): self.store.save(self.id,op,"test")
        self.store.save(self.id,op,"test")
        self.assertEqual(len(self.live()["manual"]),1)
        self.assertEqual(self.live()["revision"],1)

    def test_reject_malformed_changes(self):
        for a,b in [(-1,30),(0,0),(11,10),(12,5001),(1.1,20),(True,40),("a",500)]:
            with self.assertRaises(ProjectError): self.write(0,"add",event=dict(key="away",startMs=a,endMs=b))
        with self.assertRaises(ProjectError): self.write(0,"reject","A77",reason="duplicate")
        with self.assertRaises(ProjectError): self.write(0,"edit","A01",also="A03",event=dict(key="away",startMs=1,endMs=4))
        self.assertEqual(self.live()["revision"],0)

    def test_withdraw_requeue_and_independent_videos(self):
        self.store.queue(fake("b"*64),self.media)
        self.write()
        self.store.withdraw(self.id)
        self.assertEqual([v["id"] for v in self.store.listing()],["b"*64])
        with self.assertRaises(ProjectError): self.write(1)
        with self.assertRaises(ProjectError): self.store.media(self.id)
        self.store.queue(fake(self.id),self.media)
        self.assertEqual(self.store.get(self.id)["revision"],1)
        self.assertEqual(self.store.get("b"*64)["revision"],0)
        changed=fake(self.id)
        changed["records"][0]["startMs"]=407
        with self.assertRaises(ProjectError): self.store.queue(changed,self.media)
        self.assertNotIn("sensitive-name",self.store.live.read_text())
        self.assertNotIn("not for distribution",self.store.live.read_text())
        self.media.write_bytes(b"modified")
        with self.assertRaises(ProjectError): self.store.media(self.id)


@unittest.skipUnless(service,"Install requirements-clinician.txt for the HTTP tests")
class Web(Files,unittest.IsolatedAsyncioTestCase):
    async def test_isolation_range_and_csrf(self):
        base="http://127.0.0.1:8766"
        app,auth=service(self.path,base)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url=base) as client:
            for path in ["/videos","/videos/"+self.id,"/media/"+self.id]:
                self.assertEqual((await client.get(path)).status_code,401)
            invite={"token":auth.invite}
            self.assertEqual((await client.get("/",headers={"Host":"other.example"})).status_code,403)
            self.assertEqual((await client.get("/",headers={"X-Forwarded-For":"remote"})).status_code,403)
            client.headers["origin"]=base
            self.assertEqual((await client.post("/invite",json=invite)).status_code,200)
            self.assertEqual((await client.post("/invite",json=invite)).status_code,403)
            for path in ["/api/projects","/api/open","/project","/reviews.json","/api/analysis","/api/clinician",
                         "/api/batch/inventory","/api/batch/queue","/batch.mjs",
                         "/validated-markers.json","/validated-negatives.json","/validated-corrections.json","/media/"+"e"*64]:
                self.assertEqual((await client.get(path)).status_code,404)
            for path in ["/api/batch/find","/api/batch/link"]:
                self.assertEqual((await client.post(path,json={})).status_code,404)
            path="/videos/"+self.id
            self.assertEqual((await client.post(path,json=command())).status_code,403)
            client.headers["X-Review-CSRF"]=(await client.get("/session")).json()["csrf"]
            self.assertEqual((await client.post(path,json=command(),headers={"origin":"https://other.example"})).status_code,403)
            blocked=await client.post(path,json=command(action="finish",allowPending=True))
            self.assertEqual(blocked.status_code,400)
            self.assertFalse(self.live()["done"])
            for reason in (None,"invalid"):
                rejected=await client.post(path,json=command(action="reject",reason=reason))
                self.assertEqual(rejected.status_code,400)
            response=await client.post(path,json=command())
            self.assertEqual(response.status_code,200)
            self.assertNotIn("reviewer",response.json())
            self.assertEqual((await client.post(path,json=command())).status_code,409)
            part=await client.get("/media/"+self.id,headers={"Range":"bytes=10-13"})
            self.assertEqual(part.status_code,206)
            self.assertEqual(part.content,bytes(range(10,14)))
            self.assertIn("no-store",part.headers["cache-control"])
            self.assertEqual((await client.post("/logout",json={})).status_code,200)
            self.assertEqual((await client.get("/media/"+self.id)).status_code,401)

    async def test_remote_requires_allowlist_and_browser_state(self):
        origin="https://host.example.ts.net:8443"
        with self.assertRaises(ProjectError): service(self.path,origin)
        cfg={"client_id":"test","client_secret":"secret","email":"test@gmail.com"}
        app,auth=service(self.path,origin,cfg)
        self.assertIsNone(auth.invite)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url=origin) as client:
            self.assertEqual((await client.post("/invite",json={})).status_code,404)
            start=await client.get("/login")
            self.assertIn("code_challenge_method=S256",start.headers["location"])
            self.assertIn("Secure",start.headers["set-cookie"])
            wrong=await client.get("/callback?state=wrong&code=bad")
            self.assertEqual(wrong.headers["location"],"/?denied")
            self.assertEqual((await client.get("/videos")).status_code,401)

    def test_oidc_reject_wrong_user_and_replayed_nonce(self):
        key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        jwk=json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
        cfg=dict(client_id="web",email="test@gmail.com")
        keys=[dict(jwk,kid="test",alg="RS256")]
        claims=dict(aud="web",iss="https://accounts.google.com",email=cfg["email"],
                    email_verified=True,sub="1234",iat=int(time()),exp=int(time())+90,nonce="expected")
        def check(**updates):
            token=jwt.encode({**claims,**updates},key,algorithm="RS256",headers={"kid":"test"})
            return verified(token,cfg,"expected",keys)
        self.assertEqual(check(),"google:1234")
        for changes in (dict(email="someone@gmail.com"),dict(email_verified=False),
                        dict(nonce="old"),dict(azp="different")):
            with self.assertRaises(ProjectError): check(**changes)
        with self.assertRaises(jwt.InvalidTokenError): check(aud="other")


if __name__=="__main__":
    unittest.main()
