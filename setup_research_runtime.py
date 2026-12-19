"""Install research dependencies and safely switch ONNX Runtime distributions."""
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
import subprocess
import sys
import tempfile


def pip(*args):
    subprocess.run([sys.executable, "-m", "pip", *args], check=True)


def install(requirements):
    pins = [s.strip() for s in requirements.read_text().splitlines()
            if s.startswith(("onnxruntime==", "onnxruntime-gpu=="))]
    pin, = pins
    target, expected = pin.split("==")
    other = "onnxruntime" if target == "onnxruntime-gpu" else "onnxruntime-gpu"
    args = ("--only-binary=:all:", "-r", str(requirements))
    try:
        version(other)
    except PackageNotFoundError:
        pip("install", *args)
    else:
        # These packages share files. Resolve requirements and stage the actual
        # replacement before touching either distribution, even on a mixed install.
        with tempfile.TemporaryDirectory() as directory:
            pip("install", "--dry-run", *args)
            pip("download", "--only-binary=:all:", "--no-deps", "-d", directory, pin)
            wheel, = Path(directory).glob("*.whl")
            pip("uninstall", "-y", other)
            pip("install", "--no-index", "--no-deps", "--force-reinstall", str(wheel))
            pip("install", *args)
    if version(target) != expected:
        raise RuntimeError(f"Expected {pin}")


if __name__ == "__main__":
    install(Path(sys.argv[1]))
