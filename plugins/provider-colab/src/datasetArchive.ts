/** Archive only selected media, paired companions and matching annotation sidecars. */
export const DATASET_ARCHIVE = String.raw`import os, re, sys, tarfile
from pathlib import Path
root, output = Path(sys.argv[1]), Path(sys.argv[2])
ext = sys.argv[3] if len(sys.argv) > 3 else "txt"
def linked(item):
    return item.is_symlink() or getattr(item, "is_junction", lambda: False)()
if not re.fullmatch(r"[a-zA-Z0-9_-]{1,32}", ext) or not root.is_dir() or linked(root) or output.exists() or linked(output):
    raise ValueError("invalid dataset or existing archive")
image = {".jpg",".jpeg",".png",".webp",".bmp"}
video = {".mp4",".mov",".webm"}
if "."+ext.lower() in image | video:
    raise ValueError("caption must not be media")
base=root.resolve()
def fail(error):
    raise error
def check(item):
    if linked(item) or not item.resolve().is_relative_to(base) or item.name.endswith((".", " ")) or "\\" in item.name:
        raise ValueError("invalid dataset path")
wanted=set()
files_by_key={}
for directory, folders, files in os.walk(root, topdown=True, followlinks=False, onerror=fail):
    parent=Path(directory)
    folders[:]=sorted(f for f in folders if not f.startswith(("_",".")))
    for name in folders:
        check(parent/name)
    for name in files:
        if name.startswith("."):
            continue
        item=parent/name
        key=item.relative_to(root).as_posix()
        if key.casefold() in files_by_key:
            raise ValueError("ambiguous dataset file")
        files_by_key[key.casefold()]=item
        if item.suffix.lower() not in image | video:
            continue
        wanted.add(key)
        wanted.add(str(Path(key).with_suffix("."+ext)).replace("\\","/"))
        if item.suffix.lower() in video:
            wanted.add(key+".clip.json")
        elif item.stem.lower().endswith(("_src","_tgt")):
            wanted.add(item.with_name(item.stem[:-4]+"."+ext).relative_to(root).as_posix())
        elif parent.name.lower() in ("source","target") and parent.parent==root:
            wanted.add("captions/"+item.stem+"."+ext)
added=set()
with tarfile.open(output, "x", format=tarfile.PAX_FORMAT, dereference=False) as archive:
    for key in sorted(wanted):
        item=files_by_key.get(key.casefold())
        if item is None or item in added:
            continue
        check(item)
        if not item.is_file() or item.stat().st_nlink>1:
            raise ValueError("linked dataset file")
        info=archive.gettarinfo(str(item),arcname=key)
        if not info.isfile():
            raise ValueError("unsupported linked dataset file")
        info.uid=info.gid=0
        info.uname=info.gname=""
        with item.open("rb") as stream:
            archive.addfile(info,stream)
        added.add(item)`;
