#!/usr/bin/env python3
"""
Unified TTS backend container — build, run, and manage.
"""

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent
CONTAINER_NAME = "tts-backend"
IMAGE_NAME = "localhost/tts-backend:latest"
CONTAINERFILE = PROJECT_DIR / "unified" / "Containerfile"
UI_PORT = 18110  # external port for UI (distinct from main pod's 18100)
BACKEND_PORTS = {"piper": 8095, "supertonic": 8096, "zonos3": 8097, "kitten": 8098}  # internal ports
CONTAINER_CACHE_DIR = "/root/.cache"  # internal mount for persistent backend data


def get_runtime():
    """Resolve the container runtime: TTS_RUNTIME env -> podman -> docker."""
    runtime = os.environ.get("TTS_RUNTIME")
    if runtime in ["podman", "docker"]:
        return runtime

    for cmd in ["podman", "docker"]:
        try:
            subprocess.run([cmd, "--version"], capture_output=True, check=True)
            return cmd
        except (subprocess.CalledProcessError, FileNotFoundError):
            continue

    print("ERROR: No container runtime (podman or docker) found.", file=sys.stderr)
    sys.exit(1)


RUNTIME_BIN = get_runtime()


def podman(*args, check=True, capture=False):
    cmd = [RUNTIME_BIN, *args]
    if capture:
        r = subprocess.run(cmd, capture_output=True, text=True)
        if check and r.returncode != 0:
            print(f"ERROR: {' '.join(cmd)}\n{r.stderr.strip()}", file=sys.stderr)
            sys.exit(1)
        return r.stdout.strip()
    else:
        subprocess.run(cmd)
        if check:
            sys.exit(0)


def load_env_file(path: Path) -> dict[str, str]:
    """Parse a KEY=VALUE env file (like docker/podman --env-file semantics).

    Skips blank lines and `#` comments, trims whitespace. Missing files
    yield an empty dict.
    """
    values: dict[str, str] = {}
    if not path.exists():
        return values
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            key = key.strip()
            val = val.strip().strip("'\"")
            if key:
                values[key] = val
    return values


def merged_env() -> dict[str, str]:
    """Merge env files: .env.example defaults, overridden by .env."""
    env = load_env_file(PROJECT_DIR / ".env.example")
    env.update(load_env_file(PROJECT_DIR / ".env"))
    return env


def resolve_models_root():
    """Resolve the root directory for all model weights.
    Fallback: .env -> .env.example -> ~/.cache/tts-models
    """
    # 1. Real environment wins
    val = os.environ.get("TTS_MODELS_ROOT")

    # 2. Merged env files (.env takes priority over .env.example)
    if not val:
        val = merged_env().get("TTS_MODELS_ROOT")

    # 3. Hardcoded default
    if not val:
        val = str(Path.home() / ".cache" / "tts-models")

    return Path(val).expanduser().resolve()


MODELS_ROOT = resolve_models_root()


def build():
    """Build the container image locally (does not start it)."""
    print(f"Building {IMAGE_NAME} ...")
    cmd = [
        RUNTIME_BIN,
        "build",
        "-f",
        str(CONTAINERFILE),
        "-t",
        IMAGE_NAME,
        str(PROJECT_DIR),
    ]
    r = subprocess.run(cmd)
    if r.returncode != 0:
        print(f"ERROR: {cmd}\n(exit code {r.returncode})", file=sys.stderr)
        sys.exit(1)
    print(f"Built {IMAGE_NAME}")


def image_exists():
    """Return True if IMAGE_NAME is already present locally."""
    r = subprocess.run(
        [RUNTIME_BIN, "image", "inspect", IMAGE_NAME], capture_output=True
    )
    return r.returncode == 0


def volumes():
    """Single bind mount for all persistent backend data.
    Host $TTS_MODELS_ROOT (see resolve_models_root) is mounted at
    CONTAINER_CACHE_DIR; both backends keep their weights under it."""
    MODELS_ROOT.mkdir(parents=True, exist_ok=True)
    return ["-v", f"{MODELS_ROOT}:{CONTAINER_CACHE_DIR}:z"]


