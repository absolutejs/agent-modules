"""Offline release build. Run from sandbox with Zig 0.17.1 and an Ed25519 key."""
import hashlib, io, json, os, subprocess, sys, tarfile, tempfile
from pathlib import Path

zig = os.getenv("ZIG", "zig")
assert subprocess.check_output([zig,"version"]).strip()==b"0.17.1"
root = Path("runtime")
root.mkdir(exist_ok=True)
lib = Path(os.environ["ZIG_LIB_DIR"])
(root/"musl-COPYRIGHT").write_bytes((lib/"libc/musl/COPYRIGHT").read_bytes())

def pack(files):
    out = io.BytesIO()
    with tarfile.open(mode="w",fileobj=out,format=tarfile.USTAR_FORMAT) as tar:
        for name,data,mode in files:
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = mode
            tar.addfile(entry,io.BytesIO(data))
    return out.getvalue()

def sha(data):
    return hashlib.sha256(data).hexdigest()

version = json.loads(Path("package.json").read_text())["version"]
for arch,target,platform in [("x64","x86_64","amd64"),("arm64","aarch64","arm64")]:
    meta = {"version":version,"arch":arch}
    for name in ("workspace","tools"):
        src = Path("native",name+".c")
        out = root/(arch+"-"+name)
        subprocess.run([zig,"cc","-target",target+"-linux-musl","-static","-O2","-Wall","-Wextra","-Werror","-s",str(src),"-o",str(out)],check=True)
        out.chmod(0o644)
        meta[name] = sha(out.read_bytes())
        meta[name+"Source"] = sha(src.read_bytes())
    layer = pack([("usr/bin/timeout",out.read_bytes(),0o755)])
    cfg = json.dumps({"architecture":platform,"os":"linux","config":{"User":"65534:65534","Entrypoint":["/usr/bin/timeout"]},"rootfs":{"type":"layers","diff_ids":["sha256:"+sha(layer)]}}).encode()
    meta["image"] = "sha256:"+sha(cfg)
    manifest = [{"Config":sha(cfg)+".json","RepoTags":[],"Layers":[sha(layer)+"/layer.tar"]}]
    data = pack([("manifest.json",json.dumps(manifest).encode(),0o644),(sha(cfg)+".json",cfg,0o644),(sha(layer)+"/layer.tar",layer,0o644)])
    (root/(arch+".tar")).write_bytes(data)
    meta["archive"] = sha(data)
    receipt = root/(arch+".manifest")
    receipt.write_text(json.dumps(meta,sort_keys=True))
    subprocess.run(["openssl","pkeyutl","-sign","-rawin","-inkey",sys.argv[1],"-in",str(receipt),"-out",str(root/(arch+".sig"))],check=True)
