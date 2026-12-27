// Test-only translation unit, with its own sampler so fixtures never override production paths.
#define hu_read_host_sensors_json sensors_test_read_live
#include "sensors.c"
#undef hu_read_host_sensors_json

#ifdef __linux__
int hu_test_hwmon(const char *fixture) {
  struct sensors readings = {0};
  read_hwmon(&readings, fixture, fixture);
  char *json = sensors_json(&readings);
  int matches = json && strcmp(json,
      "{\"cpuTempC\":72,\"gpuTempC\":86,\"memoryTempC\":51,\"diskTempC\":59,"
      "\"fans\":[{\"rpm\":0}]}") == 0;
  free(json);
  return matches;
}
#else
int hu_test_hwmon(const char *fixture) {
  (void)fixture;
  return 1;
}
#endif
