import json
from pathlib import Path

Import("env")

directory = Path(env.subst("$BUILD_DIR")).resolve()
images = {
    hex(int(str(env.subst(offset)), 0)): Path(env.subst(path)).resolve().relative_to(directory).as_posix()
    for offset, path in env["FLASH_EXTRA_IMAGES"]
}
images[hex(int(str(env.subst("$ESP32_APP_OFFSET")), 0))] = env.subst("$PROGNAME") + ".bin"
manifest = {"extra_esptool_args": {"chip": env.BoardConfig().get("build.mcu")}, "flash_files": images}
(directory / "kido-flash.json").write_text(json.dumps(manifest), encoding="utf-8")
