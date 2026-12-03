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

from websockets.sync import server


class ProbeTests(unittest.TestCase):
    def test_origin_and_markers(self):
        origin = "https://localhost:9443"
        nonce = "01" * 16
        base = f"/__safari_preflight/{nonce}"
        probe = Path(__file__).with_name("preflight.py")
        with tempfile.TemporaryDirectory() as directory:
            socket = str(Path(directory) / "probe.sock")
            args = [str(probe), socket, origin, nonce, directory]
            mock_server = Mock()
            with patch.object(sys, "argv", args), patch.object(server, "unix_serve", return_value=contextlib.nullcontext(mock_server)) as serve:
                runpy.run_path(str(probe))
            mock_server.serve_forever.assert_called_once_with()
            self.assertEqual(serve.call_args.args[1:], (socket,))
            self.assertEqual(serve.call_args.kwargs["origins"], [origin])
            receive = serve.call_args.args[0]
            route = serve.call_args.kwargs["process_request"]

            def respond(status, content):
                return SimpleNamespace(status=status, content=content, headers={})

            connection = Mock(respond=respond)
            page = route(connection, SimpleNamespace(path=base + "/index.html?phase=trusted"))
            self.assertEqual(page.status, HTTPStatus.OK)
            self.assertEqual(page.headers["Cache-Control"], "no-store")
            self.assertEqual(route(connection, SimpleNamespace(path=base + "/http")).status, HTTPStatus.OK)
            finish = SimpleNamespace(path=base + "/passed")
            self.assertEqual(route(connection, finish).status, HTTPStatus.NOT_FOUND)
            self.assertIsNone(route(connection, SimpleNamespace(path=base + "/ws")))
            connection.recv.return_value = "bad-probe"
            receive(connection)
            self.assertEqual(route(connection, finish).status, HTTPStatus.NOT_FOUND)
            connection.recv.return_value = "safari-probe"
            receive(connection)
            connection.send.assert_called_once_with("safari-ack")
            self.assertEqual(route(connection, finish).status, HTTPStatus.OK)
            self.assertTrue((Path(directory) / "passed").is_file())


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
