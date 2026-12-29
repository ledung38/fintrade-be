"""
Isolated Subprocess Sandbox Runner for user-uploaded Python alpha bundles.

Security properties:
  1. Validates every .py source file with `ast_guard.validate_alpha_source()` BEFORE spawning child.
  2. Executes untrusted code in a fresh child process (`python -I`) with stripped environment (zero secrets).
  3. Applies POSIX OS resource limits (`RLIMIT_AS`, `RLIMIT_CPU`, `RLIMIT_NOFILE`, `RLIMIT_NPROC=0`) on Linux.
  4. Replaces `__builtins__` inside user modules with a strict safe whitelist + restricted `__import__`.
  5. Exchanges data purely via binary `.npz` arrays + JSON (never unpickling untrusted child output).
"""
from dataclasses import dataclass
import json
import os
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional, Sequence

import numpy as np

from ast_guard import ALLOWED_IMPORTS, is_safe_alpha_filename, validate_alpha_source

PANEL_ARRAY_KEYS = (
    "dates",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "quote_volume",
    "taker_buy_volume",
    "taker_buy_quote_volume",
    "ofi",
    "return",
    "btc_beta",
    "idiosyncratic_return",
    "market_excess_return",
    "funding_rate",
    "open_interest",
    "perp_basis",
    "perp_basis_high",
    "perp_basis_low",
    "ALL",
    "TOP10",
    "TOP20",
    "TOP30",
    "TOP50",
    "TOP100",
)

