"""Fetch upstream assets during setup only. Never bundle weights, video or labels."""

from __future__ import annotations

import argparse
import hashlib
import tempfile
import urllib.request
from http.cookiejar import CookieJar
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent / "models" / "research"
DINO = "7764ea0f912e53c92e82eb78a2a1631e92725fc8"
GAZE = "2d78f9f3bd2a5db360354954ec1a4c526ee8ab55"
SOURCE = f"https://raw.githubusercontent.com/fkryan/gazelle/{GAZE}/gazelle"
# Public model link from the authors' PyAFAR v4 download_models entry point.
PYAFAR_URL = (
    "https://pitt-my.sharepoint.com/:u:/g/personal/sah273_pitt_edu/"
    "EQst3JgthotLrFlbQgy9HT0B07wcaQxLm_Jxrv78JC-vRg?download=1"
)
INFANT = {
    "models/Infant/au_6.txt": "8a651fcba6db61457f3b232f0c8e1a7229c6f3f2db3eb00a04e3d91b3121bb91",
    "models/Infant/au_12.txt": "30f57be12d26bde5ea67ea9a4680aeeb436ff66ec6638c582cd724654b19a744",
    "models/shape_predictor_5_face_landmarks.dat": "c4b1e9804792707d3a405c2c16a80a20269e6675021f64a41d30fffafbc41888",
}
LIBRE = (
    "https://media.githubusercontent.com/media/ihp-lab/OpenSense/"
    "5a2ce87cb8e8754361e19d1bedfbd363f9eabec9/Utilities/LibreFace/"
)
FILES = {
    "mobileone_s0_gaze.onnx": (
        "https://github.com/yakhyo/gaze-estimation/releases/download/weights/mobileone_s0_gaze.onnx",
        "8b4fdc4e3da44733c9a82e7776b411e4a39f94e8e285aee0fc85a548a55f7d9f",
    ),
    "LibreFace_AU_Encoder.onnx": (
        LIBRE + "LibreFace_AU_Encoder.onnx",
        "2eaf01eb6dffe3b6f50f8e84eb1ecf315e332c972fd77e12187a7bb956575d8c",
    ),
    "LibreFace_AU_Presence.onnx": (
        LIBRE + "LibreFace_AU_Presence.onnx",
        "a789de833cfb69a54e7706dd30a0935faa04e6a7273449ff5e564aeb61e99087",
    ),
    "face_detection_yunet_2023mar.onnx": (
        (
            "https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/"
            "models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
        ),
        "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    ),
    "gazelle/model.py": (
        SOURCE + "/model.py",
        "dbb7fde1f0c43000ce07462ca5b87d39c1aff92f4578e3744036014f24e55cf9",
    ),
    "gazelle/backbone.py": (
        SOURCE + "/backbone.py",
        "6a675f81c2bc0bc9783aad3d9e223b3e414ee97dca51c68bc82f64754ee66d58",
    ),
    "gazelle/utils.py": (
        SOURCE + "/utils.py",
        "679a0c4817f6860dbc12988c8763d9040cb76126cda1745edf968e1993249de2",
    ),
    "dinov2_vitb14_pretrain.pth": (
        "https://dl.fbaipublicfiles.com/dinov2/dinov2_vitb14/dinov2_vitb14_pretrain.pth",
        "0b8b82f85de91b424aded121c7e1dcc2b7bc6d0adeea651bf73a13307fad8c73",
    ),
    "gazelle_dinov2_vitb14_inout.pt": (
        "https://github.com/fkryan/gazelle/releases/download/v1.0.0/gazelle_dinov2_vitb14_inout.pt",
        "451f76e5a1fa14429283d8612785d9aa94362f4754cb8a27d650482e3a2ac00e",
    ),
    "dinov2.zip": (
        f"https://codeload.github.com/facebookresearch/dinov2/zip/{DINO}",
        "04276715cddb29d45d05bff3a6fc132224dc27749b279ac98ad2ce4620e20d48",
    ),
}


def verified(path, digest):
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == digest


def download(url, path, limit):
    # The public ZIP service sets a session cookie during its redirect.
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
    with opener.open(url, timeout=120) as response, path.open("wb") as out:
        if not response.geturl().startswith("https://"):
            raise ValueError("Expected HTTPS on the download redirect.")
        while block := response.read(1024 * 1024):
            if out.tell() + len(block) > limit:
                raise ValueError("Unexpected asset size.")
            out.write(block)
            if out.tell() % (128 * 1024 * 1024) == 0:
                print(f"  {out.tell() // 1048576} MiB", flush=True)


def install_infant(archive, directory):
    with ZipFile(archive) as z:
        for name, digest in INFANT.items():
            if z.getinfo(name).file_size > 10_000_000:
                raise ValueError(f"Unexpected file size for {name}")
            data = z.read(name)
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError(f"Wrong PyAFAR model for {name}")
            (directory / Path(name).name).write_bytes(data)


def install(archive=None):
    ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        stage = Path(tmp)
        for name, (url, digest) in FILES.items():
            path = ROOT / name
            if verified(path, digest):
                continue
            print(f"Installing {name}…", flush=True)
            path.parent.mkdir(parents=True, exist_ok=True)
            part = stage / path.name
            download(url, part, 360_000_000)
            if not verified(part, digest):
                raise ValueError(f"Checksum mismatch for {name}.")
            part.replace(path)
        with ZipFile(ROOT / "dinov2.zip") as z:
            prefix = f"dinov2-{DINO}/"
            for name in z.namelist():
                if name.startswith(prefix + "dinov2/") and name.endswith(".py"):
                    path = ROOT / name.removeprefix(prefix)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(z.read(name))
        if not all(verified(ROOT / Path(n).name, digest) for n, digest in INFANT.items()):
            if archive is None:
                print(
                    "Fetching PyAFAR's 2.83 GB archive. Only three verified files will be kept.",
                    flush=True,
                )
                archive = stage / "models.zip"
                download(PYAFAR_URL, archive, 3_100_000_000)
            install_infant(archive, stage)
            for name in INFANT:
                file = Path(name).name
                (stage / file).replace(ROOT / file)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pyafar-zip", type=Path, help="Existing official PyAFAR v4 models.zip")
    args = parser.parse_args()
    install(args.pyafar_zip)
    from scene_models import FaceSearch, IndependentModels, InfantActions, SceneGaze

    FaceSearch()
    IndependentModels()
    InfantActions()
    model = SceneGaze()
    print(f"PyAFAR infant and Gaze-LLE ready. Gaze device = {model.device}.")
