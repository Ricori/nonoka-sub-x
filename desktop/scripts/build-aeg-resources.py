from pathlib import Path
import hashlib, io, json, sys, zipfile

AEG_PACK_LIMIT_BYTES = 16 * 1024 * 1024
check_only = "--check" in sys.argv[1:]

desktop = Path(__file__).resolve().parents[1]
target = "windows-amd64"
runtime = desktop.parent / ".tools/automation-runtime/bin" / target
renderer = desktop / "build/resources/subtitle-renderer" / target
lock = json.loads((desktop / "third_party/luajit.lock.json").read_text())
locked_archive = desktop / "third_party/luajit" / f"{target}.zip"
if not locked_archive.is_file():
    raise ValueError(f"missing locked LuaJIT archive: {locked_archive}")
locked_archive_bytes = locked_archive.read_bytes()
if hashlib.sha256(locked_archive_bytes).hexdigest() != lock["windowsAmd64SHA256"]:
    raise ValueError("locked LuaJIT archive SHA-256 mismatch")
with zipfile.ZipFile(io.BytesIO(locked_archive_bytes), "r") as locked_zip:
    locked_luajit = locked_zip.read("luajit.exe")
revision = (runtime / "REVISION.txt").read_text().splitlines()
if "revision=" + lock["revision"] not in revision or "compatibility_define=" + lock["compatibilityDefine"] not in revision:
    raise ValueError("LuaJIT profile mismatch")
files = {}
for root, prefix in [(runtime, "automation-runtime/" + target),
                     (renderer, "subtitle-renderer/" + target),
                     (desktop / "internal/app/automation", "automation")]:
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if root == runtime and rel not in {"COPYRIGHT","REVISION.txt","luajit.exe"} and not (rel.startswith("jit/") and rel.endswith(".lua")):
            raise ValueError(rel)
        if root == renderer and rel != "VSFilterMod.dll" and not rel.startswith("LICENSES/"):
            raise ValueError(rel)
        if prefix == "automation" and rel not in {"THIRD_PARTY_NOTICES.md","LICENSES.json"} and not rel.endswith(".lua"):
            raise ValueError(rel)
        files[prefix + "/" + rel] = path.read_bytes()
if files["automation-runtime/windows-amd64/luajit.exe"] != locked_luajit:
    raise ValueError("staged luajit.exe does not match locked windows-amd64.zip")
if hashlib.sha256(files["subtitle-renderer/windows-amd64/VSFilterMod.dll"]).hexdigest() != "87a9c3c1ab7614eda22b8fb367840a87fd34c0c7fb92d7c4d3aa6bb0b2a6ee6b":
    raise ValueError("renderer mismatch")
for required in ["automation-runtime/windows-amd64/luajit.exe","automation-runtime/windows-amd64/COPYRIGHT","automation/autoload/kara-templater.lua","subtitle-renderer/windows-amd64/LICENSES/README.md"]:
    if not files[required]:
        raise ValueError(required)
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w") as z:
    for name, data in sorted(files.items()):
        z.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED, compresslevel=9)
payload = buf.getvalue()
if len(payload) > AEG_PACK_LIMIT_BYTES:
    raise ValueError(f"Aeg pack size {len(payload)} exceeds limit {AEG_PACK_LIMIT_BYTES}")
digest = hashlib.sha256(payload).hexdigest()
pinned_path = desktop / "internal/app/aeg-windows-amd64.sha256"
archive = pinned_path.with_suffix(".zip")
if check_only:
    if archive.read_bytes() != payload:
        raise ValueError("embedded Aeg archive differs from the build inputs")
    pinned = pinned_path.read_text(encoding="ascii").strip()
    if digest != pinned:
        raise ValueError(f"pinned aeg-windows-amd64.sha256 ({pinned}) != built digest ({digest})")
    print("OK", digest, len(files), len(payload))
else:
    archive.write_bytes(payload)
    pinned_path.write_text(digest + "\n", encoding="ascii", newline="\n")
    print(archive, len(files), archive.stat().st_size)
