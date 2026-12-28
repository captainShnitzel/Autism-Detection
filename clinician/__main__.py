"""Windows launcher, also runnable with python -m clinician --help."""
import argparse
import asyncio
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
from .records import RELEASE, Store, atomic, check
from .rehearsal import Progress, preflight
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


def select_json():
    try:
        import tkinter
        from tkinter.filedialog import askopenfilename
    except ImportError:
        return input("File picker unavailable. Paste the JSON file path (blank cancels): ").strip().strip('"')
    try:
        root = tkinter.Tk()
        root.withdraw()
        try:
            return askopenfilename(parent=root,title="Google OAuth web client",filetypes=[("Google web client","*.json")])
        finally:
            root.destroy()
    except tkinter.TclError:
        return input("File picker unavailable. Paste the JSON file path (blank cancels): ").strip().strip('"')


def read_client(path, origin):
    try:
        web = json.loads(Path(path).read_text(encoding="utf-8-sig"))["web"]
        uris = web.get("redirect_uris")
        check(isinstance(uris,list) and origin+"/callback" in uris,
              "Missing exact redirect URI. Check the Web client in Google Cloud and select its matching JSON.")
        identifier, secret = web["client_id"],web["client_secret"]
        check(isinstance(identifier,str) and identifier.endswith(".apps.googleusercontent.com")
              and isinstance(secret,str) and len(secret)>8,"Invalid web client.")
    except (AttributeError,KeyError,TypeError,ValueError) as exc:
        raise ProjectError("Select the downloaded Google Web application JSON.") from exc
    return dict(client_id=identifier,client_secret=secret,origin=origin)


def google_settings(origin, *, temporary):
    if temporary:
        print("\nGoogle rehearsal | Generated video only. Your reviewer settings stay untouched.")
    else:
        print("\nSet the approved clinician for real review. Remote access stays off.")
    print("Google Auth Platform > Clients > Create client > Web application")
    print("Under Authorized redirect URIs, add this exact address before creating the client:\n")
    print("    "+origin+"/callback\n")
    print("Keep the downloaded JSON private and outside this repository.")
    if input("Press C then Enter to open Google Clients, or Enter alone to select the JSON: ").strip().lower()=="c":
        url="https://console.cloud.google.com/auth/clients"
        print(url)
        webbrowser.open(url)
        input("After downloading the client JSON, press Enter to choose it...")
    while True:
        path=select_json()
        if not path:
            return None
        try:
            config=read_client(path,origin)
            break
        except (OSError,ProjectError) as exc:
            print(str(exc) if isinstance(exc,ProjectError) else "Could not read the selected file.")
            if input("Choose another file? [Y/n] ").strip().lower()=="n":
                return None
    prompt="Your test Google email (this run only)" if temporary else "Approved clinician's Google email"
    print("Use the primary Gmail or Google Workspace address.")
    while True:
        email=input(prompt+" (blank cancels): ").strip().lower()
        if not email:
            return None
        if re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+",email):
            return dict(config,email=email)
        print("Enter one full email address.")


def configure(base, origin):
    config=google_settings(origin,temporary=False)
    if not config:
        return
    base.mkdir(parents=True,exist_ok=True)
    previous = base/"google.json"
    if previous.exists() and (base/"reviewer.account").exists():
        check(json.loads(previous.read_text(encoding="utf8"))["email"]==config["email"],
              "Reviewer already assigned. Use a separate data directory for another reviewer.")
    atomic(previous,config)
    print("Configuration saved locally. Remote review is still off. Use option 8 to test.")


def google_practice(origin, config):
    # Both rehearsals have their own database and identity pin. Never accept a queue path.
    with tempfile.TemporaryDirectory(prefix="gaze-google-practice-") as temp:
        print("Generating the 20-second practice clip ...")
        test_clip(temp)
        host(Path(temp),origin,True,config)


def host(root,remote,synthetic,config=None):
    port=8765 if remote else 8766
    origin=remote or "http://127.0.0.1:8766"
    progress=Progress() if synthetic and config else None
    app, auth=service(root,origin,config,synthetic,progress=progress)
    if progress:
        asyncio.run(preflight(app,origin,Store(root).listing()))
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
                if progress:
                    print("First check tailscale serve status and tailscale funnel status.")
                    print("If port 8443 is in use, stop here. Leave existing services intact.")
                print("\nIn a separate Administrator PowerShell window start the dedicated Funnel:")
                print("  tailscale funnel --https=8443 http://127.0.0.1:8765")
                print("Stop that command with Ctrl+C BEFORE stopping this server.")
            if auth.invite:
                print("\nPrivate single-use link, valid for 15 minutes:")
            else:
                print("\nReviewer address (Google sign-in required):")
            print(url,flush=True)
            if progress:
                print("\nOpen the reviewer address in a private browser window.")
                print("Sign in, play the clip, reject a finding or add an event, then refresh.")
                print("Sign out and try an unapproved Google account in a fresh private window.")
                print("This window reports test results. Stop Funnel before closing it.",flush=True)
            if not remote:
                threading.Timer(.4,webbrowser.open,args=[url]).start()
    Runner(uvicorn.Config(app,host="127.0.0.1",port=port,access_log=False,proxy_headers=False,
            server_header=False,ws="none",limit_concurrency=48,timeout_keep_alive=5,log_level="warning")).run()


def main():
    data = Path(os.environ.get("LOCALAPPDATA") or Path.home()/".local"/"share")/"Gaze Review"
    parser=argparse.ArgumentParser(description="Gaze Review - private clinician service")
    modes=("practice","test","local","configure","remote","manage","setup","google-test","rehearse")
    parser.add_argument("mode",nargs="?",choices=modes)
    parser.add_argument("--data-dir",type=Path,default=data,help="Same root as app.py --data-dir.")
    args=parser.parse_args()
    root=args.data_dir/"clinician"
    mode=args.mode
    if not mode:
        print(f"""
  Gaze Review {RELEASE}  |  Clinician
  1  Practice here (generated example, no real data)
  2  Test Funnel (generated example, no real data)
  3  Preview the real queue on this PC
  4  Configure Google sign-in
  5  Start Google-protected remote review
  6  Inspect queue / withdraw videos
  7  Finish setup only
  8  Test the configured clinician with a generated video
  9  Rehearse Google sign-in with your account (temporary, generated video)
""")
        mode={str(i):m for i,m in enumerate(modes,1)}.get(input("Select 1-9: ").strip())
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
    elif mode=="rehearse":
        origin=hostname()
        config=google_settings(origin,temporary=True)
        if config:
            google_practice(origin,config)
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
            google_practice(origin,config)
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
