#pragma once

#include <algorithm>
#include <string>

// The link that ends a sign-in by one of the app's schemes (src/platform/oauth.ts): it's to that redirect URI, with
// that `state`. The page looks at it again, in the same way: what one takes and not the other would get lost.
namespace sd::redirect {

struct Destination {
  std::string scheme, authority, path;
  bool operator==(const Destination &o) const { return scheme == o.scheme && authority == o.authority && path == o.path; }
};

inline Destination destination(const std::string &url) {
  Destination d;
  std::string s = url.substr(0, url.find_first_of("?#"));
  size_t colon = s.find(':');
  if (colon == std::string::npos) return d;
  d.scheme = s.substr(0, colon);
  for (char &c : d.scheme)
    if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
  std::string rest = s.substr(colon + 1);
  if (rest.rfind("//", 0) == 0) {
    size_t slash = rest.find('/', 2);
    d.authority = rest.substr(2, slash == std::string::npos ? std::string::npos : slash - 2);
    rest = slash == std::string::npos ? "" : rest.substr(slash);
  }
  size_t first = rest.find_first_not_of('/'); // one slash, however many there were
  d.path = rest.empty() || rest[0] != '/' ? rest : "/" + (first == std::string::npos ? "" : rest.substr(first));
  return d;
}

/// A form's encoding, as URLSearchParams reads it.
inline std::string decoded(const std::string &s) {
  auto hex = [](char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; };
  std::string out;
  for (size_t i = 0; i < s.size(); i++) {
    if (s[i] == '%' && i + 2 < s.size() && hex(s[i + 1]) >= 0 && hex(s[i + 2]) >= 0) out += (char)(hex(s[i + 1]) * 16 + hex(s[i + 2])), i += 2;
    else out += s[i] == '+' ? ' ' : s[i];
  }
  return out;
}

inline bool ends_sign_in(const std::string &url, const std::string &redirect, const std::string &state) {
  if (state.empty() || !(destination(url) == destination(redirect))) return false;
  std::string s = url.substr(0, url.find('#'));
  size_t q = s.find('?');
  if (q == std::string::npos) return false;
  std::string its;
  int states = 0; // one, or it isn't what was asked for
  for (size_t at = q + 1; at <= s.size();) {
    size_t end = std::min(s.find('&', at), s.size());
    std::string pair = s.substr(at, end - at);
    size_t eq = pair.find('=');
    if (decoded(pair.substr(0, eq)) == "state") states++, its = eq == std::string::npos ? "" : decoded(pair.substr(eq + 1));
    at = end + 1;
  }
  return states == 1 && its == state;
}

} // namespace sd::redirect
