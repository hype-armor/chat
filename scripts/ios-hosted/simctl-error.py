"""Print only an allowlisted system error domain and a signed numeric code."""
import re
import sys

DOMAINS = {
    "BSServiceConnectionErrorDomain",
    "FBSOpenApplicationErrorDomain",
    "FBSOpenApplicationServiceErrorDomain",
    "LSApplicationNotFoundErrorDomain",
    "LSApplicationWorkspaceErrorDomain",
    "NSCocoaErrorDomain",
    "NSMachErrorDomain",
    "NSOSStatusErrorDomain",
    "NSPOSIXErrorDomain",
    "NSURLErrorDomain",
    "RBSRequestErrorDomain",
    "RBSServiceErrorDomain",
    "com.apple.CoreSimulator.SimError",
}
PREFIX = "An error was encountered processing the command"
HEADER = re.compile(re.escape(PREFIX) + r" \(domain=([.A-Za-z0-9]+), code=(-?[0-9]{1,10})\):?\s*")


def sanitize(raw):
    candidates = [line.strip() for line in raw.splitlines() if line.lstrip().startswith(PREFIX)]
    if len(candidates) != 1 or not (match := HEADER.fullmatch(candidates[0])):
        return "safari.simctl.error=unknown"
    domain, code = match.group(1), int(match.group(2))
    if domain not in DOMAINS or not -(2**31) <= code < 2**31:
        return "safari.simctl.error=unknown"
    return f"safari.simctl.error={domain},{code}"


if __name__ == "__main__":
    print(sanitize(sys.stdin.read(16384)))