def ui_scheme(timeout_s: float = 90.0) -> str | None:
    """Return the scheme ("https"/"http") the UI really answers on, else None.

    TLS is on only if the entrypoint managed to generate a cert, which the host
    cannot know in advance — and the two schemes are not interchangeable: a
    plain-HTTP request against a TLS-only socket gets reset, not answered. So
    probe instead of guessing. Always via 127.0.0.1, never `localhost`, so a
    host-side IPv6 problem cannot decide the result.
    """
    import ssl
    import urllib.request

    ctx = ssl._create_unverified_context()
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        for scheme in ("https", "http"):
            try:
                if scheme == "https":
                    r = urllib.request.urlopen(
                        f"https://127.0.0.1:{UI_PORT}/config", timeout=3, context=ctx
                    )
                else:
                    r = urllib.request.urlopen(f"http://127.0.0.1:{UI_PORT}/config", timeout=3)
                with r:
                    if r.status == 200:
                        return scheme
            except Exception:
                continue
        time.sleep(2)
    return None


def start():
    # Build first if the image isn't there yet.
    if not image_exists():
        print(f"Image {IMAGE_NAME} not found — building it first ...")
        build()

    # Stop existing if any
    stop()

    cmd = [
        RUNTIME_BIN,
        "run",
        "-d",
        "--name",
        CONTAINER_NAME,
        "-p",
        f"{UI_PORT}:8099",  # UI listens on 8099 inside container
    ]

    # Inject merged env files (.env.example defaults, overridden by .env)
    # so backends can read operator knobs like SUPERTONIC_STEPS at runtime.
    env = merged_env()
    if env:
        print("Injected environment:")
        for key in sorted(env):
            print(f"  -e {key}={env[key]}")
        for key, val in sorted(env.items()):
            cmd += ["-e", f"{key}={val}"]

    vols = volumes()
    print("Mounted volumes")
    for vol in vols:
        print(vol)
    cmd += vols
    cmd += [IMAGE_NAME]

    print(f"Starting {CONTAINER_NAME} (UI on port {UI_PORT}) ...")
    subprocess.run(cmd)

    # Wait for the UI to answer, then report the URL under the scheme it
    # actually serves — 127.0.0.1 first, because `localhost` and 127.0.0.1 are
    # only equivalent when the container is genuinely dual-stack.
    scheme = ui_scheme()
    if scheme is None:
        print(f"\n⚠️  UI not answering on 127.0.0.1:{UI_PORT} yet — check `python3 start.py logs`")
        scheme = "https" if (MODELS_ROOT / "certs" / "tts-ui.crt").is_file() else "http"
    else:
        print(f"\n✅ UI ({scheme.upper()}): {scheme}://127.0.0.1:{UI_PORT}")
        print(f"ℹ️  via localhost: {scheme}://localhost:{UI_PORT}")
        if scheme == "https":
            print("   First visit on a phone: accept the self-signed-certificate warning once.")
    print(f"🚀 First run? Models are downloading in the background.")
    print(f"👉 Run `python3 start.py logs` to watch the progress.")

    curl_tls = "-k " if scheme == "https" else ""
    base = f"{scheme}://127.0.0.1:{UI_PORT}"
    print(f"\nQuick tests:")
    for label, payload in [
        ("Piper", '{"input":"Hi","backend":"piper","voice":"en_US-lessac-medium"}'),
        ("Supertonic", '{"input":"Hi","backend":"supertonic","voice":"M3"}'),
        ("ZONOS3", '{"input":"Hi","backend":"zonos3","voice":"Savannah"}'),
        ("Kitten", '{"input":"Hi","backend":"kitten","voice":"Eleanor (en)"}'),
    ]:
        print(
            f"  {label:10} curl {curl_tls}-X POST {base}/api/audio/speech "
            f"-H 'Content-Type: application/json' -d '{payload}'"
        )


def stop():
    try:
        subprocess.run(
            [RUNTIME_BIN, "rm", "-f", CONTAINER_NAME], capture_output=True, check=True
        )
        print(f"Stopped {CONTAINER_NAME}")
    except subprocess.CalledProcessError:
        pass  # not running


