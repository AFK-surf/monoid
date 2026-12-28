// Read only measurements the OS exposes to this process. No command or timer.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { CPU, GPU, MEMORY, DISK, TEMPERATURES };
enum { MAX_FANS = 8 };
struct sensors {
  int temperature[TEMPERATURES];
  int fans[MAX_FANS];
  unsigned fan_count;
};

static void temperature_max(int *reading, double celsius) {
  if (celsius >= 5.0 && celsius <= 125.0 && (int)(celsius + 0.5) > *reading)
    *reading = (int)(celsius + 0.5);
}

#ifdef __linux__
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>

static int read_text(int dir, const char *name, char *text, size_t size) {
  int fd = openat(dir, name, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t len = read(fd, text, size - 1);
  close(fd);
  if (len <= 0) return 0;
  while (len > 0 && (text[len - 1] == '\n' || text[len - 1] == '\r')) --len;
  text[len] = 0;
  return 1;
}

static long read_number(int dir, const char *name) {
  char text[32], *end;
  if (!read_text(dir, name, text, sizeof(text))) return -1;
  long value = strtol(text, &end, 10);
  return end != text && *end == 0 ? value : -1;
}

static int hwmon_kind(const char *name) {
  if (!strcmp(name, "k10temp") || !strcmp(name, "coretemp") ||
      !strcmp(name, "zenpower") || !strcmp(name, "fam15h_power") ||
      !strcmp(name, "cpu_thermal") || !strcmp(name, "x86_pkg_temp")) return CPU;
  if (!strcmp(name, "amdgpu") || !strcmp(name, "nouveau") ||
      !strcmp(name, "i915") || !strcmp(name, "xe") || !strcmp(name, "radeon")) return GPU;
  if (!strcmp(name, "nvme") || !strcmp(name, "drivetemp")) return DISK;
  if (!strcmp(name, "spd5118") || !strcmp(name, "jc42") || !strncmp(name, "dimm", 4)) return MEMORY;
  return -1;
}

static int input_index(const char *name, const char *prefix) {
  size_t len = strlen(prefix);
  if (strncmp(name, prefix, len) || name[len] < '1' || name[len] > '9') return 0;
  char *end;
  long index = strtol(name + len, &end, 10);
  return index <= 9999 && !strcmp(end, "_input") ? (int)index : 0;
}

static void hwmon_device(DIR *device, struct sensors *readings, int *acpi) {
  int fd = dirfd(device);
  char name[64] = "";
  read_text(fd, "name", name, sizeof(name));
  int kind = hwmon_kind(name);
  int is_acpi = !strcmp(name, "acpitz");
  int has_stopped_fans = !strcmp(name, "applesmc") || !strcmp(name, "thinkpad") || !strcmp(name, "dell_smm");
  int fallback = 0, preferred = 0, best_priority = 0;
  for (struct dirent *entry; (entry = readdir(device)) != NULL;) {
    int index;
    if ((kind >= 0 || is_acpi) && (index = input_index(entry->d_name, "temp")) != 0) {
      double celsius = read_number(fd, entry->d_name) / 1000.0;
      if (celsius < 5.0 || celsius > 125.0) continue;
      temperature_max(&fallback, celsius);
      char key[24], label[64] = "";
      snprintf(key, sizeof(key), "temp%d_label", index);
      read_text(fd, key, label, sizeof(label));
      int priority = 0;
      if (!strcmp(name, "k10temp"))
        priority = !strcmp(label, "Tctl") || !strcmp(label, "Tdie") ? 2 : index == 1;
      else if (!strcmp(name, "coretemp")) priority = !strcmp(label, "Package id 0");
      else if (!strcmp(name, "amdgpu")) priority = !strcmp(label, "edge") || !strcmp(label, "junction");
      else if (!strcmp(name, "nvme")) priority = !strcmp(label, "Composite") ? 2 : index == 1;
      if (priority > 0 && priority >= best_priority) {
        if (priority > best_priority) preferred = 0;
        best_priority = priority;
        temperature_max(&preferred, celsius);
      }
    } else if (readings->fan_count < MAX_FANS && (index = input_index(entry->d_name, "fan")) != 0) {
      long rpm = read_number(fd, entry->d_name);
      if (rpm < 0 || rpm > 20000 || (!has_stopped_fans && rpm == 0)) continue;
      readings->fans[readings->fan_count++] = (int)rpm;
    }
  }
  if (is_acpi) temperature_max(acpi, fallback);
  if (kind >= 0) temperature_max(&readings->temperature[kind], preferred ? preferred : fallback);
}

static void read_hwmon(struct sensors *readings, const char *hwmon, const char *thermal) {
  int acpi = 0;
  DIR *devices = opendir(hwmon);
  if (devices) {
    for (struct dirent *entry; (entry = readdir(devices)) != NULL;) {
      if (strncmp(entry->d_name, "hwmon", 5)) continue;
      int fd = openat(dirfd(devices), entry->d_name, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
      if (fd < 0) continue;
      DIR *device = fdopendir(fd);
      if (!device) { close(fd); continue; }
      hwmon_device(device, readings, &acpi);
      closedir(device);
    }
    closedir(devices);
  }
  if (readings->temperature[CPU]) return;
  devices = opendir(thermal);
  if (devices) {
    for (struct dirent *entry; (entry = readdir(devices)) != NULL;) {
      if (strncmp(entry->d_name, "thermal_zone", 12)) continue;
      int fd = openat(dirfd(devices), entry->d_name, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
      if (fd < 0) continue;
      char type[64];
      if (read_text(fd, "type", type, sizeof(type)) &&
          (strstr(type, "x86_pkg_temp") || strstr(type, "cpu-thermal")))
        temperature_max(&readings->temperature[CPU], read_number(fd, "temp") / 1000.0);
      close(fd);
    }
    closedir(devices);
  }
  if (!readings->temperature[CPU]) readings->temperature[CPU] = acpi;
}

static void read_sensors(struct sensors *readings) {
  read_hwmon(readings, "/sys/class/hwmon", "/sys/class/thermal");
}
#endif

#ifdef __APPLE__
#include <IOKit/IOKitLib.h>
#include <dlfcn.h>
#include <pthread.h>

#define FOURCC(a,b,c,d) ((uint32_t)(a)<<24 | (uint32_t)(b)<<16 | (uint32_t)(c)<<8 | (uint32_t)(d))

struct smc_key_info {
  uint32_t size, type;
  uint8_t attributes;
};

typedef struct {
  uint32_t key;
  struct { uint8_t major, minor, build, reserved; uint16_t release; } version;
  struct { uint16_t version, length; uint32_t cpu, gpu, memory; } power;
  struct smc_key_info info;
  uint8_t result, status, command;
  uint32_t index;
  uint8_t bytes[32];
} SMCKeyData_t;
_Static_assert(sizeof(SMCKeyData_t) == 80, "AppleSMC expects an 80-byte request");

enum { SMC_READ = 5, SMC_KEY_AT = 8, SMC_INFO = 9, SMC_METHOD = 2 };
static struct {
  __typeof__(IOServiceMatching) *matching;
  __typeof__(IOServiceGetMatchingService) *service;
  __typeof__(IOServiceOpen) *open;
  __typeof__(IOConnectCallStructMethod) *call;
  __typeof__(IOServiceClose) *close;
  __typeof__(IOObjectRelease) *release;
  io_connect_t connection;
} smc;

struct smc_key { uint32_t code; struct smc_key_info info; };
struct smc_group { unsigned count; struct smc_key keys[8]; };
static struct smc_group groups[TEMPERATURES];
static struct smc_key fan_speed[MAX_FANS];
static unsigned fan_count;
static int smc_ready;
static pthread_once_t smc_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t smc_lock = PTHREAD_MUTEX_INITIALIZER;

static int smc_connect(void) {
  io_service_t service = smc.service(MACH_PORT_NULL, smc.matching("AppleSMC"));
  if (!service) return 0;
  kern_return_t result = smc.open(service, mach_task_self(), 0, &smc.connection);
  smc.release(service);
  if (result != KERN_SUCCESS) smc.connection = 0;
  return smc.connection != 0;
}

// 1: value, 0: key refused, -1: IOKit transport failure.
static int smc_call(SMCKeyData_t input, SMCKeyData_t *output) {
  size_t size = sizeof(*output);
  memset(output, 0, size);
  if (smc.call(smc.connection, SMC_METHOD, &input, sizeof(input), output, &size) != KERN_SUCCESS)
    return -1;
  return size == sizeof(*output) && output->result == 0;
}

static unsigned smc_type_size(uint32_t type) {
  switch (type) {
    case FOURCC('f','l','t',' '): case FOURCC('u','i','3','2'): return 4;
    case FOURCC('s','p','7','8'): case FOURCC('f','p','e','2'): case FOURCC('u','i','1','6'): return 2;
    case FOURCC('u','i','8',' '): return 1;
    default: return 0;
  }
}

static struct smc_key smc_key(uint32_t code) {
  SMCKeyData_t out;
  if (smc_call((SMCKeyData_t){.key = code, .command = SMC_INFO}, &out) != 1 ||
      !out.info.size || out.info.size != smc_type_size(out.info.type)) return (struct smc_key){0};
  return (struct smc_key){code, out.info};
}

static double smc_decode(uint32_t type, const uint8_t *bytes) {
  uint16_t word = (uint16_t)((uint16_t)bytes[0] << 8 | bytes[1]);
  switch (type) {
    case FOURCC('f','l','t',' '): {
      // AppleSMC's float payload is little endian, unlike fixed point.
      uint32_t bits = FOURCC(bytes[3], bytes[2], bytes[1], bytes[0]);
      float value;
      memcpy(&value, &bits, sizeof(value));
      return value;
    }
    case FOURCC('s','p','7','8'): return (int16_t)word / 256.0;
    case FOURCC('f','p','e','2'): return word / 4.0;
    case FOURCC('u','i','8',' '): return bytes[0];
    case FOURCC('u','i','1','6'): return word;
    case FOURCC('u','i','3','2'): return FOURCC(bytes[0], bytes[1], bytes[2], bytes[3]);
    default: return -1;
  }
}

static double smc_read(struct smc_key key, int *transport_failed) {
  if (!key.code) return -1;
  SMCKeyData_t out;
  int status = smc_call((SMCKeyData_t){.key = key.code, .info = key.info, .command = SMC_READ}, &out);
  if (status < 0) *transport_failed = 1;
  return status == 1 ? smc_decode(key.info.type, out.bytes) : -1;
}

static struct smc_key find_smc_key(const struct smc_key *keys, unsigned count, const char *name) {
  uint32_t code = FOURCC(name[0], name[1], name[2], name[3]);
  if (!keys) return smc_key(code);
  for (unsigned i = 0; i < count; ++i)
    if (keys[i].code == code) return keys[i];
  return (struct smc_key){0};
}

static int smc_live_temperature(struct smc_key key) {
  int failed = 0;
  double value = smc_read(key, &failed);
  return !failed && value >= 5.0 && value <= 125.0;
}

static void smc_named_group(struct smc_group *group, const struct smc_key *keys, unsigned count,
                            const char *const *names, unsigned limit) {
  for (; *names && group->count < limit; ++names) {
    struct smc_key key = find_smc_key(keys, count, *names);
    if (key.code && smc_live_temperature(key)) group->keys[group->count++] = key;
  }
}

static void smc_sample_group(struct smc_group *group, const struct smc_key *keys, unsigned count,
                             char prefix) {
  unsigned matches = 0;
  uint32_t start = FOURCC('T', prefix, 0, 0);
  for (unsigned i = 0; i < count; ++i)
    if ((keys[i].code & 0xffff0000) == start) ++matches;
  unsigned take = matches < 3 ? matches : 3;
  for (unsigned slot = 0; slot < take; ++slot) {
    unsigned target = take == 1 ? 0 : slot * (matches - 1) / (take - 1);
    unsigned first = 0;
    for (unsigned ordinal = 0; first < count; ++first) {
      if ((keys[first].code & 0xffff0000) == start && ordinal++ == target) break;
    }
    // If a sampled key is dead, try the next key, wrapping at the end.
    for (unsigned step = 0; step < count; ++step) {
      struct smc_key key = keys[(first + step) % count];
      if ((key.code & 0xffff0000) != start) continue;
      unsigned used = 0;
      while (used < group->count && group->keys[used].code != key.code) ++used;
      if (used != group->count) continue;
      if (!smc_live_temperature(key)) continue;
      group->keys[group->count++] = key;
      break;
    }
    if (group->count <= slot) break;
  }
}

static void smc_discover(void) {
  void *library = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_LAZY | RTLD_LOCAL);
  if (!library) return;
  smc.matching = dlsym(library, "IOServiceMatching");
  smc.service = dlsym(library, "IOServiceGetMatchingService");
  smc.open = dlsym(library, "IOServiceOpen");
  smc.call = dlsym(library, "IOConnectCallStructMethod");
  smc.close = dlsym(library, "IOServiceClose");
  smc.release = dlsym(library, "IOObjectRelease");
  if (!smc.matching || !smc.service || !smc.open || !smc.call || !smc.close || !smc.release || !smc_connect()) {
    dlclose(library);
    return;
  }

  int failed = 0;
  double total = smc_read(smc_key(FOURCC('#','K','E','Y')), &failed);
  struct smc_key *keys = total > 0 && total <= 65536 ? calloc((unsigned)total, sizeof(*keys)) : NULL;
  unsigned count = 0;
  if (keys) {
    for (unsigned i = 0; i < (unsigned)total; ++i) {
      SMCKeyData_t out;
      if (smc_call((SMCKeyData_t){.command = SMC_KEY_AT, .index = i}, &out) != 1) continue;
      if ((out.key >> 24) != 'T' && (out.key >> 24) != 'F') continue;
      struct smc_key key = smc_key(out.key);
      if (key.code) keys[count++] = key;
    }
    if (!count) { free(keys); keys = NULL; }
  }
  double fans = smc_read(find_smc_key(keys, count, "FNum"), &failed);
  fan_count = fans >= 1 ? (fans >= MAX_FANS ? MAX_FANS : (unsigned)fans) : 0;
  for (unsigned i = 0; i < fan_count; ++i) {
    char name[] = "F0Ac";
    name[1] += i;
    fan_speed[i] = find_smc_key(keys, count, name);
  }
  smc_sample_group(&groups[CPU], keys, count, 'p');
  smc_sample_group(&groups[GPU], keys, count, 'g');
  if (!groups[CPU].count) smc_sample_group(&groups[CPU], keys, count, 'e');
  if (!groups[GPU].count) smc_sample_group(&groups[GPU], keys, count, 'f');
  if (!groups[CPU].count)
    smc_named_group(&groups[CPU], keys, count, (const char *[]){"TC0P","TC0D","TC0E","TC0F","TC0C",NULL}, 3);
  if (!groups[GPU].count)
    smc_named_group(&groups[GPU], keys, count, (const char *[]){"TG0D","TG0P",NULL}, 3);
  smc_named_group(&groups[DISK], keys, count, (const char *[]){"TH0a","TH0b","TH0x","TN00","TH0P",NULL}, 1);
  smc_named_group(&groups[MEMORY], keys, count, (const char *[]){"TM0p","TM1p","TM0P","Tm0P","TMVR","TM0S","TM0D",NULL}, 1);
  free(keys);
  smc_ready = 1;
}

static int smc_sample(struct sensors *readings) {
  int failed = 0;
  for (unsigned kind = 0; kind < TEMPERATURES; ++kind) {
    struct smc_group *group = &groups[kind];
    double sum = 0;
    unsigned valid = 0;
    for (unsigned i = 0; i < group->count; ++i) {
      double t = smc_read(group->keys[i], &failed);
      if (failed) return 0;
      if (!(t >= 5.0 && t <= 125.0)) continue;
      if (kind == CPU || kind == GPU) { sum += t; ++valid; }
      else temperature_max(&readings->temperature[kind], t);
    }
    if (valid) temperature_max(&readings->temperature[kind], sum / valid);
  }
  for (unsigned i = 0; i < fan_count; ++i) {
    double rpm = smc_read(fan_speed[i], &failed);
    if (failed) return 0;
    if (!(rpm >= 0 && rpm <= 20000)) continue;
    readings->fans[readings->fan_count++] = (int)(rpm + 0.5);
  }
  return 1;
}

static void read_sensors(struct sensors *readings) {
  pthread_once(&smc_once, smc_discover);
  if (!smc_ready) return;
  pthread_mutex_lock(&smc_lock);
  if ((smc.connection || smc_connect()) && !smc_sample(readings)) {
    smc.close(smc.connection);
    smc.connection = 0;
    memset(readings, 0, sizeof(*readings));
    if (smc_connect() && !smc_sample(readings)) {
      smc.close(smc.connection);
      smc.connection = 0;
      memset(readings, 0, sizeof(*readings));
    }
  }
  pthread_mutex_unlock(&smc_lock);
}
#endif

#ifdef _WIN32
#include <windows.h>
#include <winioctl.h>
#include <stddef.h>

static void read_sensors(struct sensors *readings) {
  for (unsigned i = 0; i < 4; ++i) {
    wchar_t path[] = L"\\\\.\\PhysicalDrive0";
    path[(sizeof(path) / sizeof(*path)) - 2] += i;
    HANDLE drive = CreateFileW(path, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, 0, NULL);
    if (drive == INVALID_HANDLE_VALUE) continue;
    STORAGE_PROPERTY_QUERY query = {StorageDeviceTemperatureProperty, PropertyStandardQuery, {0}};
    union {
      STORAGE_TEMPERATURE_DATA_DESCRIPTOR descriptor;
      BYTE bytes[4096];
    } output;
    DWORD length = 0;
    BOOL ok = DeviceIoControl(drive, IOCTL_STORAGE_QUERY_PROPERTY, &query, sizeof(query),
                              &output, sizeof(output), &length, NULL);
    CloseHandle(drive);
    size_t start = offsetof(STORAGE_TEMPERATURE_DATA_DESCRIPTOR, TemperatureInfo);
    if (!ok || length < start || output.descriptor.Size < start) continue;
    size_t available = (length - start) / sizeof(STORAGE_TEMPERATURE_INFO);
    const STORAGE_TEMPERATURE_INFO *info = (const void *)(output.bytes + start);
    for (size_t j = 0; j < available && j < output.descriptor.InfoCount; ++j)
      temperature_max(&readings->temperature[DISK], info[j].Temperature);
  }
}
#endif

// At most four temperatures and eight pairs of bounded integers fit in 512 bytes.
static char *sensors_json(const struct sensors *readings) {
  static const char *const keys[] = {"cpuTempC", "gpuTempC", "memoryTempC", "diskTempC"};
  char *json = malloc(512);
  if (!json) return NULL;
  size_t at = 0;
  json[at++] = '{';
  for (unsigned i = 0; i < TEMPERATURES; ++i) {
    if (readings->temperature[i])
      at += snprintf(json + at, 512 - at, "%s\"%s\":%d", at > 1 ? "," : "", keys[i], readings->temperature[i]);
  }
  if (readings->fan_count) {
    at += snprintf(json + at, 512 - at, "%s\"fans\":[", at > 1 ? "," : "");
    for (unsigned i = 0; i < readings->fan_count; ++i) {
      at += snprintf(json + at, 512 - at, "%s{\"rpm\":%d}", i ? "," : "", readings->fans[i]);
    }
    json[at++] = ']';
  }
  if (at == 1) { memcpy(json, "null", 5); return json; }
  json[at++] = '}';
  json[at] = 0;
  return json;
}

// The caller releases this string with ptr_free.
char *hu_read_host_sensors_json(int32_t *length) {
  struct sensors readings = {0};
#if defined(__linux__) || defined(__APPLE__) || defined(_WIN32)
  read_sensors(&readings);
#endif
  char *json = sensors_json(&readings);
  *length = json ? (int32_t)strlen(json) : 0;
  return json;
}
