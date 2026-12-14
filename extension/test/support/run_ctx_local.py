"""Start the real ctx-local http_server with tests/mockctx.py as the upstream.

Credential mode (--auth-url), not --dev-tokens. Prints one JSON line:
{"base","token","control"} and serves until the process is killed.
Control POST {"action":"report-layer","on":true|false} adds layer_id and scope
to upstream has-new only when asked. {"action":"force","path":"/has-new","status":403}
and {"action":"clear-force"} drive 403. {"action":"stop-upstream"} closes mockctx.
GET /seen returns the upstream bodies (no credentials).
"""
import importlib
import importlib.util
import inspect
import json
import os
import sys
import tempfile
import threading
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def load_package(ref: Path):
    pkg = types.ModuleType("ctx_local")
    pkg.__path__ = [str(ref)]
    pkg.__package__ = "ctx_local"
    sys.modules["ctx_local"] = pkg
    embed = types.ModuleType("ctx_local.embed")

    class Embedder:
        name = "test"
        dim = 8

        def embed(self, texts):
            return [[0.1] * 8 for _ in texts]

    embed.default_embedder = lambda: Embedder()
    sys.modules["ctx_local.embed"] = embed

    def load(name):
        path = ref / (name.split(".")[-1] + ".py")
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        mod.__package__ = "ctx_local"
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return mod

    store = load("ctx_local.store")
    load("ctx_local.auth")
    load("ctx_local.proxy")
    http = load("ctx_local.http_server")
    pkg.Store = store.Store
    sys.path.insert(0, str(ref))
    mockctx = importlib.import_module("tests.mockctx")
    return store, http, mockctx, Embedder


def no_rate_limit_kwargs(http):
    """Same switch as `ctx-local --no-rate-limits`. A tree with no limiter ignores it.

    The default ingest burst is 20. This suite posts more than that in one burst.
    """
    os.environ["CTX_LOCAL_NO_RATE_LIMITS"] = "1"
    os.environ["CTX_LOCAL_RATE_INGEST_BURST"] = "1000000"
    os.environ["CTX_LOCAL_RATE_INGEST_PER_MIN"] = "1000000"
    kwargs = {}
    try:
        params = inspect.signature(http.make_server).parameters
    except (TypeError, ValueError):
        params = {}
    if "no_rate_limits" in params:
        kwargs["no_rate_limits"] = True
    if "rate_limits" in params:
        kwargs["rate_limits"] = None
    rate = sys.modules.get("ctx_local.ratelimit")
    if rate is not None:
        for name, value in vars(rate).items():
            if isinstance(value, int) and ("BURST" in name or "PER_MIN" in name or "LIMIT" in name):
                setattr(rate, name, 1_000_000)
        for name in ("disable", "reset"):
            fn = getattr(rate, name, None)
            if callable(fn):
                try:
                    fn()
                except TypeError:
                    pass
    return kwargs


def main():
    ref = Path(sys.argv[1])
    os.environ["CTX_LOCAL_NO_RATE_LIMITS"] = "1"
    os.environ["CTX_LOCAL_RATE_INGEST_BURST"] = "1000000"
    os.environ["CTX_LOCAL_RATE_INGEST_PER_MIN"] = "1000000"
    store_mod, http, mockctx, Embedder = load_package(ref)
    rate_path = ref / "ratelimit.py"
    if rate_path.exists() and "ctx_local.ratelimit" not in sys.modules:
        path = rate_path
        spec = importlib.util.spec_from_file_location("ctx_local.ratelimit", path)
        mod = importlib.util.module_from_spec(spec)
        mod.__package__ = "ctx_local"
        sys.modules["ctx_local.ratelimit"] = mod
        spec.loader.exec_module(mod)
    mock = mockctx.MockCtx()
    mock.tokens["forge"] = "cred-forge-0123456789abcdef"
    mock.tokens["ghost"] = "cred-ghost-0123456789abcdef"
    mock.report_layer = False
    handler = mock.srv.RequestHandlerClass
    original_send = handler._send

    def send(self, code, obj, extra=None):
        if getattr(mock, "report_layer", False) and getattr(self, "path", "") == "/has-new" and code == 200 and isinstance(obj, dict):
            obj = dict(obj)
            obj.setdefault("layer_id", "user:forge")
            obj.setdefault("scope", "personal")
        return original_send(self, code, obj, extra)

    handler._send = send

    tmp = tempfile.mkdtemp()
    db = str(Path(tmp) / "team.sqlite")
    reg_path = Path(tmp) / "agent-layers.json"
    reg_path.write_text(json.dumps(mockctx.REGISTRY))
    store = store_mod.Store(db, device_id="studio-test", embedder=Embedder())
    from ctx_local.auth import AgentCredentialAuth, LayerRegistry

    registry = LayerRegistry(str(reg_path), store)
    if registry.error:
        raise SystemExit(registry.error)
    auth = AgentCredentialAuth(mock.url, registry, ttl=60)
    srv = http.make_server(store, None, "127.0.0.1", 0, auth=auth, **no_rate_limit_kwargs(http))
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    class Control(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def _json(self, code, obj):
            data = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path != "/seen":
                return self._json(404, {})
            bodies = [{"path": path, "agent": agent, "body": body} for path, agent, body in mock.bodies]
            self._json(200, {"bodies": bodies})

        def do_POST(self):
            n = int(self.headers.get("Content-Length") or 0)
            try:
                action = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                return self._json(400, {})
            kind = action.get("action")
            if kind == "report-layer":
                mock.report_layer = bool(action.get("on"))
            elif kind == "force":
                mock.force[action.get("path")] = int(action.get("status"))
            elif kind == "clear-force":
                mock.force.clear()
            elif kind == "stop-upstream":
                mock.stop()
            else:
                return self._json(400, {})
            self._json(200, {"ok": True})

    control = ThreadingHTTPServer(("127.0.0.1", 0), Control)
    threading.Thread(target=control.serve_forever, daemon=True).start()
    sys.stdout.write(json.dumps({
        "base": "http://127.0.0.1:%d" % srv.server_address[1],
        "token": mock.tokens["forge"],
        "ghost": mock.tokens["ghost"],
        "control": "http://127.0.0.1:%d" % control.server_address[1],
    }) + "\n")
    sys.stdout.flush()
    srv.serve_forever()


if __name__ == "__main__":
    main()