# Self-contained child harness written to temp dir and executed under `python -I` with stripped env.
_CHILD_HARNESS = r'''
import builtins as _real_builtins
import json
import math
import os
import sys
import time
import numpy as np

ALLOWED_IMPORTS = set(__ALLOWED_IMPORTS__)
EPS = 1e-12


def _apply_posix_rlimits(max_mem_mb: int, max_cpu_sec: int) -> None:
    try:
        import resource  # POSIX only (Linux homeserver)
    except ImportError:
        return
    try:
        mem_bytes = int(max_mem_mb) * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (mem_bytes, mem_bytes))
    except Exception:
        pass
    try:
        cpu = max(1, int(max_cpu_sec))
        resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
    except Exception:
        pass
    try:
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    except Exception:
        pass
    try:
        if hasattr(resource, "RLIMIT_NPROC"):
            resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))
    except Exception:
        pass


def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level and level > 0:
        raise ImportError("Relative imports are forbidden in sandbox")
    root = str(name).split(".")[0]
    if root not in ALLOWED_IMPORTS:
        raise ImportError(f"Import of '{name}' is blocked by sandbox")
    return _real_builtins.__import__(name, globals, locals, fromlist, level)


SAFE_BUILTINS = {
    "__import__": _safe_import,
    "__build_class__": _real_builtins.__build_class__,
    "abs": abs,
    "all": all,
    "any": any,
    "bool": bool,
    "dict": dict,
    "divmod": divmod,
    "enumerate": enumerate,
    "filter": filter,
    "float": float,
    "frozenset": frozenset,
    "int": int,
    "isinstance": isinstance,
    "issubclass": issubclass,
    "iter": iter,
    "len": len,
    "list": list,
    "map": map,
    "max": max,
    "min": min,
    "next": next,
    "pow": pow,
    "range": range,
    "reversed": reversed,
    "round": round,
    "set": set,
    "slice": slice,
    "sorted": sorted,
    "str": str,
    "sum": sum,
    "tuple": tuple,
    "zip": zip,
    "True": True,
    "False": False,
    "None": None,
    "Exception": Exception,
    "ValueError": ValueError,
    "TypeError": TypeError,
    "KeyError": KeyError,
    "IndexError": IndexError,
    "ZeroDivisionError": ZeroDivisionError,
    "RuntimeError": RuntimeError,
}


def apply_long_only_and_cap(raw_vec: np.ndarray, max_weight: float = 1.0) -> np.ndarray:
    out = np.zeros_like(raw_vec, dtype=np.float64)
    pos_indices = []
    total = 0.0
    for idx, val in enumerate(raw_vec):
        v = float(val)
        if math.isfinite(v) and v > 0.0:
            out[idx] = v
            total += v
            pos_indices.append(idx)

    if total <= EPS or not pos_indices:
        return np.zeros_like(raw_vec, dtype=np.float64)

    weights = {idx: out[idx] / total for idx in pos_indices}
    cap = float(max_weight)
    if cap <= 0.0 or cap >= 1.0 - 1e-12:
        for idx, w in weights.items():
            out[idx] = w
        return out

    n_pos = len(pos_indices)
    if n_pos * cap >= 1.0 - 1e-9:
        fixed = {}
        free = dict(weights)
        for _ in range(n_pos + 1):
            over = [idx for idx, w in free.items() if w > cap + 1e-12]
            if not over:
                break
            for idx in over:
                fixed[idx] = cap
                del free[idx]
            rem = max(1.0 - sum(fixed.values()), 0.0)
            free_sum = sum(free.values())
            if free_sum <= EPS or rem <= EPS:
                for idx in list(free.keys()):
                    free[idx] = 0.0
                break
            scale = rem / free_sum
            for idx in free:
                free[idx] *= scale
        for idx, w in fixed.items():
            out[idx] = w
        for idx, w in free.items():
            out[idx] = w
    else:
        for idx in pos_indices:
            out[idx] = cap
    return out


def apply_long_short_and_cap(raw_vec: np.ndarray, max_weight: float = 1.0, neutralize: bool = True) -> np.ndarray:
    """
    Dollar-neutralize, cap |w_i| <= max_weight on each leg, and L1-normalize Futures weights
    so sum(pos) == sum(|neg|) <= 0.5 and sum(|w|) <= 1.0 (1:1 parity with BQSim alpha_long_short).
    """
    out = np.zeros_like(raw_vec, dtype=np.float64)
    idx = np.where(np.isfinite(raw_vec) & (np.abs(raw_vec) > EPS))[0]
    if len(idx) == 0:
        return out

    vals = raw_vec[idx].astype(np.float64)
    if neutralize and len(idx) >= 2:
        vals = vals - float(np.mean(vals))

    pos_mask = vals > EPS
    neg_mask = vals < -EPS
    if not np.any(pos_mask) or not np.any(neg_mask):
        # Single-sided fallback when neutralize=False
        if neutralize:
            return out
        l1 = float(np.sum(np.abs(vals)))
        if l1 <= EPS:
            return out
        w_all = vals / l1
        cap = float(max_weight)
        if 0.0 < cap < 1.0 - 1e-12:
            w_all = np.clip(w_all, -cap, cap)
        out[idx] = w_all
        return out

    def _cap_side(side_vals: np.ndarray, target_sum: float, cap_val: float) -> np.ndarray:
        n = len(side_vals)
        s = float(np.sum(side_vals))
        if n == 0 or s <= EPS:
            return np.zeros(n, dtype=np.float64)
        w = side_vals * (target_sum / s)
        if cap_val <= 0.0 or cap_val >= 1.0 - 1e-12:
            return w
        if n * cap_val <= target_sum + 1e-9:
            return np.full(n, cap_val, dtype=np.float64)
        fixed = np.zeros(n, dtype=bool)
        for _ in range(n + 1):
            over = (~fixed) & (w > cap_val + 1e-12)
            if not np.any(over):
                break
            w[over] = cap_val
            fixed[over] = True
            rem = max(target_sum - float(np.sum(w[fixed])), 0.0)
            free_sum = float(np.sum(w[~fixed]))
            if free_sum <= EPS or rem <= EPS:
                w[~fixed] = 0.0
                break
            w[~fixed] *= rem / free_sum
        return w

    cap = float(max_weight)
    w_pos = _cap_side(vals[pos_mask], 0.5, cap)
    w_neg = _cap_side(-vals[neg_mask], 0.5, cap)

    if neutralize:
        s_pos = float(np.sum(w_pos))
        s_neg = float(np.sum(w_neg))
        common = min(s_pos, s_neg)
        if common <= EPS:
            return out
        if s_pos > common + 1e-12:
            w_pos *= common / s_pos
        if s_neg > common + 1e-12:
            w_neg *= common / s_neg

    tot_l1 = float(np.sum(w_pos) + np.sum(w_neg))
    if tot_l1 > 1.0 + 1e-12:
        w_pos /= tot_l1
        w_neg /= tot_l1

    out[idx[pos_mask]] = w_pos
    out[idx[neg_mask]] = -w_neg
    return out


def resolve_component_weights(components):
    n = len(components)
    if n == 0:
        return []
    if any(c.get("weight") is None for c in components):
        return [1.0 / n] * n
    total = sum(abs(float(c.get("weight") or 0.0)) for c in components)
    if total <= EPS:
        return [1.0 / n] * n
    return [float(c.get("weight") or 0.0) / total for c in components]


def load_alpha_instance(code_str: str, filename: str):
    ns = {"__builtins__": SAFE_BUILTINS, "__name__": f"sandbox_{filename[:-3]}"}
    compiled = compile(code_str, filename, "exec")
    exec(compiled, ns, ns)
    alpha_cls = ns.get("Alpha")
    if alpha_cls is None:
        raise RuntimeError(f"{filename}: class Alpha not found")
    return alpha_cls()


def main():
    req_path, npz_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
    with open(req_path, "r", encoding="utf-8") as fh:
        req = json.load(fh)

    _apply_posix_rlimits(req.get("max_mem_mb", 512), req.get("max_cpu_sec", 30))

    npz = np.load(npz_path, allow_pickle=False)
    global_data = {k: np.array(npz[k], copy=True) for k in npz.files}
    npz.close()

    tickers = list(req["tickers"])
    global_data["tickers"] = tickers
    global_data["ticker_map"] = {t: i for i, t in enumerate(tickers)}
    global_data["bars_per_day"] = int(req.get("bars_per_day", 1))
    global_data["periods_per_year"] = int(req.get("periods_per_year", 365))
    num_bars = len(global_data["dates"])
    num_tickers = len(tickers)
    global_data["start_sim_di"] = 0
    global_data["end_sim_di"] = max(0, num_bars - 1)

    # Optional future perturbation for strict Look-Ahead Bias verification
    perturb_after = req.get("perturb_after_di")
    if perturb_after is not None:
        cut = int(perturb_after) + 1
        if cut < num_bars:
            for key in ("open", "high", "low", "close", "volume", "quote_volume", "taker_buy_volume", "taker_buy_quote_volume"):
                if key in global_data:
                    global_data[key][cut:, :] = global_data[key][cut:, :] * 2.37 + 13.5
            for key in ("return", "ofi", "idiosyncratic_return", "market_excess_return", "perp_basis", "perp_basis_high", "perp_basis_low", "funding_rate"):
                if key in global_data:
                    global_data[key][cut:, :] = -global_data[key][cut:, :] * 3.1 + 0.09

    source_map = req["sources"]
    components = req["components"]
    comp_weights = resolve_component_weights(components)
    universe = str(req["universe"]).upper()
    mode = str(req.get("mode", "SPOT_LONG_ONLY"))
    max_weight = float(req.get("max_weight", 1.0))
    di_list = [int(d) for d in req["di_list"]]

    instances = []
    for comp, w in zip(components, comp_weights):
        if abs(w) <= EPS:
            continue
        fname = comp["file"]
        alp = load_alpha_instance(source_map[fname], fname)
        alp.id = str(comp["id"])
        alp.booksize = 1.0
        alp.alpha = np.full((num_tickers,), np.nan, dtype=np.float64)
        alp.prev_alpha = np.zeros((num_tickers,), dtype=np.float64)
        xml_node = {"universe": universe, **{k: str(v) for k, v in (comp.get("params") or {}).items()}}
        alp.create(global_data, xml_node)
        instances.append((alp, w))

    t0 = time.perf_counter()
    results = {}
    for di in di_list:
        combined = np.zeros((num_tickers,), dtype=np.float64)
        has_any = False
        for alp, w in instances:
            alp.alpha = np.full((num_tickers,), np.nan, dtype=np.float64)
            alp.generate(di)
            arr = np.nan_to_num(np.asarray(alp.alpha, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
            l1 = float(np.sum(np.abs(arr)))
            if l1 > EPS:
                combined += w * (arr / l1)
                has_any = True
            alp.prev_alpha = arr.copy()

        if not has_any:
            final_w = np.zeros((num_tickers,), dtype=np.float64)
        elif mode == "SPOT_LONG_ONLY":
            final_w = apply_long_only_and_cap(combined, max_weight=max_weight)
        else:
            final_w = apply_long_short_and_cap(combined, max_weight=max_weight, neutralize=True)

        results[str(di)] = [float(x) for x in final_w]

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump({"ok": True, "weightsByDi": results, "elapsedMs": elapsed_ms}, fh)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        out_path = sys.argv[3] if len(sys.argv) > 3 else None
        payload = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        if out_path:
            try:
                with open(out_path, "w", encoding="utf-8") as fh:
                    json.dump(payload, fh)
            except Exception:
                pass
        sys.stderr.write(payload["error"] + "\n")
        sys.exit(1)
'''


