"""Validate a build-time origin without resolving it or touching a server."""
import argparse
from pathlib import Path
import plistlib
import re

DUMMY = "https://chat.invalid"
NONPUBLIC_SUFFIXES = {"localhost", "local", "localdomain", "test", "example", "invalid", "internal", "onion", "lan", "arpa"}
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
HOST_AND_PORT = re.compile(r"https://([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?/?")


def canonical_origin(value):
    match = HOST_AND_PORT.fullmatch(value)
    if match is None:
        raise ValueError("Expected a lowercase HTTPS origin with no credentials, path, query, or fragment")
    host, port_text = match.groups()
    port = int(port_text) if port_text else 443
    origin = f"https://{host}" + (f":{port}" if port != 443 else "")
    labels = host.split(".")
    if len(labels) < 2 or len(host) > 253 or not all(LABEL.fullmatch(x) for x in labels) or not labels[-1][0].isalpha():
        raise ValueError("Expected a fully qualified DNS hostname, not an IP address")
    if port > 65535 or (labels[-1] in NONPUBLIC_SUFFIXES and origin != DUMMY):
        raise ValueError("Unsupported port or local/reserved DNS suffix")
    return origin


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        origin = canonical_origin(args.origin)
    except ValueError as error:
        parser.error(str(error))
    with args.output.open("xb") as file:
        plistlib.dump({"Origin": origin, "RuntimeEnabled": origin != DUMMY}, file)


if __name__ == "__main__":
    main()
