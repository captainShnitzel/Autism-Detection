"""Local checks and host-only feedback for disposable, Google-protected practice."""
import httpx

from .records import check


async def preflight(app, origin, clips):
    """Exercise the actual routes before binding a socket. Never contact Google."""
    check(len(clips)==1 and clips[0]["alias"]=="Demo_0","Expected one generated practice video.")
    clip=clips[0]["id"]
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url=origin) as client:
        session=await client.get("/session")
        check(session.status_code==200 and session.json()==dict(google=True,test=True,csrf=None),
              "Expected a signed-out Google practice session.")
        for path in ("/videos","/videos/"+clip,"/media/"+clip):
            response=await client.get(path,headers={"range":"bytes=0-1"})
            check(response.status_code==401,"Practice access check failed. Server stopped.")
        response=await client.post("/invite",json={},headers={"origin":origin})
        check(response.status_code==404,"Unexpected link login. Server stopped.")
    print("[LOCAL] Signed-out requests blocked for queue, findings and video. Link login off.")


class Progress:
    """No URL, user identifier, cookie, submitted values or exception text in the log."""
    def __init__(self):
        self.reported=set()
        self.saved_revision=None

    def once(self, message):
        if message not in self.reported:
            self.reported.add(message)
            print("[OK] "+message,flush=True)

    def saved(self, revision):
        self.saved_revision=revision
        self.once("Edit saved. Refresh the review page to check it.")

    def loaded(self, revision):
        if revision==self.saved_revision and revision:
            self.once("Saved revision read back from the practice database.")

    def failed(self):
        print("[CHECK] Sign-in incomplete. Retry in a fresh private window. Check the client,"
              " callback address and host clock if it persists.",flush=True)