@dataclass
class SandboxEvalResult:
    ok: bool
    weights_by_di: Dict[int, np.ndarray]
    elapsed_ms: float
    error: Optional[str] = None
    ast_errors: Optional[List[str]] = None


def _build_stripped_env() -> Dict[str, str]:
    """Strip all secrets (DB, RabbitMQ, API keys) before spawning child process."""
    if os.name == "nt":
        env = {}
        for k in ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP"):
            if k in os.environ:
                env[k] = os.environ[k]
        env["OMP_NUM_THREADS"] = "1"
        env["OPENBLAS_NUM_THREADS"] = "1"
        env["MKL_NUM_THREADS"] = "1"
        return env

    # POSIX / Linux Docker container
    venv_bin = os.path.dirname(sys.executable)
    return {
        "PATH": f"{venv_bin}:/usr/local/bin:/usr/bin:/bin",
        "OMP_NUM_THREADS": "1",
        "OPENBLAS_NUM_THREADS": "1",
        "MKL_NUM_THREADS": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }


def validate_bundle_sources(
    source_files: Dict[str, str],
    components: Sequence[dict],
) -> List[str]:
    """Validate filenames, component references, and AST safety for every file in a bot bundle."""
    errors: List[str] = []
    if not components:
        return ["Bot config must declare at least one component"]

    for fname, content in source_files.items():
        if not is_safe_alpha_filename(fname):
            errors.append(f"Invalid alpha filename: '{fname}'")
            continue
        res = validate_alpha_source(content, filename=fname)
        if not res.passed:
            errors.extend(res.errors)

    for comp in components:
        cfile = str(comp.get("file", ""))
        if cfile not in source_files:
            errors.append(f"Component '{comp.get('id', '?')}' references missing file '{cfile}'")

    return errors