def status():
    out = podman(
        "ps",
        "-a",
        "--filter",
        f"name=^{CONTAINER_NAME}$",
        "--format",
        "{{.Names}}\t{{.Status}}",
        capture=True,
        check=False,
    )
    if out:
        print(out)
    else:
        print(f"{CONTAINER_NAME}: not running")


def logs(follow=False):
    cmd = [RUNTIME_BIN, "logs"]
    if follow:
        cmd.append("-f")
    cmd.append(CONTAINER_NAME)
    subprocess.run(cmd)


def restart():
    stop()
    start()


def test():
    """Full smoke test: build + start + verify + stop."""
    build()
    start()

    # Wait for the UI and take the scheme from the probe, not from the cert
    # file's presence: TLS can be configured yet fail to come up.
    scheme = ui_scheme()
    if scheme is None:
        print(f"ERROR: UI not reachable on 127.0.0.1:{UI_PORT}", file=sys.stderr)
        return
    print(f"UI is serving {scheme.upper()} on 127.0.0.1:{UI_PORT}")

    import ssl
    import urllib.request

    # Self-signed → unverified context for the probes.
    if scheme == "https":
        opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=ssl._create_unverified_context())
        )
        urllib.request.install_opener(opener)

    # Check /config — verify all backends, models, and voices
    url = f"{scheme}://127.0.0.1:{UI_PORT}/config"
    try:
        with urllib.request.urlopen(url, timeout=5) as r:
            cfg = json.loads(r.read())
            backends = cfg.get("backends", [])
            models = cfg.get("models", {})
            voices = cfg.get("voices", {})
            print(f"Backends: {len(backends)}")
            for b in backends:
                label = b["label"]
                print(
                    f"  {label}: models={models.get(label, [])} voices={voices.get(label, [])}"
                )
    except Exception as e:
        print(f"WARNING: /config not reachable: {e}", file=sys.stderr)

    # Test TTS (piper)
    print("Testing TTS (piper) ...")
    data = json.dumps(
        {"input": "Hello world", "backend": "piper", "voice": "en_US-lessac-medium"}
    ).encode()
    req = urllib.request.Request(
        f"{scheme}://127.0.0.1:{UI_PORT}/api/audio/speech",
        data=data,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            audio = r.read()
            print(f"  piper: OK ({len(audio)} bytes)")
    except Exception as e:
        print(f"  piper: FAILED ({e})", file=sys.stderr)

    # Test TTS (supertonic)
    print("Testing TTS (supertonic) ...")
    data = json.dumps(
        {"input": "Hello world", "backend": "supertonic", "voice": "M3"}
    ).encode()
    req = urllib.request.Request(
        f"{scheme}://127.0.0.1:{UI_PORT}/api/audio/speech",
        data=data,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            audio = r.read()
            print(f"  supertonic: OK ({len(audio)} bytes)")
    except Exception as e:
        print(f"  supertonic: FAILED ({e})", file=sys.stderr)

    # HF-backed engines download weights on first use → generous timeout.
    for label, voice in (("zonos3", "Savannah"), ("kitten", "Eleanor (en)")):
        print(f"Testing TTS ({label}) ...")
        data = json.dumps(
            {
                "input": "Hello world",
                "backend": label,
                "voice": voice,
                "instruct": "speed=1.05",
            }
        ).encode()
        req = urllib.request.Request(
            f"{scheme}://127.0.0.1:{UI_PORT}/api/audio/speech",
            data=data,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=240) as r:
                audio = r.read()
                print(f"  {label}: OK ({len(audio)} bytes)")
        except Exception as e:
            print(f"  {label}: FAILED ({e})", file=sys.stderr)

    stop()
    print("Done.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        nargs="?",
        default="start",
        choices=["build", "start", "stop", "restart", "status", "logs", "test"],
        help="Action to perform (default: start)",
    )
    args = parser.parse_args()

    if args.command == "build":
        build()
    elif args.command == "start":
        start()
    elif args.command == "stop":
        stop()
    elif args.command == "restart":
        restart()
    elif args.command == "status":
        status()
    elif args.command == "logs":
        logs(follow=True)
    elif args.command == "test":
        test()


if __name__ == "__main__":
    main()
