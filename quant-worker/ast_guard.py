"""
AST Static Security Guard for user-uploaded Python alpha modules.

Runs BEFORE any user code is executed (both in Simulation Gate and Live Runner).
Enforces:
  1. Strict import whitelist (math, numpy, talib, statistics, collections, typing, decimal, functools, itertools).
  2. Denylist of dangerous builtins / reflection / I/O / dynamic code execution.
  3. Block dunder attribute & name escapes (e.g., __class__, __subclasses__, __globals__, __builtins__).
  4. Structural contract check: must define top-level `class Alpha` with `create` and `generate` methods.
"""
import ast
from dataclasses import dataclass, field
import re
from typing import List, Set

ALLOWED_IMPORTS: Set[str] = {
    "math",
    "numpy",
    "talib",
    "statistics",
    "collections",
    "typing",
    "decimal",
    "functools",
    "itertools",
}

FORBIDDEN_CALL_NAMES: Set[str] = {
    "eval",
    "exec",
    "compile",
    "open",
    "__import__",
    "getattr",
    "setattr",
    "delattr",
    "globals",
    "locals",
    "vars",
    "dir",
    "breakpoint",
    "input",
    "memoryview",
    "type",
    "super",
    "object",
    "help",
    "exit",
    "quit",
    "classmethod",
    "staticmethod",
    "property",
}

FORBIDDEN_NAMES: Set[str] = {
    "__builtins__",
    "__import__",
    "__loader__",
    "__spec__",
    "__file__",
    "__package__",
    "__cached__",
    "__doc__",
    "__name__",
}

SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.py$")
MAX_SOURCE_BYTES = 102_400  # 100 KB per file


@dataclass
class AstValidationResult:
    passed: bool
    errors: List[str] = field(default_factory=list)


def is_safe_alpha_filename(filename: str) -> bool:
    if not filename or "/" in filename or "\\" in filename or ".." in filename:
        return False
    return bool(SAFE_FILENAME_RE.match(filename))


def validate_alpha_source(source: str, filename: str = "alpha.py") -> AstValidationResult:
    errors: List[str] = []

    if not isinstance(source, str) or not source.strip():
        return AstValidationResult(passed=False, errors=[f"{filename}: source file is empty"])

    if len(source.encode("utf-8")) > MAX_SOURCE_BYTES:
        return AstValidationResult(
            passed=False,
            errors=[f"{filename}: file exceeds maximum size ({MAX_SOURCE_BYTES} bytes)"],
        )

    try:
        tree = ast.parse(source, filename=filename)
    except SyntaxError as exc:
        return AstValidationResult(
            passed=False,
            errors=[f"{filename}: syntax error at line {exc.lineno}: {exc.msg}"],
        )

    alpha_class_found = False
    alpha_methods: Set[str] = set()

    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == "Alpha":
            alpha_class_found = True
            for item in node.body:
                if isinstance(item, ast.FunctionDef):
                    alpha_methods.add(item.name)

    for node in ast.walk(tree):
        # 1. Import checks
        if isinstance(node, ast.Import):
            for alias in node.names:
                root_mod = alias.name.split(".")[0]
                if root_mod not in ALLOWED_IMPORTS:
                    errors.append(
                        f"{filename}:{node.lineno}: forbidden import '{alias.name}' "
                        f"(allowed: {sorted(ALLOWED_IMPORTS)})"
                    )
        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                errors.append(f"{filename}:{node.lineno}: relative imports are not allowed")
            elif not node.module:
                errors.append(f"{filename}:{node.lineno}: empty import module")
            else:
                root_mod = node.module.split(".")[0]
                if root_mod not in ALLOWED_IMPORTS:
                    errors.append(
                        f"{filename}:{node.lineno}: forbidden import from '{node.module}' "
                        f"(allowed: {sorted(ALLOWED_IMPORTS)})"
                    )

        # 2. Dunder attribute escape prevention (e.g., x.__class__.__mro__[1].__subclasses__())
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("__") or node.attr.endswith("__"):
                errors.append(
                    f"{filename}:{node.lineno}: access to dunder attribute '{node.attr}' is forbidden"
                )

        # 3. Forbidden builtin/dunder names
        elif isinstance(node, ast.Name):
            if node.id in FORBIDDEN_NAMES:
                errors.append(f"{filename}:{node.lineno}: reference to '{node.id}' is forbidden")
            elif node.id in FORBIDDEN_CALL_NAMES:
                errors.append(f"{filename}:{node.lineno}: use of forbidden builtin '{node.id}' is blocked")

        # 4. Forbidden function calls (redundant defense-in-depth)
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in FORBIDDEN_CALL_NAMES:
                errors.append(f"{filename}:{node.lineno}: calling '{node.func.id}()' is forbidden")

        # 5. Disallow async / await / global / nonlocal abuse with dunders
        elif isinstance(node, ast.FunctionDef):
            if node.name.startswith("__") and node.name != "__init__":
                errors.append(
                    f"{filename}:{node.lineno}: defining dunder method '{node.name}' is forbidden"
                )

    if not alpha_class_found:
        errors.append(f"{filename}: missing required top-level 'class Alpha'")
    else:
        if "create" not in alpha_methods:
            errors.append(f"{filename}: 'class Alpha' must define method 'create(self, global_data, xml_node)'")
        if "generate" not in alpha_methods:
            errors.append(f"{filename}: 'class Alpha' must define method 'generate(self, di)'")

    # Deduplicate preserving order
    deduped = list(dict.fromkeys(errors))
    return AstValidationResult(passed=len(deduped) == 0, errors=deduped)
