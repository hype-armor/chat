"""Loopback-only Safari transport probe. Serve no app data or credentials."""
from http import HTTPStatus
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

from websockets.exceptions import ConnectionClosed
from websockets.sync.server import unix_serve

socket, origin, nonce, directory = sys.argv[1:]
if not re.fullmatch(r"https://localhost:[0-9]+", origin) or not re.fullmatch(r"[a-f0-9]{32}", nonce):
    sys.exit("Invalid Safari probe configuration")
root = Path(directory)
base = f"/__safari_preflight/{nonce}"
script = f"""async () => {{
  if (location.origin !== {origin!r} || !isSecureContext) return;
  const base = {base!r};
  if (!(await fetch(base + '/http', {{cache: 'no-store'}})).ok) return;
  const ws = new WebSocket('wss://' + location.host + base + '/ws');
  ws.onopen = () => ws.send('safari-probe');
  ws.onmessage = async (event) => {{
    if (event.data !== 'safari-ack') return;
    ws.close();
    await fetch(base + '/passed', {{cache: 'no-store'}});
  }};
}}"""


def route(connection, request):
    path = urlsplit(request.path).path
    if path == base + "/ws":
        return None  # WebSocket server validates the originating page.
    if path == base + "/index.html":
        (root / "document").touch()
        response = connection.respond(HTTPStatus.OK, f'<!doctype html><title>Safari TLS preflight</title><script src="{base}/probe.js"></script>')
        response.headers["Content-Type"] = "text/html; charset=utf-8"
    elif path == base + "/probe.js":
        response = connection.respond(HTTPStatus.OK, f"({script})().catch(() => {{}});")
        response.headers["Content-Type"] = "text/javascript; charset=utf-8"
    elif path == base + "/http":
        (root / "http").touch()
        response = connection.respond(HTTPStatus.OK, "http-ok")
    elif path == base + "/passed" and all((root / name).is_file() for name in ("document", "http", "wss")):
        (root / "passed").touch()
        response = connection.respond(HTTPStatus.OK, "passed")
    else:
        response = connection.respond(HTTPStatus.NOT_FOUND, "not found")
    response.headers["Cache-Control"] = "no-store"
    return response


def echo(connection):
    try:
        if connection.recv(timeout=5) == "safari-probe":
            (root / "wss").touch()
            connection.send("safari-ack")
    except (ConnectionClosed, TimeoutError):
        pass


# The owner must place the socket in its mode-0700 scratch directory. Only the
# loopback HTTPS proxy can route the private URL from outside that directory.
with unix_serve(echo, socket, process_request=route, origins=[origin],
                compression=None, max_size=64, open_timeout=5) as server:
    (root / "ready").touch()
    server.serve_forever()
