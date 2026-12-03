"""Export only fixed probe stages from the Simulator and the private server."""
from pathlib import Path
import re
import sys

SAFE = re.compile(
    r"capacitor\.peer[12]\.(?:(?:document|https|wss|proof)=passed|error=(?:"
    r"navigation-denied|response-denied|web-process-exit|navigation-unknown|document-timeout|"
    r"chat-document-timeout|probe-script|bad-origin|https-error|wss-error|proof-error|proof-timeout|"
    r"navigation-(?:NSURLErrorDomain|NSOSStatusErrorDomain|WKErrorDomain|NSPOSIXErrorDomain),-?[0-9]{1,10}))"
)
SERVER_STAGES = ("document", "script", "http", "wss", "passed")
CAPACITOR_STAGES = ("document", "https", "wss", "proof")


def collect(container, proof, evidence, nonces):
    complete = True
    for phase, indices in {"first": (0, 1), "relaunch": (2, 3)}.items():
        src = Path(container, "Library", "Application Support", f"transport-{phase}.txt") if container else None
        native = set()
        if src is not None and src.is_file() and src.stat().st_size <= 4096:
            native = {line for line in src.read_text(errors="replace").splitlines() if SAFE.fullmatch(line)}
        complete = complete and not any(".error=" in line for line in native)
        lines = sorted(native)
        for peer, index in enumerate(indices, 1):
            for stage in SERVER_STAGES:
                present = (proof / nonces[index] / stage).is_file()
                lines.append(f"server.peer{peer}.{stage}={'observed' if present else 'not-observed'}")
                complete = complete and present
            complete = complete and all(f"capacitor.peer{peer}.{stage}=passed" in native for stage in CAPACITOR_STAGES)
        (evidence / f"capacitor-{phase}.txt").write_text("\n".join(lines) + "\n")
    return complete


if __name__ == "__main__":
    container, proof, evidence, *nonces = sys.argv[1:]
    assert len(nonces) == 4 and len(set(nonces)) == 4 and all(re.fullmatch(r"[a-f0-9]{32}", x) for x in nonces)
    sys.exit(0 if collect(container, Path(proof), Path(evidence), nonces) else 1)
