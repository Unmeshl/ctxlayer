"""Start the real ctx-local http_server.py with a tiny in-memory store.

The handoff ships the HTTP server without the SQLite package. This runner loads that
file unchanged and answers save / make_pointer / search / expand / health so the
extension client can be tested against the real routes and bearer check.
"""
import hashlib
import importlib.util
import json
import struct
import sys
import types
from pathlib import Path


def hash_bodies(bodies):
    digest = hashlib.sha256()
    for body in bodies:
        utf8 = body.encode("utf-8")
        digest.update(struct.pack(">Q", len(utf8)))
        digest.update(utf8)
    return digest.hexdigest()


def install_stub(ref: Path):
    pkg = types.ModuleType("ctx_local")
    pkg.__path__ = [str(ref)]
    sys.modules["ctx_local"] = pkg
    store_mod = types.ModuleType("ctx_local.store")

    class CtxError(Exception):
        def __init__(self, code, message, details=None):
            self.code = code
            self.message = message
            self.details = details or {}

        def to_dict(self):
            return {"error": {"code": self.code, "message": self.message, "details": self.details}}

    class Principal:
        def __init__(self, scope, layer_id, admin=False, bot=""):
            self.scope = scope
            self.layer_id = layer_id
            self.admin = admin
            self.bot = bot

    class Store:
        def __init__(self):
            self.rows = []
            self.store_id = "11111111-1111-4111-8111-111111111111"
            self.device_id = "extension-test"

        def save(self, thread, author, body, ext_id, scope, layer_id, principal=None):
            for row in self.rows:
                if row["thread"] == thread and row["layer_id"] == layer_id and row["ext_id"] == ext_id:
                    if row["body"] != body:
                        raise CtxError("ext_id_conflict", "ext_id already stored with a different body")
                    return {"local_id": row["local_id"], "created": False, "thread": thread, "layer_id": layer_id, "scope": scope}
            local_id = len(self.rows) + 1
            self.rows.append({"local_id": local_id, "thread": thread, "author": author, "body": body, "ext_id": ext_id, "scope": scope, "layer_id": layer_id})
            return {"local_id": local_id, "created": True, "thread": thread, "layer_id": layer_id, "scope": scope}

        def make_pointer(self, thread, layer_id, msg_id_from, msg_id_to, principal=None):
            picked = [r for r in self.rows if r["thread"] == thread and r["layer_id"] == layer_id and msg_id_from <= r["local_id"] <= msg_id_to]
            picked.sort(key=lambda r: r["local_id"])
            if not picked or picked[0]["local_id"] != msg_id_from or picked[-1]["local_id"] != msg_id_to:
                raise CtxError("not_found", "range missing")
            return {
                "v": 1,
                "store_id": self.store_id,
                "device_id": self.device_id,
                "thread": thread,
                "msg_id_from": msg_id_from,
                "msg_id_to": msg_id_to,
                "sha256": hash_bodies([r["body"] for r in picked]),
                "scope": picked[0]["scope"],
                "layer_id": layer_id,
            }

        def search(self, query, thread=None, scope=None, k=5, principal=None):
            if thread == "forbidden":
                raise CtxError("layer_read_denied", "this token cannot read the room")
            return {"hits": []}

        def expand(self, pointer, principal=None):
            return {"pointer": pointer, "verified": True, "count": 0, "messages": []}

    store_mod.CtxError = CtxError
    store_mod.Principal = Principal
    store_mod.SCOPES = ("org", "team", "personal")
    store_mod.Store = Store
    sys.modules["ctx_local.store"] = store_mod
    spec = importlib.util.spec_from_file_location("ctx_local.http_server", ref / "http_server.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["ctx_local.http_server"] = module
    spec.loader.exec_module(module)
    return module, Store()


def main():
    ref = Path(sys.argv[1])
    tokens = Path(sys.argv[2])
    module, store = install_stub(ref)
    token = module.mint_token(str(tokens), "extension", "personal", "web", False)
    server = module.make_server(store, str(tokens), "127.0.0.1", 0, dev_tokens=True)
    sys.stdout.write("PORT %d\nTOKEN %s\n" % (server.server_address[1], token))
    sys.stdout.flush()
    server.serve_forever()


if __name__ == "__main__":
    main()
