"""Windows launcher, also runnable with python -m clinician --help."""
import argparse
import sqlite3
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
from .auth import account_pin, roster
from .media import test_clip
from .records import FULL_ROLES, PRIMARY, RELEASE, Store, atomic, check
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


def show_access(config):
    for role,address in roster(config).items():
        access = "all reviews, including editing" if role in FULL_ROLES else "own review"
        print(f"  {role.title()} ({access}): {address}")


def google_settings(origin, *, temporary, team=False):
    if temporary:
        print("\nGoogle rehearsal | Generated video only. Your reviewer settings stay untouched.")
    elif team:
        print("\nSet up the review team locally. No invitations are sent.")
    else:
        print("\nSet up one clinician for real review.")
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
    print("Use the primary Gmail or Google Workspace address.")
    if team:
        print("Paste three addresses in order, separated by spaces. Use - to disable the supervisor.")
        while True:
            line = input("Clinician  Supervisor  Owner (blank cancels): ").strip().lower()
            if not line:
                return None
            addresses = line.split()
            if len(addresses)!=3:
                print("Enter three values, separated by spaces.")
                continue
            candidate = dict(config,email=addresses[0],owner=addresses[2])
            if addresses[1]!="-":
                candidate["supervisor"] = addresses[1]
            try:
                roster(candidate)
                return candidate
            except ProjectError as exc:
                print(exc)
    prompt="Your test Google email (this run only)" if temporary else "Approved clinician's Google email"
    while True:
        email=input(prompt+" (blank cancels): ").strip().lower()
        if not email:
            return None
        if re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+",email):
            return dict(config,email=email)
        print("Enter one full email address.")


def configure(base, origin, *, team=False):
    config=google_settings(origin,temporary=False,team=team)
    if not config:
        return
    base.mkdir(parents=True,exist_ok=True)
    previous = base/"google.json"
    old = roster(json.loads(previous.read_text(encoding="utf8"))) if previous.exists() else {}
    current = roster(config)
    for role,address in current.items():
        if role in old and account_pin(base/"reviewer.account",role).exists():
            check(old[role]==address,
                  f"{role.title()} already assigned. Use a separate data directory for another reviewer.")
    if team or len(old)>1:
        print("Only these accounts will have access on the next remote start:")
        show_access(config)
        if input("Save these permissions locally? [y/N] ").strip().lower()!="y":
            return
    atomic(previous,config)
    print("Configuration saved locally. Restart any running service to apply changes.")
    print("Use option 11 for owner-only practice." if team else "Use option 8 to test.")


def google_practice(origin, config, *, owner_only=False):
    # Rehearsals have their own database and identity pins. Never accept a queue path.
    with tempfile.TemporaryDirectory(prefix="gaze-google-practice-") as temp:
        print("Generating the 20-second practice clip ...")
        test_clip(temp)
        if owner_only:
            print("Owner-only practice. Other accounts cannot sign in. All reviews here are disposable.")
            host(Path(temp),origin,True,config,owner_only=True)
        else:
            host(Path(temp),origin,True,config)


def host(root,remote,synthetic,config=None,*,owner_only=False):
    port=8765 if remote else 8766
    origin=remote or "http://127.0.0.1:8766"
    progress=Progress() if synthetic and config else None
    app, auth=service(root,origin,config,synthetic,progress=progress,owner_only=owner_only)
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
            if not synthetic:
                print("Verified annotation backups:",root/"review-backups")
                print("Approved markers:", root/"validated-markers.json")
                print("Confirmed negatives:", root/"validated-negatives.json")
                print("Linked corrections:", root/"validated-corrections.json")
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
    modes=("practice","test","local","configure","remote","manage","setup","google-test","rehearse",
           "team","owner-test")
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
  4  Configure Google sign-in for one clinician only
  5  Start Google-protected remote review
  6  Inspect queue / withdraw videos
  7  Finish setup only
  8  Test all configured accounts with a generated video
  9  Rehearse Google sign-in with your account (temporary, generated video)
 10  Configure the review team (clinician, supervisor, owner)
 11  Test team controls as the owner alone (generated video)
""")
        mode={str(i):m for i,m in enumerate(modes,1)}.get(input("Select 1-11: ").strip())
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
    elif mode in ("configure","team"):
        configure(root,hostname(),team=mode=="team")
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
    elif mode in ("remote","google-test","owner-test"):
        origin=hostname()
        check((root/"google.json").is_file(),"Configure Google first (10 for a team, 4 for one clinician).")
        config=json.loads((root/"google.json").read_text(encoding="utf8"))
        check(isinstance(config,dict) and config.get("origin")==origin and config.get("email") and
              config.get("client_id") and config.get("client_secret"),"Configure Google again for this hostname.")
        accounts=roster(config)
        if mode=="owner-test":
            check("owner" in accounts,"Configure the team using option 10 first.")
            google_practice(origin,config,owner_only=True)
            return
        if mode=="google-test":
            google_practice(origin,config)
            return
        videos=Store(root).listing()
        check(videos,"Assign at least one video from Gaze Review first.")
        print("All active videos, including later additions, will be available to:")
        show_access(config)
        print(", ".join(v["alias"] for v in videos))
        if input("Start the private review service for these videos? [y/N] ").strip().lower()=="y":
            host(root,origin,False,config)
    else:
        host(root,None,False)


if __name__=="__main__":
    try:
        main()
    except (ProjectError,ValueError,OSError,sqlite3.Error) as exc:
        print("Review startup failed:",exc)
        raise SystemExit(1)
