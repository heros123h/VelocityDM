"""CORE-09 ACL compatibility: static RED gate for the non-probe commands.

Why this exists
---------------
In Tauri 2.13.1, ``has_app_acl_manifest`` turns on ACL resolution for
*application* invokes as soon as ``build.rs`` declares an ``AppManifest``.
A manifest listing only ``probe_url`` therefore makes every other command
registered in ``generate_handler!`` unreachable from the local main webview.
That breaks commands that worked before the change.

Contract under test
-------------------
* The ``AppManifest`` command list in ``src-tauri/build.rs`` is exactly the set
  of identifiers registered in ``src-tauri/src/ipc/mod.rs``.
* A separate capability ``src-tauri/capabilities/app-main-compat.json`` grants
  exactly ``allow-<command>`` (underscores turned into hyphens) for every
  registered command except ``probe_url``. It is ``local: true``, targets
  exactly ``"webviews": ["main"]``, has no ``windows`` and no ``remote`` key,
  and uses no wildcard/glob.
* ``allow-probe-url`` is still granted only by the original
  ``probe-main.json``, and that file keeps its exact content.

Stdlib only (unittest + json + re). It reads checked-in files and nothing
else. It never runs cargo, the Tauri CLI, git, or the network, and it writes
nothing. It checks configuration only and cannot prove how the runtime
enforces the ACL.
"""

import json
import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TAURI_DIR = REPO_ROOT / "src-tauri"
CAPABILITIES_DIR = TAURI_DIR / "capabilities"
IPC_MOD_PATH = TAURI_DIR / "src" / "ipc" / "mod.rs"
BUILD_RS_PATH = TAURI_DIR / "build.rs"
PROBE_CAPABILITY_PATH = CAPABILITIES_DIR / "probe-main.json"
COMPAT_CAPABILITY_PATH = CAPABILITIES_DIR / "app-main-compat.json"

MAIN_LABEL = "main"
PROBE_COMMAND = "probe_url"
PROBE_CAPABILITY_ID = "probe-main"
PROBE_PERMISSION_ID = "allow-probe-url"
COMPAT_CAPABILITY_ID = "app-main-compat"

# Exact content of the original probe capability. It must stay untouched.
EXPECTED_PROBE_CAPABILITY = {
    "identifier": "probe-main",
    "description": "Allows only the local main webview to invoke probe_url.",
    "local": True,
    "webviews": ["main"],
    "permissions": ["allow-probe-url"],
}

# Keys allowed in the compat capability. "windows", "remote" and "platforms"
# are deliberately left out.
ALLOWED_COMPAT_KEYS = {
    "$schema",
    "identifier",
    "description",
    "local",
    "webviews",
    "permissions",
}

GLOB_CHARS = re.compile(r"[*?\[\]{}!]")
RUST_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
STRING_LITERAL = r'"(?:[^"\\]|\\.)*"'


class _DuplicateKeyError(ValueError):
    pass


