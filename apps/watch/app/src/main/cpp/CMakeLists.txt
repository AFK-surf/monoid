# The watch's JNI over the core's engine (watch_core.c): libstillfail_hermes.so, built for this ABI by
# scripts/native.sh into jniLibs, its header client/hermes-host/engine/engine.h.
cmake_minimum_required(VERSION 3.22.1)
project(watch_core C)

set(ENGINE_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../../../../../client/hermes-host/engine)
set(LIBS ${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI})

add_library(stillfail_hermes SHARED IMPORTED)
set_target_properties(stillfail_hermes PROPERTIES IMPORTED_LOCATION ${LIBS}/libstillfail_hermes.so)

add_library(watch_core SHARED watch_core.c)
target_include_directories(watch_core PRIVATE ${ENGINE_DIR})
target_link_libraries(watch_core stillfail_hermes log)
target_link_options(watch_core PRIVATE -Wl,-z,max-page-size=16384)
