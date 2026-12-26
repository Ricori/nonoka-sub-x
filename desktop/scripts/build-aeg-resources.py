from pathlib import Path
import hashlib, zipfile, json

desktop = Path(__file__).resolve().parents[1]
target = "windows-amd64"
runtime = desktop.parent / ".tools/automation-runtime/bin" / target
renderer = desktop / "build/resources/subtitle-renderer" / target
lock = json.loads((desktop / "third_party/luajit.lock.json").read_text())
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
if hashlib.sha256(files["subtitle-renderer/windows-amd64/VSFilterMod.dll"]).hexdigest() != "87a9c3c1ab7614eda22b8fb367840a87fd34c0c7fb92d7c4d3aa6bb0b2a6ee6b":
    raise ValueError("renderer mismatch")
for required in ["automation-runtime/windows-amd64/luajit.exe","automation-runtime/windows-amd64/COPYRIGHT","automation/autoload/kara-templater.lua","subtitle-renderer/windows-amd64/LICENSES/README.md"]:
    if not files[required]:
        raise ValueError(required)
dest = desktop.parent / "dist/aeg" / target
dest.mkdir(parents=True,exist_ok=True)
import io
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w") as z:
    for name, data in sorted(files.items()):
        z.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED, compresslevel=9)
digest = hashlib.sha256(buf.getvalue()).hexdigest()
archive = dest / (digest + ".zip")
archive.write_bytes(buf.getvalue())
(desktop / "internal/app/aeg-windows-amd64.sha256").write_text(digest + "\n", encoding="ascii", newline="\n")
print(archive, len(files), archive.stat().st_size)
