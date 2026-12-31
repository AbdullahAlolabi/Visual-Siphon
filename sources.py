"""Ordered source adapters and bounded image validation."""
import hashlib
import io
import json
import time
import ipaddress
import re
import shutil
import socket
import subprocess
from pathlib import Path
from urllib.parse import quote_plus, urljoin, urlsplit

import requests
from PIL import Image, ImageOps

EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif"}
MAX_DOWNLOAD = 32 * 1024 * 1024
MAX_PIXELS = 40_000_000


def natural_key(path):
    return [int(part) if part.isdigit() else part.casefold()
            for part in re.split(r"(\d+)", str(path))]


def local_items(path):
    root = Path(path).expanduser().resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Select an existing image folder.")
    return [{"ref": str(p), "source": "local"} for p in sorted(
        (p for p in root.iterdir() if p.is_file() and p.suffix.lower() in EXTENSIONS),
        key=natural_key)]


def searx_page(query, page, endpoint, engine, source):
    # The operator's own SearXNG instance, not a third-party subscription.
    response = requests.get(endpoint.rstrip("/") + "/search", params={
        "q": query, "categories": "images", "engines": engine,
        "format": "json", "pageno": page, "safesearch": 1,
    }, timeout=(5, 25))
    response.raise_for_status()
    payload = response.json()
    if not payload.get("results") and payload.get("unresponsive_engines"):
        raise RuntimeError(engine + " unavailable through configured SearXNG: " +
                           str(payload["unresponsive_engines"])[:300])
    return [{"ref": row["img_src"], "source": source, "page": row.get("url", ""),
             "title": row.get("title", "")} for row in payload.get("results", [])
            if isinstance(row.get("img_src"), str) and row["img_src"].startswith("https://")]


def google_page(query, page, endpoint):
    return searx_page(query, page, endpoint, "google images", "google")


def bing_page(query, page, endpoint):
    return searx_page(query, page, endpoint, "bing images", "bing")


