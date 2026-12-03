"""Verify the exact fixture through Caddy, with independent runner markers."""
from http.client import HTTPSConnection
import re
import ssl
import sys

from websockets.sync.client import connect

ca, nonce = sys.argv[1:]
if not re.fullmatch(r"[a-f0-9]{32}", nonce):
    sys.exit("Invalid runner probe configuration")
base = f"/__hosted_preflight/{nonce}"
origin = "https://localhost:9443"
context = ssl.create_default_context(cafile=ca)


def get(path, content_type, content):
    conn = HTTPSConnection("localhost", 9443, context=context, timeout=5)
    try:
        conn.request("GET", base + path, headers={"Cache-Control": "no-store"})
        response = conn.getresponse()
        assert response.status == 200
        assert response.getheader("Content-Type", "").startswith(content_type)
        assert content in response.read(16384)
        return response.getheader("Content-Security-Policy", "")
    finally:
        conn.close()


csp = get("/index.html", "text/html", b'src="probe.js"')
assert "script-src 'self'" in csp and "wss://localhost:9443" in csp
get("/probe.js", "text/javascript", b"transport-probe")
print("runner.document_and_script=passed", flush=True)
get("/http", "text/plain", b"http-ok")
print("runner.https_fetch=passed", flush=True)
with connect("wss://localhost:9443" + base + "/ws", ssl=context, origin=origin,
             proxy=None, open_timeout=5, close_timeout=1, max_size=64) as socket:
    socket.send("transport-probe")
    assert socket.recv(timeout=5) == "transport-ack"
get("/passed", "text/plain", b"passed")
print("runner.wss_echo=passed", flush=True)
