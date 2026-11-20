#!/usr/bin/env python3
"""Export SpaceRegistry topic set/unset Action logs for kg-indexer's
backfill_space_topics (GEO-3803). Read-only: eth_getBlockByNumber + eth_getLogs.

Writes JSONL, one container per page:
  {"from_block": A, "to_block": B, "exported_at": T,
   "head_tag": "finalized", "head_hash": "0x...", "logs": [...]}
The head is the "finalized" block (or "safe" if the RPC rejects that tag), never
"latest", so no exported log can be reorged out. The pages cover 0..=head with
no gap, which `backfill_space_topics --apply` checks before writing anything; it
also re-checks every log's block hash against the RPC.

Each log gets `blockTimestamp` from eth_getBlockByNumber (cached per block),
and its `blockHash` must match that block's: eth_getLogs need not carry a
timestamp, and the topic entity's created_at is the block timestamp. The file appears only when the whole range was
fetched (written to OUT.partial, renamed at the end), so a crashed run can never
leave a short export that passes the coverage check.

Usage: export-topic-logs.py RPC_URL OUT.jsonl [STEP]
"""
import json
import os
import sys
import time
import urllib.error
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


class RpcError(RuntimeError):
    """A JSON-RPC error object, or an HTTP error status, from the node."""


RETRY_ATTEMPTS = 6


def rpc_once(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(
        url, body, {"Content-Type": "application/json", "User-Agent": "topic-log-export/1"}
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            resp = json.load(r)
    except urllib.error.HTTPError as e:
        raise RpcError(f"HTTP {e.code}: {e.reason}") from e
    if "error" in resp:
        raise RpcError(resp["error"])
    return resp["result"]


def transient(err):
    text = str(err).lower()
    # Rate limits, server errors and transport failures only: a range-limit
    # error must surface at once so the caller can halve the page.
    return isinstance(err, (urllib.error.URLError, TimeoutError, ConnectionError)) or any(
        k in text for k in ("http 429", "http 5", "'code': -32005")
    )


def rpc(url, method, params, allow_null=True):
    """One call, retried with back-off on rate limits, 5xx, transport errors
    and (when allow_null is False) a null result from a lagging backend."""
    delay = 1
    for attempt in range(1, RETRY_ATTEMPTS + 1):
        try:
            result = rpc_once(url, method, params)
            if result is not None or allow_null:
                return result
            err = RpcError(f"{method} {params} returned null")
        except (RpcError, urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if not transient(e):
                raise RpcError(str(e)) from e
            err = e
        if attempt == RETRY_ATTEMPTS:
            raise RpcError(f"{err} (after {attempt} attempts)")
        time.sleep(delay)
        delay *= 2


def head_block(url):
    """The newest block that cannot be reorged: "finalized", else "safe"."""
    for tag in ("finalized", "safe"):
        try:
            b = rpc(url, "eth_getBlockByNumber", [tag, False])
        except RpcError as err:
            # Covers JSON-RPC errors and HTTP 4xx (some nodes 400 an unknown tag).
            print(f"RPC rejected block tag {tag!r}: {err}", file=sys.stderr)
            continue
        if b:
            return tag, int(b["number"], 16), b["hash"].lower()
    sys.exit("the RPC supports neither 'finalized' nor 'safe'; refusing to export up to 'latest'")


def stamp(url, logs, cache):
    """Fill blockTimestamp from the block itself and check blockHash agrees."""
    for log in logs:
        n = int(log["blockNumber"], 16)
        if n not in cache:
            b = rpc(url, "eth_getBlockByNumber", [hex(n), False], allow_null=False)
            cache[n] = (b["hash"].lower(), b["timestamp"])
        h, ts = cache[n]
        if log.get("blockHash", "").lower() != h:
            sys.exit(f"block {n}: log blockHash {log.get('blockHash')} != canonical {h}; re-export")
        log["blockTimestamp"] = ts


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    url, out = sys.argv[1], sys.argv[2]
    step = int(sys.argv[3]) if len(sys.argv) > 3 else 20000
    tmp = out + ".partial"
    if os.path.exists(out) or os.path.exists(tmp):
        sys.exit(f"{out} or {tmp} exists; refusing to overwrite")
    try:
        export(url, out, tmp, step)
    except BaseException:
        # Never leave a partial file behind to block (or mislead) the next run.
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def export(url, out, tmp, step):
    exported_at = int(time.time())
    head_tag, head, head_hash = head_block(url)
    print(f"exporting 0..{head} ({head_tag} {head_hash})", file=sys.stderr)
    blocks = {}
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
            except RpcError as err:
                # Providers word range limits differently, so any JSON-RPC
                # error halves the page; a persistent error (auth, bad URL)
                # still fails once the page reaches 100 blocks.
                if step > 100:
                    step //= 2
                    print(f"range too large, step now {step}: {err}", file=sys.stderr)
                    continue
                raise
            stamp(url, logs, blocks)
            f.write(json.dumps({
                "from_block": b, "to_block": e, "exported_at": exported_at,
                "head_tag": head_tag, "head_hash": head_hash, "logs": logs,
            }) + "\n")
            total += len(logs)
            print(f"{b}..{e} of {head}: {total} logs", file=sys.stderr)
            b = e + 1
    os.rename(tmp, out)
    print(f"wrote {total} logs for blocks 0..{head} ({head_tag}) to {out}")


if __name__ == "__main__":
    main()