def _reject_duplicate_keys(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise _DuplicateKeyError("duplicate JSON key: " + repr(key))
        obj[key] = value
    return obj


def _read_text(path):
    return path.read_text(encoding="utf-8-sig")


def _strip_rust_comments(src):
    """Drop // and (nested) /* */ comments while leaving string literals intact."""
    out = []
    i = 0
    n = len(src)
    while i < n:
        if src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
            continue
        if src.startswith("/*", i):
            depth = 1
            i += 2
            while i < n and depth:
                if src.startswith("/*", i):
                    depth += 1
                    i += 2
                elif src.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            out.append(" ")
            continue
        if src[i] == '"':
            j = i + 1
            while j < n and src[j] != '"':
                j += 2 if src[j] == "\\" else 1
            out.append(src[i : j + 1])
            i = j + 1
            continue
        out.append(src[i])
        i += 1
    return "".join(out)


def _permission_ids(permissions):
    """Identifiers from a permissions list (string or {"identifier": ...} entries)."""
    ids = []
    for entry in permissions if isinstance(permissions, list) else []:
        if isinstance(entry, str):
            ids.append(entry)
        elif isinstance(entry, dict) and isinstance(entry.get("identifier"), str):
            ids.append(entry["identifier"])
    return ids


def _allow_permission(command):
    return "allow-" + command.replace("_", "-")


class TestAppAclCompat(unittest.TestCase):
    # ---- helpers -------------------------------------------------------------

    def _assert_regular_file(self, path):
        self.assertTrue(path.is_file(), "missing checked-in file " + str(path))
        self.assertFalse(path.is_symlink(), str(path) + " must be a regular file")

    def _load_json(self, path):
        self._assert_regular_file(path)
        try:
            return json.loads(_read_text(path), object_pairs_hook=_reject_duplicate_keys)
        except (ValueError, UnicodeDecodeError) as exc:
            self.fail(str(path) + " is not strict JSON: " + str(exc))

    def _load_rust(self, path):
        self._assert_regular_file(path)
        return _strip_rust_comments(_read_text(path))

    def _assert_no_duplicates(self, items, what):
        dupes = sorted({x for x in items if items.count(x) > 1})
        self.assertEqual(dupes, [], what + " contains duplicates")

    # ---- sources of truth ----------------------------------------------------

    def _registered_commands(self):
        code = self._load_rust(IPC_MOD_PATH)
        blocks = re.findall(r"\bgenerate_handler!\s*\[(.*?)\]", code, re.S)
        self.assertEqual(
            len(blocks), 1, "mod.rs must contain exactly one generate_handler![...]"
        )
        names = [part.strip() for part in blocks[0].split(",") if part.strip()]
        self.assertTrue(names, "generate_handler! registers no commands")
        for name in names:
            self.assertRegex(
                name, RUST_IDENT, "registered command must be a plain identifier"
            )
        self._assert_no_duplicates(names, "generate_handler!")
        self.assertIn(PROBE_COMMAND, names, PROBE_COMMAND + " must stay registered")
        return names

    def _manifest_commands(self):
        code = self._load_rust(BUILD_RS_PATH)
        self.assertNotRegex(
            code,
            r"\btauri_build\s*::\s*build\s*\(",
            "bare tauri_build::build() ignores the AppManifest",
        )
        self.assertRegex(code, r"\btry_build\s*\(", "build.rs must use try_build")
        self.assertRegex(code, r"\bAppManifest\s*::\s*new\s*\(\s*\)")
        self.assertRegex(code, r"\.app_manifest\s*\(")
        self.assertEqual(
            len(re.findall(r"\.commands\s*\(", code)),
            1,
            "exactly one AppManifest command list",
        )
        lists = re.findall(r"\.commands\s*\(\s*&\s*\[(.*?)\]\s*\)", code, re.S)
        self.assertEqual(len(lists), 1, "command list must be an inline &[...] literal")
        self.assertRegex(
            re.sub(STRING_LITERAL, "", lists[0]),
            r"^[\s,]*$",
            "command list must contain only string literals",
        )
        names = re.findall(r'"((?:[^"\\]|\\.)*)"', lists[0])
        self._assert_no_duplicates(names, "AppManifest command list")
        return names

    # ---- checks --------------------------------------------------------------

    def _assert_compat_capability(self, expected_permissions):
        cap = self._load_json(COMPAT_CAPABILITY_PATH)
        self.assertIsInstance(cap, dict, "compat capability must be a single JSON object")

        self.assertNotIn("remote", cap, "compat capability must not grant remote origins")
        self.assertNotIn("windows", cap, "compat capability must not target windows")
        self.assertLessEqual(set(cap), ALLOWED_COMPAT_KEYS, "unexpected capability keys")

        self.assertEqual(cap.get("identifier"), COMPAT_CAPABILITY_ID)
        self.assertIs(cap.get("local"), True, '"local" must be the JSON literal true')

        self.assertIn("webviews", cap, 'compat capability must declare "webviews"')
        webviews = cap["webviews"]
        self.assertIsInstance(webviews, list, "webviews must be a list")
        for label in webviews:
            self.assertIsInstance(label, str, "webview labels must be strings")
            self.assertNotRegex(label, GLOB_CHARS, "webviews must not use globs")
        self.assertEqual(webviews, [MAIN_LABEL], "must target exactly the main webview")

        permissions = cap.get("permissions")
        self.assertIsInstance(permissions, list, "permissions must be a list")
        for entry in permissions:
            self.assertIsInstance(
                entry, str, "permissions must be plain identifiers (no scoped objects)"
            )
            self.assertNotRegex(entry, GLOB_CHARS, "permissions must not use wildcards")
        self._assert_no_duplicates(permissions, "compat permissions")
        self.assertNotIn(
            PROBE_PERMISSION_ID,
            permissions,
            PROBE_PERMISSION_ID + " must stay exclusively in " + PROBE_CAPABILITY_PATH.name,
        )
        self.assertEqual(
            sorted(permissions),
            sorted(expected_permissions),
            "compat permissions must be exactly allow-<command> for every "
            "registered non-probe command",
        )

    def _assert_probe_permission_exclusive(self):
        self.assertEqual(
            self._load_json(PROBE_CAPABILITY_PATH),
            EXPECTED_PROBE_CAPABILITY,
            PROBE_CAPABILITY_PATH.name + " must stay untouched",
        )

        for path in sorted(CAPABILITIES_DIR.iterdir()):
            if path == PROBE_CAPABILITY_PATH or not path.is_file():
                continue
            with self.subTest(capability=path.name):
                if path.suffix.lower() == ".json":
                    other = self._load_json(path)
                    entries = other if isinstance(other, list) else [other]
                    for entry in entries:
                        if not isinstance(entry, dict):
                            continue
                        self.assertNotEqual(entry.get("identifier"), PROBE_CAPABILITY_ID)
                        self.assertNotIn(
                            PROBE_PERMISSION_ID, _permission_ids(entry.get("permissions"))
                        )
                else:
                    self.assertNotIn(PROBE_PERMISSION_ID, _read_text(path))

    # ---- gate ----------------------------------------------------------------

    def test_registered_commands_keep_local_main_permissions(self):
        registered = self._registered_commands()
        manifest = self._manifest_commands()
        self.assertEqual(
            sorted(manifest),
            sorted(registered),
            "AppManifest commands must match generate_handler! exactly; otherwise "
            "Tauri's app ACL blocks the registered commands that are left out",
        )

        remaining = [name for name in registered if name != PROBE_COMMAND]
        self._assert_compat_capability([_allow_permission(n) for n in remaining])
        self._assert_probe_permission_exclusive()


if __name__ == "__main__":
    unittest.main()
