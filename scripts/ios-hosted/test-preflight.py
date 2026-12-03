"""Test the probe route and marker contract without starting services."""
import contextlib
from http import HTTPStatus
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from websockets.server import ServerProtocol
from websockets.sync import server


class ProbeTests(unittest.TestCase):
    def test_origin_and_markers(self):
        origin = "https://localhost:9443"
        nonce, other = "01" * 16, "02" * 16
        base = f"/__hosted_preflight/{nonce}"
        probe = Path(__file__).with_name("preflight.py")
        with tempfile.TemporaryDirectory() as directory:
            socket = str(Path(directory) / "probe.sock")
            args = [str(probe), socket, origin, directory, nonce, other]
            for value in (nonce, other):
                (Path(directory) / value).mkdir()
            mock_server = Mock()
            with patch.object(sys, "argv", args), patch.object(server, "unix_serve", return_value=contextlib.nullcontext(mock_server)) as serve:
                runpy.run_path(str(probe))
            mock_server.serve_forever.assert_called_once_with()
            self.assertEqual(serve.call_args.args[1:], (socket,))
            self.assertEqual(serve.call_args.kwargs["origins"], [origin])
            receive = serve.call_args.args[0]
            route = serve.call_args.kwargs["process_request"]

            connection = Mock(respond=ServerProtocol().reject)
            page = route(connection, SimpleNamespace(path=base + "/index.html?phase=trusted"))
            self.assertEqual(page.status_code, HTTPStatus.OK)
            self.assertEqual(page.headers["Cache-Control"], "no-store")
            self.assertEqual(page.headers.get_all("Content-Type"), ["text/html; charset=utf-8"])
            self.assertEqual(route(connection, SimpleNamespace(path=base + "/http")).status_code, HTTPStatus.OK)
            finish = SimpleNamespace(path=base + "/passed")
            self.assertEqual(route(connection, finish).status_code, HTTPStatus.NOT_FOUND)
            self.assertIsNone(route(connection, SimpleNamespace(path=base + "/ws")))
            connection.request.path = base + "/ws"
            connection.recv.return_value = "bad-probe"
            receive(connection)
            self.assertEqual(route(connection, finish).status_code, HTTPStatus.NOT_FOUND)
            connection.recv.return_value = "transport-probe"
            receive(connection)
            connection.send.assert_called_once_with("transport-ack")
            self.assertEqual(route(connection, finish).status_code, HTTPStatus.NOT_FOUND)
            js = route(connection, SimpleNamespace(path=base + "/probe.js"))
            self.assertEqual(js.headers.get_all("Content-Type"), ["text/javascript; charset=utf-8"])
            self.assertEqual(route(connection, finish).status_code, HTTPStatus.OK)
            self.assertTrue((Path(directory) / nonce / "passed").is_file())
            self.assertEqual(route(connection, SimpleNamespace(path=f"/__hosted_preflight/{other}/passed")).status_code, HTTPStatus.NOT_FOUND)
            self.assertEqual(list((Path(directory) / other).iterdir()), [])


class EvidenceTests(unittest.TestCase):
    def test_absent_or_secret_evidence_cannot_pass(self):
        collect = runpy.run_path(str(Path(__file__).with_name("collect-evidence.py")))["collect"]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            support = root / "Library" / "Application Support"
            support.mkdir(parents=True)
            (support / "transport-first.txt").write_text(
                "capacitor.peer1.document=passed\ncapacitor.peer1.error=navigation-NSURLErrorDomain,-1202\n"
                "capacitor.peer1.error=https://localhost:9443/private-nonce\n"
            )
            self.assertFalse(collect(directory, root, root, [str(i) for i in range(4)]))
            first = (root / "capacitor-first.txt").read_text()
            self.assertIn("capacitor.peer1.error=navigation-NSURLErrorDomain,-1202\n", first)
            self.assertIn("server.peer1.wss=not-observed\n", first)
            self.assertNotIn("private-nonce", first)


class SimctlErrorTests(unittest.TestCase):
    def test_whitelisted_error_only(self):
        sanitize = runpy.run_path(str(Path(__file__).with_name("simctl-error.py")))["sanitize"]
        prefix = "An error was encountered processing the command"
        raw = f"{prefix} (domain=NSOSStatusErrorDomain, code=-10814):"
        detail = "https://localhost:9443/private-nonce"
        for header in (raw, raw.rstrip(":")):
            self.assertEqual(sanitize(f"{header}\r\n{detail}"), "safari.simctl.error=NSOSStatusErrorDomain,-10814")
        for invalid in (
            detail,
            f"{raw} {detail}",
            f"{raw}\n{raw}",
            f"{prefix} (domain=PrivateNonce, code=1):",
            f"{prefix} (domain=NSOSStatusErrorDomain, code=2147483648):",
            f"{prefix} (domain=NSOSStatusErrorDomain, code=-1x):",
        ):
            with self.subTest(invalid=invalid):
                self.assertEqual(sanitize(invalid), "safari.simctl.error=unknown")


if __name__ == "__main__":
    unittest.main()
