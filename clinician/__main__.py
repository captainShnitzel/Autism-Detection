"""Windows launcher, also runnable with python -m clinician --help."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import webbrowser

import uvicorn

from projects import ProjectError
from .media import test_clip
from .records import Store, atomic, check
from .server import service


def hostname():
    exe = shutil.which("tailscale") or str(Path(os.environ.get("ProgramFiles",""))/"Tailscale"/"tailscale.exe")
    try:
        result = subprocess.check_output([exe,"status","--json"],timeout=12)
        state = json.loads(result)
        name = state["Self"]["DNSName"].rstrip(".").lower()
        check(state["BackendState"]=="Running" and re.fullmatch(r"[a-z0-9-]+\.[a-z0-9-]+\.ts\.net",name),
              "Check that Tailscale is connected with MagicDNS enabled.")
    except (OSError,KeyError,ValueError,AttributeError,subprocess.SubprocessError) as exc:
        raise ProjectError("Could not read the Tailscale DNS name. Sign in on the host and enable MagicDNS.") from exc
    return "https://"+name+":8443"


def configure(base, origin):
    import tkinter
    from tkinter.filedialog import askopenfilename
    print("\nIn Google Cloud create a Web application OAuth client. Register this exact redirect URI:\n")
    print("    "+origin+"/callback\n")
    print("Download the client JSON and keep it private. Choose it in the dialog.")
    input("Press Enter to select the JSON...")
    root = tkinter.Tk()
    root.withdraw()
    path = askopenfilename(title="Google OAuth web client",filetypes=[("Google web client","*.json")])
    root.destroy()
    if not path:
        return
    try:
        web = json.loads(Path(path).read_text(encoding="utf-8-sig"))["web"]
        check(origin+"/callback" in web["redirect_uris"],"Add the displayed redirect URI and download a new client JSON.")
        identifier, secret = web["client_id"],web["client_secret"]
        check(isinstance(identifier,str) and identifier.endswith(".apps.googleusercontent.com")
              and isinstance(secret,str) and len(secret)>8,"Invalid web client.")
    except (KeyError,TypeError,ValueError) as exc:
        raise ProjectError("Select the downloaded Google Web application JSON.") from exc
    email = input("Approved Gmail or Google Workspace address: ").strip().lower()
    check(bool(re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+",email)),"Invalid email.")
    base.mkdir(parents=True,exist_ok=True)
    previous = base/"google.json"
    if previous.exists() and (base/"reviewer.account").exists():
        check(json.loads(previous.read_text(encoding="utf8"))["email"]==email,
              "Reviewer already assigned. Use a separate data directory for another reviewer.")
    atomic(previous,dict(email=email,client_id=identifier,client_secret=secret,origin=origin))
    print("Configuration saved locally. Remote review is still off.")


def host(root,remote,synthetic,config=None):
    port=8765 if remote else 8766
    origin=remote or "http://127.0.0.1:8766"
    app, auth=service(root,origin,config,synthetic)
    url=origin+"/"
    if auth.invite:
        url+="#"+auth.invite
    # Never open a link containing a login token until we own the port.
    class Runner(uvicorn.Server):
        async def startup(self,sockets=None):
            await super().startup(sockets=sockets)
            if not self.started:
                return
            print("\nSynthetic test only." if synthetic else "\nLive decisions: "+str(root/"reviews.json"))
            if remote:
                print("\nIn a separate Administrator PowerShell window start the dedicated Funnel:")
                print("  tailscale funnel --https=8443 http://127.0.0.1:8765")
                print("Stop that command with Ctrl+C BEFORE stopping this server.")
            if auth.invite:
                print("\nPrivate single-use link, valid for 15 minutes:")
            else:
                print("\nReviewer address (Google sign-in required):")
            print(url,flush=True)
            if not remote:
                threading.Timer(.4,webbrowser.open,args=[url]).start()
    Runner(uvicorn.Config(app,host="127.0.0.1",port=port,access_log=False,proxy_headers=False,
            server_header=False,ws="none",limit_concurrency=48,timeout_keep_alive=5,log_level="warning")).run()


def main():
    data = Path(os.environ.get("LOCALAPPDATA") or Path.home()/".local"/"share")/"Gaze Review"
    parser=argparse.ArgumentParser(description="Gaze Review - private clinician service")
    parser.add_argument("mode",nargs="?",choices=["practice","test","local","configure","remote","manage","setup","google-test"])
    parser.add_argument("--data-dir",type=Path,default=data,help="Same root as app.py --data-dir.")
    args=parser.parse_args()
    root=args.data_dir/"clinician"
    mode=args.mode
    if not mode:
        print("""
  Gaze Review 0.3.2  |  Clinician
  1  Practice here (generated example, no real data)
  2  Test Funnel (generated example, no real data)
  3  Preview the real queue on this PC
  4  Configure Google sign-in
  5  Start Google-protected remote review
  6  Inspect queue / withdraw videos
  7  Finish setup only
  8  Test Google sign-in with the generated example
""")
        mode=dict(zip("12345678",("practice","test","local","configure","remote","manage","setup","google-test"))).get(
            input("Select 1-8: ").strip())
        if not mode:
            return
    if mode=="setup":
        return
    if mode in ("practice","test"):
        remote=hostname() if mode=="test" else None
        print("Generating 20 seconds of test video at about 16 Mbps ...")
        with tempfile.TemporaryDirectory(prefix="gaze-practice-") as temp:
            test_clip(temp)
            host(Path(temp),remote,True)
    elif mode=="configure":
        configure(root,hostname())
    elif mode=="manage":
        store=Store(root)
        videos=store.listing()
        print("Saved decisions:",store.live)
        for i,v in enumerate(videos):
            print(i+1,v["alias"],"complete" if v["done"] else "open","revision",v["revision"])
        choice=input("Video number to withdraw, or Enter to leave unchanged: ").strip()
        if choice and choice.isdecimal() and 0<int(choice)<=len(videos):
            store.withdraw(videos[int(choice)-1]["id"])
            print("Withdrawn. Previously saved decisions are retained.")
    elif mode in ("remote","google-test"):
        origin=hostname()
        check((root/"google.json").is_file(),"Use option 4 to configure Google first.")
        config=json.loads((root/"google.json").read_text(encoding="utf8"))
        check(config and config.get("origin")==origin and config.get("email") and config.get("client_id")
              and config.get("client_secret"),"Use option 4 again for this hostname.")
        if mode=="google-test":
            with tempfile.TemporaryDirectory(prefix="gaze-google-practice-") as temp:
                print("Google-protected test for",config["email"])
                test_clip(temp)
                host(Path(temp),origin,True,config)
            return
        videos=Store(root).listing()
        check(videos,"Assign at least one video from Gaze Review first.")
        print("Only",config["email"],"will be authorized to review the following videos:")
        print(", ".join(v["alias"] for v in videos))
        if input("Start the private review service for these videos? [y/N] ").strip().lower()=="y":
            host(root,origin,False,config)
    else:
        host(root,None,False)


if __name__=="__main__":
    try:
        main()
    except (ProjectError,ValueError,OSError) as exc:
        print("Review startup failed:",exc)
        raise SystemExit(1)
