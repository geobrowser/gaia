#!/usr/bin/env python3
"""Export SpaceRegistry topic set/unset Action logs for kg-indexer's
backfill_space_topics (GEO-3803). Read-only: eth_blockNumber + eth_getLogs.

Writes JSONL, one container per page:
  {"from_block": A, "to_block": B, "exported_at": T, "logs": [...]}
The pages cover 0..=head with no gap, which `backfill_space_topics --apply`
checks before writing anything. The file appears only when the whole range was
fetched (written to OUT.partial, renamed at the end), so a crashed run can never
leave a short export that passes the coverage check.

Usage: export-topic-logs.py RPC_URL OUT.jsonl [STEP]
"""
import json
import os
import sys
import time
import urllib.request

REGISTRY = "0xcf13491802747e759e1bb8e364bc43045398d1dd"
# keccak256("GOVERNANCE.<name>"); pinned in backfill_space_topics' tests.
HASHES = [
    "0x42aba2d829b8dcd8ddf39cc7ffdaf92b4d13cd780fbcad6c415af4780f66c743",  # TOPIC_SET
    "0xfe9e5954d895f40195e75988b92b48ad9f2d5c87f43633384b4a8f85a53a3cf1",  # TOPIC_UNSET
    "0xd020fbe5a0270daba9a9031c59402c03d5093ebfa8c4caa2203c2c72f95ce30c",  # TOPIC_DECLARED (V1)
    "0x6311f3c439cf906060b1d174cabab01645a7c8c628bee916f91d714030e3f195",  # TOPIC_REMOVED (V1)
    "0x51cca46f1952e970ae1229cb0b58ee59a2364aa59caac71748fec8c95558d6de",  # SUBSPACE_TOPIC_SET
    "0x9cd63b37c295ff0d5d21fbe10db5754c93f12e758bb9b0188520dec8a298ac5f",  # SUBSPACE_TOPIC_UNSET
    "0xf475121947612f07c138e5ac27aa31355aaea0da3096cea1b702daeb5e8477aa",  # SUBSPACE_TOPIC_DECLARED (V1)
    "0x98ee515a05d2eb17f8e4c1e997a36ee6a8eca03af78d98943787935f9e39adda",  # SUBSPACE_TOPIC_REMOVED (V1)
]


def rpc(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(
        url, body, {"Content-Type": "application/json", "User-Agent": "topic-log-export/1"}
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        resp = json.load(r)
    if "error" in resp:
        raise RuntimeError(resp["error"])
    return resp["result"]


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    url, out = sys.argv[1], sys.argv[2]
    step = int(sys.argv[3]) if len(sys.argv) > 3 else 20000
    tmp = out + ".partial"
    if os.path.exists(out) or os.path.exists(tmp):
        sys.exit(f"{out} or {tmp} exists; refusing to overwrite")
    exported_at = int(time.time())
    head = int(rpc(url, "eth_blockNumber", []), 16)
    total = 0
    with open(tmp, "x") as f:
        b = 0
        while b <= head:
            e = min(b + step - 1, head)
            try:
                logs = rpc(url, "eth_getLogs", [{
                    "fromBlock": hex(b), "toBlock": hex(e),
                    "address": REGISTRY, "topics": [None, None, HASHES],
                }])
            except RuntimeError as err:
                # Providers word range limits differently, so any JSON-RPC
                # error halves the page; a persistent error (auth, bad URL)
                # still fails once the page reaches 100 blocks.
                if step > 100:
                    step //= 2
                    print(f"range too large, step now {step}: {err}", file=sys.stderr)
                    continue
                raise
            f.write(json.dumps({"from_block": b, "to_block": e, "exported_at": exported_at, "logs": logs}) + "\n")
            total += len(logs)
            print(f"{b}..{e} of {head}: {total} logs", file=sys.stderr)
            b = e + 1
    os.rename(tmp, out)
    print(f"wrote {total} logs for blocks 0..{head} to {out}")


if __name__ == "__main__":
    main()
