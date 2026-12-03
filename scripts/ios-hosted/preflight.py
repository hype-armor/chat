"""Private loopback-only HTTP/WSS probe. Serve no application data."""
from http import HTTPStatus
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

from websockets.exceptions import ConnectionClosed
from websockets.sync.server import unix_serve

socket, origin, directory, *nonces = sys.argv[1:]
if origin != "https://localhost:9443" or len(set(nonces)) != len(nonces) or not nonces or not all(
    re.fullmatch(r"[a-f0-9]{32}", nonce) for nonce in nonces
):
    sys.exit("Invalid transport probe configuration")
root = Path(directory)
routes = {f"/__hosted_preflight/{nonce}": root / nonce for nonce in nonces}
script = """async () => {
  const stage = (value) => { document.documentElement.dataset.transport = value; };
  stage('document');
  if (location.origin !== 'https://localhost:9443' || !isSecureContext) {
    stage('bad-origin'); return;
  }
  const base = location.pathname.replace(/\\/index\\.html$/, '');
  try {
    const response = await fetch(base + '/http', {cache: 'no-store', redirect: 'error'});
    if (!response.ok || await response.text() !== 'http-ok') throw new Error();
  } catch { stage('https-error'); return; }
  stage('https');
  try {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket('wss://' + location.host + base + '/ws');
      const timer = setTimeout(() => { ws.close(); reject(); }, 6000);
      ws.onopen = () => ws.send('transport-probe');
      ws.onmessage = (event) => {
        clearTimeout(timer);
        ws.close();
        if (event.data === 'transport-ack') resolve(); else reject();
      };
      ws.onclose = ws.onerror = () => { clearTimeout(timer); reject(); };
    });
  } catch { stage('wss-error'); return; }
  stage('wss');
  try {
    const response = await fetch(base + '/passed', {cache: 'no-store', redirect: 'error'});
    if (!response.ok || await response.text() !== 'passed') throw new Error();
  } catch { stage('proof-error'); return; }
  stage('passed');
}"""


def split_route(path):
    base, separator, action = urlsplit(path).path.rpartition("/")
    return routes.get(base) if separator else None, action


def route(connection, request):
    proof, action = split_route(request.path)
    if proof is None:
        return connection.respond(HTTPStatus.NOT_FOUND, "not found")
    if action == "ws":
        return None  # Require an upgrade; enforce Origin in unix_serve.
    if action == "index.html":
        (proof / "document").touch()
        response = connection.respond(HTTPStatus.OK, '<!doctype html><title>Transport preflight</title><script src="probe.js" defer></script>')
        del response.headers["Content-Type"]  # websockets.Headers appends on assignment.
        response.headers["Content-Type"] = "text/html; charset=utf-8"
    elif action == "probe.js":
        (proof / "script").touch()
        response = connection.respond(HTTPStatus.OK, f"({script})().catch(() => {{}});")
        del response.headers["Content-Type"]
        response.headers["Content-Type"] = "text/javascript; charset=utf-8"
    elif action == "http":
        (proof / "http").touch()
        response = connection.respond(HTTPStatus.OK, "http-ok")
    elif action == "passed" and all((proof / name).is_file() for name in ("document", "script", "http", "wss")):
        (proof / "passed").touch()
        response = connection.respond(HTTPStatus.OK, "passed")
    else:
        response = connection.respond(HTTPStatus.NOT_FOUND, "not found")
    response.headers["Cache-Control"] = "no-store"
    return response


def echo(connection):
    proof, action = split_route(connection.request.path)
    if proof is None or action != "ws":
        return
    try:
        if connection.recv(timeout=5) == "transport-probe":
            (proof / "wss").touch()
            connection.send("transport-ack")
    except (ConnectionClosed, TimeoutError):
        pass


with unix_serve(echo, socket, process_request=route, origins=[origin],
                compression=None, max_size=64, open_timeout=5) as server:
    (root / "ready").touch()
    server.serve_forever()
