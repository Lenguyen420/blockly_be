cmake_minimum_required(VERSION 3.16)

if(IDF_TARGET STREQUAL "esp32s3")
    set(KIDO_FLASH_SIZE 8mb)
else()
    set(KIDO_FLASH_SIZE 4mb)
endif()

set(SDKCONFIG_DEFAULTS
    "${CMAKE_CURRENT_LIST_DIR}/../kido_code_blockly/firmware/esp32/sdkconfig.defaults"
    "${CMAKE_CURRENT_LIST_DIR}/config/flash-${KIDO_FLASH_SIZE}.defaults")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(kido_esp32_pio)