def run_bundle_in_sandbox(
    source_files: Dict[str, str],
    components: Sequence[dict],
    global_data: dict,
    universe: str,
    mode: str,
    max_weight: float,
    di_list: Sequence[int],
    timeout_sec: float = 15.0,
    max_mem_mb: int = 512,
    max_cpu_sec: int = 30,
    perturb_after_di: Optional[int] = None,
) -> SandboxEvalResult:
    """
    Validate AST and execute user alpha bundle across `di_list` inside an isolated subprocess.
    """
    ast_errors = validate_bundle_sources(source_files, components)
    if ast_errors:
        return SandboxEvalResult(
            ok=False,
            weights_by_di={},
            elapsed_ms=0.0,
            error="; ".join(ast_errors[:5]),
            ast_errors=ast_errors,
        )

    if not di_list:
        return SandboxEvalResult(ok=True, weights_by_di={}, elapsed_ms=0.0)

    harness_code = _CHILD_HARNESS.replace("__ALLOWED_IMPORTS__", repr(sorted(ALLOWED_IMPORTS)))

    with tempfile.TemporaryDirectory(prefix="fintrade_sbx_") as tmpdir:
        harness_path = os.path.join(tmpdir, "_harness.py")
        req_path = os.path.join(tmpdir, "req.json")
        npz_path = os.path.join(tmpdir, "panel.npz")
        out_path = os.path.join(tmpdir, "out.json")

        with open(harness_path, "w", encoding="utf-8") as fh:
            fh.write(harness_code)

        # Pack only numpy arrays into .npz
        arrays_to_save: Dict[str, np.ndarray] = {}
        univ_upper = universe.strip().upper()
        keys_needed = set(PANEL_ARRAY_KEYS) | {univ_upper}
        for k in keys_needed:
            if k in global_data and isinstance(global_data[k], np.ndarray):
                arrays_to_save[k] = global_data[k]
        np.savez(npz_path, **arrays_to_save)

        req_payload: Dict[str, Any] = {
            "tickers": list(global_data["tickers"]),
            "bars_per_day": int(global_data.get("bars_per_day", 1)),
            "periods_per_year": int(global_data.get("periods_per_year", 365)),
            "universe": univ_upper,
            "mode": mode,
            "max_weight": float(max_weight),
            "components": list(components),
            "sources": dict(source_files),
            "di_list": [int(d) for d in di_list],
            "max_mem_mb": int(max_mem_mb),
            "max_cpu_sec": int(max_cpu_sec),
        }
        if perturb_after_di is not None:
            req_payload["perturb_after_di"] = int(perturb_after_di)

        with open(req_path, "w", encoding="utf-8") as fh:
            json.dump(req_payload, fh)

        t0 = time.perf_counter()
        try:
            proc = subprocess.run(
                [sys.executable, "-I", harness_path, req_path, npz_path, out_path],
                cwd=tmpdir,
                env=_build_stripped_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout_sec,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return SandboxEvalResult(
                ok=False,
                weights_by_di={},
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                error=f"Sandbox execution timed out after {timeout_sec:.1f}s",
            )
        except Exception as exc:  # noqa: BLE001
            return SandboxEvalResult(
                ok=False,
                weights_by_di={},
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                error=f"Sandbox launch error: {exc}",
            )

        if not os.path.exists(out_path):
            stderr_msg = proc.stderr.decode("utf-8", errors="replace").strip()[:400]
            return SandboxEvalResult(
                ok=False,
                weights_by_di={},
                elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                error=stderr_msg or f"Sandbox exited with code {proc.returncode} without output",
            )

        with open(out_path, "r", encoding="utf-8") as fh:
            raw_out = json.load(fh)

        if not raw_out.get("ok"):
            return SandboxEvalResult(
                ok=False,
                weights_by_di={},
                elapsed_ms=float(raw_out.get("elapsedMs", (time.perf_counter() - t0) * 1000.0)),
                error=str(raw_out.get("error", "Unknown sandbox error")),
            )

        weights_by_di = {
            int(k): np.asarray(v, dtype=np.float64)
            for k, v in (raw_out.get("weightsByDi") or {}).items()
        }
        return SandboxEvalResult(
            ok=True,
            weights_by_di=weights_by_di,
            elapsed_ms=float(raw_out.get("elapsedMs", 0.0)),
        )
