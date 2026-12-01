// Windows local-station native bridge (`local_station`, `local_station_act`) for pure-Pion `stillfail_host`.
// Includes upstream `apps/mbui/src/host/{win_station.c,station_calls.h}` unchanged against
// `invar/packages/host`'s `compat/pion_mb_compat.c` and `mb_host_app_calls`.
#include "win_station.c"
#include "station_calls.h"

void stillfail_host_station_win_init(void) {
  sf_app_calls_use();
}
