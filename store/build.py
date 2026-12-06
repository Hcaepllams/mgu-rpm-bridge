#!/usr/bin/env python3
"""Build the MGU Store tool kit and its catalog with the Python standard library."""

import argparse
import gzip
import hashlib
import io
import json
import shutil
import tarfile
from pathlib import Path


STORE = Path(__file__).resolve().parent
REPOSITORY = "https://github.com/Hcaepllams/mgu-rpm-bridge"


def encode(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def build(out):
    manifest = json.loads((STORE / "component.json").read_text(encoding="utf-8"))
    component_id, version = manifest["id"], manifest["version"]
    payload = {}
    for file in manifest["files"]:
        name = file["path"]
        data = (STORE / file.pop("from", name)).read_bytes()
        payload[f"files/{name}"] = (data, int(file["mode"], 8))
        file["sha256"] = sha256(data)
    for unit in manifest["units"]:
        name = unit["name"]
        payload[f"units/{name}"] = ((STORE / name).read_bytes(), 0o644)
    payload["component.json"] = (encode(manifest), 0o644)

    out.mkdir(parents=True, exist_ok=True)
    artifact = out / f"{component_id}-{version}.tgz"
    with artifact.open("wb") as compressed:
        with gzip.GzipFile(filename="", mode="wb", fileobj=compressed, mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar:
                for name, (data, mode) in sorted(payload.items()):
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    member.mode = mode
                    tar.addfile(member, io.BytesIO(data))

    icon = STORE / "rpm-bridge.png"
    if out.resolve() != STORE:
        shutil.copyfile(icon, out / icon.name)
    data = artifact.read_bytes()
    icon_data = icon.read_bytes()
    url = f"{REPOSITORY}/releases/download/v{version}/{artifact.name}"
    entry = {key: manifest[key] for key in (
        "id", "kind", "version", "mguHmi", "requires", "uninstallable", "title", "description"
    )}
    zh = {"title": "MGU 转速桥接", "description": "通过 USB 串口向桥接设备发送车辆实时遥测。"}
    entry.update(
        texts={
            "en": {key: entry[key] for key in ("title", "description")},
            "zh-CN": zh,
            "zh-Hans": zh,
        },
        releaseNotes={
            "en": "Pairs with the #87 GT4 Black & Gold SCX configuration. Six oil-temperature stages set the shift point. The knob rings follow RPM, and the triangles warn in red before flashing at the shift point.",
            "zh-CN": "搭配 #87 GT4 黑金 SCX 配置。换挡提示转速随油温分六档，旋钮灯环随转速逐级点亮，三角灯先亮红预警，到换挡点时闪红。",
            "zh-Hans": "搭配 #87 GT4 黑金 SCX 配置。换挡提示转速随油温分六档，旋钮灯环随转速逐级点亮，三角灯先亮红预警，到换挡点时闪红。",
        },
        artifact={
            "name": f"{component_id}@{version}.tgz",
            "url": url,
            "downloadUrl": url,
            "size": len(data),
            "sha256": sha256(data),
        },
        icon=icon.name,
        iconSize=len(icon_data),
        iconSha256=sha256(icon_data),
    )
    (out / "catalog.json").write_bytes(encode({"schema": 2, "components": [entry]}))
    print(f"{artifact}: {len(data)} bytes, sha256 {entry['artifact']['sha256']}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=STORE / "out")
    build(parser.parse_args().out)
