# Synthetic restricted PDFs

Both fixtures use the repository's three-page `pdfFixture(undefined, false,
undefined, undefined, "qualified")` (no external documents or personal data).
Page 1 is 400 × 500 points, page 2 is rotated, and page 3 contains a rectangle.
The encryption passwords below are public dummy fixture values. Tests require no
fixture-generation dependency.

Generated with Node 24.19.0 and pikepdf 10.19.0 (libqpdf 12.4.4). To regenerate
from the repository root, with pikepdf installed in an isolated Python environment:

```sh
node --input-type=module -e 'import {writeFileSync} from "node:fs"; import {pdfFixture} from "./tests/fixtures/pdf-document.ts"; writeFileSync(process.argv[1],pdfFixture(undefined,false,undefined,undefined,"qualified"));' /tmp/plain-fixture.pdf
python - <<'PY'
import pikepdf
from pathlib import Path

out = Path("tests/fixtures/pdf-restricted")
for name, password in [("owner-only", ""), ("user-password", "fixture-user")]:
    with pikepdf.open("/tmp/plain-fixture.pdf") as pdf:
        pdf.save(
            out / (name + ".pdf"),
            object_stream_mode=pikepdf.ObjectStreamMode.generate,
            encryption=pikepdf.Encryption(
                owner="fixture-owner", user=password, R=6,
                allow=pikepdf.Permissions(
                    print_lowres=False, print_highres=False,
                    modify_annotation=False, modify_assembly=False,
                    modify_form=False, modify_other=False,
                ),
            ),
        )
PY
```

Encryption salts vary between regenerations. Verified with pikepdf: both files
are encrypted, have three pages, contain five type-2 cross-reference entries
(compressed objects in object stream 2), prohibit both print resolutions and
all four editing permissions, and return no syntax warnings. The empty user
password opens only `owner-only.pdf`; opening `user-password.pdf` without a
password raises `PasswordError`. With the corresponding user password, page 1
contains the original synthetic text.

Original fixture SHA-256:

- owner-only.pdf: `83dac52f1a564a7dcf17143bb3143d3ccbca9925e68962b1a96e2b1377e74159`
- user-password.pdf: `a0b1821ec7d816d54809152829e23f1dea480935f37f3b4e0964bc7784dad5eb`
