// Exercise the Apple core host's real native task/timer loop (apple_core.mm) with a timer due while host inputs continue
// to arrive.
#include "core_api.h"
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <iterator>
#include <mutex>
#include <string>

constexpr int maxInputs = 100;
struct State {
  std::mutex mutex;
  std::condition_variable wake;
  int received = 0;
  int beforeTimer = -1;
  bool earlier = false;
  bool inOrder = false;
  bool done = false;
};

static void send(State& state, const char* message) {
  (void)state;
  mb_core_send(message, std::strlen(message), nullptr, 0);
}

static void say(void* ctx, const char* json, size_t len, const uint8_t*, size_t) {
  auto& state = *static_cast<State*>(ctx);
  const std::string event(json, len);
  if (event == "ready") send(state, "begin");
  else if (event == "armed") send(state, "input");
  else if (event == "queue-earlier") send(state, "earlier");
  else {
    bool more = false;
    bool checkOrder = false;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      if (event == "input") {
        ++state.received;
        if (state.beforeTimer >= 0) checkOrder = true;
        else more = state.received < maxInputs;
      } else if (event == "timer") {
        state.beforeTimer = state.received;
        if (state.received == maxInputs) checkOrder = true;
      } else if (event == "earlier") {
        state.earlier = true;
      } else if (event == "later") {
        state.inOrder = state.earlier;
        state.done = true;
      }
    }
    if (more) send(state, "input");
    if (checkOrder) send(state, "order");
  }
  state.wake.notify_one();
}

static void appleSay(const char* json, size_t len, const uint8_t* bytes, size_t size, void* ctx) {
  say(ctx, json, len, bytes, size);
}

int main(int argc, char** argv) {
  if (argc != 3) return 2;
  setenv("MB_CORE_BUNDLE", argv[1], 1);
  State state;
  mb_core_start(argv[2], "http://localhost", 0, appleSay, &state);
  send(state, "start");
  int before = -1;
  int received = 0;
  bool inOrder = false;
  {
    std::unique_lock<std::mutex> lock(state.mutex);
    if (state.wake.wait_for(lock, std::chrono::seconds(15), [&] { return state.done; })) {
      before = state.beforeTimer;
      received = state.received;
      inOrder = state.inOrder;
    }
  }
  mb_core_stop();
  std::cout << "timer_after_inputs=" << before << " total_inputs=" << received
            << " queued_input_first=" << inOrder << std::endl;
  return before >= 0 && before < maxInputs && inOrder ? 0 : 1;
}
