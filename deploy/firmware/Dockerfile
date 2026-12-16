# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS node
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM espressif/idf:v5.5.4
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=node /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production HOME=/home/kido HOST=0.0.0.0 PORT=4001 \
    KIDO_COMPILER_ROOT=/opt/kido/kido_code_blockly \
    KIDO_PIO_EXE=/opt/kido/pio-env/bin/pio \
    PLATFORMIO_CORE_DIR=/opt/kido/pio-core

RUN useradd --system --create-home kido \
    && mkdir -p /opt/kido/kido_code_blockly /opt/kido/esp32_Devkit_M1 /opt/kido/pio-core \
    && python3 -m venv /opt/kido/pio-env \
    && /opt/kido/pio-env/bin/pip install --no-cache-dir platformio==6.1.19

# The named build context points to the kido_code_blockly checkout.
COPY --from=studio --chown=kido:kido tsconfig.json /opt/kido/kido_code_blockly/
COPY --from=studio --chown=kido:kido src/ /opt/kido/kido_code_blockly/src/
COPY --from=studio --chown=kido:kido firmware/esp32/CMakeLists.txt firmware/esp32/kido-ota.csv firmware/esp32/sdkconfig.defaults /opt/kido/kido_code_blockly/firmware/esp32/
COPY --from=studio --chown=kido:kido firmware/esp32/main/ /opt/kido/kido_code_blockly/firmware/esp32/main/
COPY --chown=kido:kido deploy/firmware/pio/ /opt/kido/esp32_Devkit_M1/
RUN test -f /opt/kido/kido_code_blockly/firmware/esp32/main/kido_live_runtime.hpp \
    && test -f /opt/kido/kido_code_blockly/firmware/esp32/main/kido_live_io.hpp \
    && cp /opt/kido/kido_code_blockly/firmware/esp32/kido-ota.csv /opt/kido/esp32_Devkit_M1/kido-ota.csv \
    && printf '%s\n' 1 > "$KIDO_COMPILER_ROOT/firmware/esp32/version.txt" \
    && printf '%s\n' 1 > /opt/kido/esp32_Devkit_M1/version.txt \
    && chown -R kido:kido /opt/kido/esp32_Devkit_M1 /opt/kido/kido_code_blockly /opt/kido/pio-core

USER kido
# The base image's SDK and its submodules are owned by root.
RUN sdk_dir="$(cd "${IDF_PATH:?}" && pwd -P)" \
    && find "$sdk_dir" -name .git -prune -exec sh -ec ' \
      for git_dir in "$@"; do \
        git config --global --add safe.directory "${git_dir%/.git}"; \
      done' sh {} + \
    && if test -e "$IDF_PATH/components/openthread/openthread/.git"; then \
      git -C "$IDF_PATH/components/openthread/openthread" rev-parse --git-dir >/dev/null; \
    fi

# A first build installs tools and Python dependencies that pkg install alone can miss.
RUN for board in esp32dev esp32-s3-devkitm-1 esp32-c3-devkitm-1; do \
      "$KIDO_PIO_EXE" run --project-dir /opt/kido/esp32_Devkit_M1 --environment "$board" --jobs 2 || exit 1; \
    done \
    && rm -rf /opt/kido/esp32_Devkit_M1/.pio/build
EXPOSE 4001
CMD ["node", "src/firmware-worker.js"]
