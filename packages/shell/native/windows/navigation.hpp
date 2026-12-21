#pragma once

#include <cstdint>

namespace sd::win {

// The controller can be ready long before the first document. A host navigation
// waits for the controller and session, then for WebView2 to assign a navigation
// ID. Page-initiated loads start directly with that ID. Redirects keep it.
class DocumentLoad {
  enum class Phase { idle, queued, sent, started };
  Phase phase = Phase::idle;
  bool committed = false;
  std::uint64_t request = 0, navigation = 0;

public:
  bool loading() const { return phase != Phase::idle; }
  // Between NavigationStarting and ContentLoading/NavigationCompleted of the active top-level load.
  bool awaitingDocument() const { return phase == Phase::started && !committed; }
  std::uint64_t queue() {
    phase = Phase::queued;
    committed = false;
    return ++request;
  }
  bool queued(std::uint64_t ticket) const { return phase == Phase::queued && ticket == request; }
  bool dispatch(std::uint64_t ticket) {
    if (!queued(ticket)) return false;
    phase = Phase::sent;
    committed = false;
    return true;
  }
  bool current(std::uint64_t id) const { return phase == Phase::started && navigation == id; }
  bool start(std::uint64_t id, bool redirect) {
    if (redirect) return current(id);
    if (phase == Phase::queued) return false;
    navigation = id;
    phase = Phase::started;
    committed = false;
    return true;
  }
  bool commit(std::uint64_t id) {
    if (!current(id)) return false;
    committed = true;
    return true;
  }
  bool finish(std::uint64_t id) {
    if (!current(id)) return false; // a superseded load also completes, often as canceled
    phase = Phase::idle;
    committed = false;
    return true;
  }
  void sameDocument() {
    if (phase == Phase::sent) {
      phase = Phase::idle;
      committed = false;
    }
  }
  void cancel() {
    phase = Phase::idle;
    committed = false;
  }
};

} // namespace sd::win
