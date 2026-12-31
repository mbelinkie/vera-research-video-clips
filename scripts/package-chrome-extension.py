"""Build the Chrome Web Store ZIP from the unpacked VERA extension."""

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "apps/chrome-extension"

# The Store copy connects only here. The unpacked extension keeps its own
# addresses, for development and for Research running on this computer.
STORE_ORIGIN = "https://vera.matthewbelinkie.com"
STORE_LINES = (
    (
        'export const DEFAULT_VERA_ORIGIN = "http://127.0.0.1:43112";',
        f'export const DEFAULT_VERA_ORIGIN = "{STORE_ORIGIN}";',
    ),
    (
        "export const OTHER_SERVERS_ALLOWED = true;",
        "export const OTHER_SERVERS_ALLOWED = false;",
    ),
)

# Keep this list in step with runtime references. The package test walks them
# independently, including dynamically injected scripts and the whole-page code.
RUNTIME_FILES = (
    "background.js",
    "confirm.html",
    "confirm.js",
    "connect.js",
    "content.js",
    "icons/vera-128.png",
    "icons/vera-16.png",
    "icons/vera-32.png",
    "icons/vera-48.png",
    "manifest.json",
    "options.html",
    "options.js",
    "page-agent.js",
    "popup.css",
    "popup.html",
    "popup.js",
    "src/capture-utils.mjs",
    "src/held-page.mjs",
    "src/highlight-geometry.mjs",
    "src/long-page.mjs",
    "src/offline-saves.mjs",
    "src/page-match.mjs",
    "src/tall-top.mjs",
    "src/toolbar-saves.mjs",
    "src/whole-page.mjs",
    "welcome.html",
    "welcome.js",
)


def store_contents(name: str, contents: bytes) -> bytes:
    """Limit the two files that say which servers the extension may reach."""
    if name == "manifest.json":
        manifest = json.loads(contents)
        if "host_permissions" in manifest:
            raise SystemExit("The Store copy asks for its server when connecting.")
        manifest["optional_host_permissions"] = [f"{STORE_ORIGIN}/*"]
        return (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode()
    if name == "connect.js":
        text = contents.decode()
        for line, store_line in STORE_LINES:
            if text.count(line) != 1:
                raise SystemExit(f"Expected once in connect.js: {line}")
            text = text.replace(line, store_line)
        return text.encode()
    return contents


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "output", type=Path, nargs="?", default=ROOT / "out/chrome-extension.zip"
    )
    output = parser.parse_args().output
    if output.resolve().is_relative_to(EXTENSION):
        parser.error("Choose an output path outside apps/chrome-extension.")
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temp:
        archive_path = Path(temp) / "package.zip"
        with ZipFile(archive_path, "w") as archive:
            for name in sorted(RUNTIME_FILES):
                source = EXTENSION / name
                if source.resolve() != source or not source.is_file():
                    parser.error(f"Expected a regular extension file at {source}")
                # ZipInfo starts at the ZIP epoch. Store the bytes with fixed
                # Unix file metadata for repeatable archives.
                entry = ZipInfo(name)
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, store_contents(name, source.read_bytes()))
        archive_path.replace(output)
    print(output)


if __name__ == "__main__":
    main()
