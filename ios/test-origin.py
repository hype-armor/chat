import importlib.util
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("origin.py")
spec = importlib.util.spec_from_file_location("device_origin", SCRIPT)
origin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(origin)


class OriginTests(unittest.TestCase):
    def test_canonical_origins(self):
        for value, expected in {
            "https://chat.invalid": "https://chat.invalid",
            "https://beta.example.com/": "https://beta.example.com",
            "https://beta.example.com:443/": "https://beta.example.com",
            "https://beta.example.com:8443/": "https://beta.example.com:8443",
            "https://xn--bcher-kva.example.com": "https://xn--bcher-kva.example.com",
        }.items():
            with self.subTest(value=value):
                self.assertEqual(origin.canonical_origin(value), expected)

    def test_reject_invalid_origins(self):
        values = [
            "http://beta.example.com", "HTTPS://beta.example.com", "https://BETA.example.com",
            "https://beta.example.com/path", "https://beta.example.com?", "https://beta.example.com#",
            "https://user@beta.example.com", "https://beta.example.com@else.example.com",
            "https://beta.example.com:", "https://beta.example.com:0443", "https://beta.example.com:65536",
            "https://beta.example.com:0", "https://beta.example.com.", "https://.beta.example.com",
            "https://localhost", "https://alias.localhost", "https://host.local", "https://host.internal",
            "https://192.168.1.2", "https://127.0.0.1", "https://127.1", "https://2130706433",
            "https://[::1]", "https://0x7f.0.0.0x1", "https://chat.invalid:8443", "https://other.invalid",
            "https://bücher.example.com", "https://%62eta.example.com", "https://beta.example.com%2f",
            "https://beta.example.com\\other.example.com", "https://beta.example.com\n",
            "https://-bad.example.com", "https://a..example.com",
        ]
        for value in values:
            with self.subTest(value=value), self.assertRaises(ValueError):
                origin.canonical_origin(value)

    def test_generated_placeholder_disables_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            for record, value, enabled in (("dummy", origin.DUMMY, False), ("device", "https://beta.example.com", True)):
                output = Path(directory, record + ".plist")
                subprocess.run([sys.executable, str(SCRIPT), value, str(output)], check=True)
                self.assertEqual(plistlib.loads(output.read_bytes()), {"Origin": value, "RuntimeEnabled": enabled})


if __name__ == "__main__":
    unittest.main()