def gallery_page(query, page, size=30, provider="pinterest"):
    # Reuse the already installed Gallery-dl through its documented CLI.
    # Do NOT load default configs, cookies, browser sessions or credentials.
    tool = shutil.which("gallery-dl")
    if tool is None:
        raise RuntimeError("gallery-dl executable not available on PATH.")
    if provider == "instagram":
        if query.startswith("https://"):
            parsed = urlsplit(query)
            if parsed.hostname not in {"www.instagram.com", "instagram.com"}:
                raise ValueError("Instagram profile or post URL only.")
            url = query
        else:
            handle = query.strip().lstrip("@")
            if not re.fullmatch(r"[A-Za-z0-9._]{1,30}", handle):
                raise ValueError("Enter an Instagram username or public post URL.")
            url = "https://www.instagram.com/" + handle + "/"
    elif provider == "reddit":
        if query.startswith("https://"):
            parsed = urlsplit(query)
            if parsed.hostname not in {"www.reddit.com", "reddit.com"}:
                raise ValueError("Reddit links only.")
            url = query
        else:
            url = "https://www.reddit.com/search/?q=" + quote_plus(query)
    elif provider == "pinterest":
        if query.startswith("https://"):
            parsed = urlsplit(query)
            if parsed.hostname not in {"www.pinterest.com", "pinterest.com", "www.pinterest.de", "pinterest.de"}:
                raise ValueError("Pinterest links only.")
            url = query
        else:
            url = "https://www.pinterest.com/search/pins/?q=" + quote_plus(query)
    else:
        raise ValueError("Unknown gallery provider.")
    start, end = (page - 1) * size + 1, page * size
    result = subprocess.run([tool, "--config-ignore", "--no-colors", "-g",
                             "--range", f"{start}-{end}", url], capture_output=True,
                            timeout=60, check=False, encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(provider + " source returned an error: " + result.stderr[-350:])
    return [{"ref": line.strip(), "source": provider, "page": url}
            for line in result.stdout.splitlines()
            if line.strip().startswith("https://") and Path(urlsplit(line.strip()).path).suffix.lower() not in {".mp4", ".webm", ".mov", ".m3u8"}]


def instagram_bridge_call(command, *args):
    node = shutil.which("node")
    cli = Path(__file__).parent / "integrations" / "instagram" / "cli.cjs"
    if not node or not cli.is_file():
        raise RuntimeError("Optional Instagram companion is not installed.")
    result = subprocess.run([node, str(cli), command, *map(str, args)],
                            capture_output=True, timeout=15, check=False,
                            encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError("Instagram companion: " + result.stderr[-350:])
    return json.loads(result.stdout)


def instagram_cancel(run):
    job_id = run.get("instagram_job_id")
    if job_id:
        try:
            instagram_bridge_call("cancel", job_id)
        except Exception:
            pass


def instagram_page(run, check_interrupted):
    query, max_images = run["query"], run["max_images"]
    if query.startswith("https://"):
        url = query
    else:
        handle = query.strip().lstrip("@")
        if not re.fullmatch(r"[A-Za-z0-9._]{1,30}", handle):
            raise ValueError("Enter an Instagram profile username or URL.")
        url = "https://www.instagram.com/" + handle + "/"
    parsed = urlsplit(url)
    if parsed.hostname not in {"www.instagram.com", "instagram.com"}:
        raise ValueError("Instagram profile links only.")
    if not re.fullmatch(r"/[A-Za-z0-9._]{1,30}/?", parsed.path):
        raise ValueError("Instagram Profile supports profile URLs, not individual posts.")
    if not 0 <= max_images <= 200:
        raise ValueError("Use 1–200 images or zero for the entire accessible profile.")
    if not run.get("instagram_job_id"):
        ready = instagram_bridge_call("readiness")
        if not ready.get("browser_connected") or not ready.get("roundtrip_verified") or ready.get("upgrade_required"):
            raise RuntimeError("Connect or reload the Visual Siphon Instagram companion in Chrome first.")
        job = instagram_bridge_call("photos", url, max_images)
        run["instagram_job_id"] = job["job_id"]
        run["instagram_offset"] = 0

    # Read each verified file as soon as the companion reports it, not after
    # downloading a whole profile. Never load a directory of tensors at once.
    deadline = time.monotonic() + 180
    while True:
        try:
            check_interrupted()
        except Exception:
            instagram_cancel(run)
            raise
        job = instagram_bridge_call("status", run["instagram_job_id"])
        files = job.get("ordered_files", [])
        offset = run.get("instagram_offset", 0)
        if offset < len(files):
            record = files[offset]
            run["instagram_offset"] = offset + 1
            root = Path(job["directory"]).resolve(strict=True)
            file = (root / record["filename"]).resolve(strict=True)
            if file.is_relative_to(root / "Photos") and file.suffix.lower() in EXTENSIONS:
                return [{"ref": str(file), "source": "instagram-local"}]
            continue
        if job.get("status") in {"complete", "incomplete", "paused", "cancelled"}:
            if not job.get("verified_complete"):
                raise RuntimeError("Instagram acquisition incomplete: " + str(job.get("error", job.get("status")))[:250])
            return []
        if time.monotonic() >= deadline:
            instagram_cancel(run)
            raise RuntimeError("Instagram acquisition paused without new images; partial files preserved.")
        time.sleep(2)


def check_public_url(url):
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Only ordinary HTTPS image URLs are accepted.")
    if parsed.port not in (None, 443):
        raise ValueError("Unexpected image URL port.")
    addresses = socket.getaddrinfo(parsed.hostname, 443, type=socket.SOCK_STREAM)
    if not addresses or any(not ipaddress.ip_address(a[4][0]).is_global for a in addresses):
        raise ValueError("Private or reserved image endpoint rejected.")


def download_image(url):
    # Redirects are individually checked; no account cookies are used.
    with requests.Session() as session:
        for _ in range(5):
            check_public_url(url)
            with session.get(url, stream=True, allow_redirects=False, timeout=(5, 20),
                             headers={"Accept": "image/*"}) as response:
                if response.status_code in {301, 302, 303, 307, 308}:
                    url = urljoin(url, response.headers["Location"])
                    continue
                response.raise_for_status()
                if not response.headers.get("Content-Type", "").lower().startswith("image/"):
                    raise ValueError("Remote response is not an image.")
                if int(response.headers.get("Content-Length", "0") or "0") > MAX_DOWNLOAD:
                    raise ValueError("Remote image exceeds download limit.")
                body = bytearray()
                for chunk in response.iter_content(64 * 1024):
                    body.extend(chunk)
                    if len(body) > MAX_DOWNLOAD:
                        raise ValueError("Remote image exceeds download limit.")
                return bytes(body)
    raise ValueError("Too many redirects.")


def read_image(item, min_width, min_height, image_format, return_raw=False):
    if item["source"] in ("local", "instagram-local"):
        path = Path(item["ref"])
        if path.stat().st_size > MAX_DOWNLOAD:
            raise ValueError("Image exceeds configured file size limit.")
        with path.open("rb") as stream:
            raw = stream.read(MAX_DOWNLOAD + 1)
    else:
        raw = download_image(item["ref"])
    if len(raw) > MAX_DOWNLOAD:
        raise ValueError("Image exceeds configured file size limit.")
    digest = hashlib.sha256(raw).hexdigest()
    with Image.open(io.BytesIO(raw)) as opened:
        actual_format = (opened.format or "").upper()
        w, h = opened.size
        if w * h > MAX_PIXELS:
            raise ValueError("Image exceeds pixel safety limit.")
        if image_format != "All" and actual_format != image_format:
            raise ValueError(f"Image is {actual_format}, not {image_format}.")
        image = ImageOps.exif_transpose(opened).convert("RGB")
        image.load()
        w, h = image.size
        # Permit portrait or landscape at the requested size.
        if max(w, h) < max(min_width, min_height) or min(w, h) < min(min_width, min_height):
            raise ValueError(f"Image dimensions {w}x{h} below requested minimum.")
        return (image, digest, raw, actual_format) if return_raw else (image, digest)