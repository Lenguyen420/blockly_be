set(KIDO_FIRMWARE "${CMAKE_CURRENT_LIST_DIR}/../../kido_code_blockly/firmware/esp32/main")
idf_component_register(SRCS "main.cpp" "${KIDO_FIRMWARE}/kido_ichi_iot.cpp" INCLUDE_DIRS "${KIDO_FIRMWARE}"
    PRIV_REQUIRES bt nvs_flash esp_timer esp_hw_support esp_driver_uart esp_driver_gpio esp_adc app_update mbedtls esp_wifi esp_event esp_netif)
target_link_libraries(${COMPONENT_LIB} PRIVATE idf::esp_driver_ledc)

file(GLOB KIDO_PROGRAM CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/kido_program.${IDF_TARGET}.cpp")
if(KIDO_PROGRAM)
    target_sources(${COMPONENT_LIB} PRIVATE "${KIDO_PROGRAM}")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE KIDO_HAS_PROGRAM=1)
endif()
